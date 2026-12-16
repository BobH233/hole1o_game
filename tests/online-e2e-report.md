# 《黑洞大冒险》好友对战联机端到端验证报告

日期：2026-12-16
范围：正式主菜单「好友对战」入口 → 好友房建房/邀请链接/加入 → 准备/倒计时 → 真实 WebSocket 权威对局 → 断线补帧/刷新恢复 → 结算 → 同房再来一局 → 退出回单机 → 单机回归。

## 容器生产包复测

正式入口双端整局通过 145 项，单机通过 352 项，详见[审查修复与行人复核](../docs/release-checklist.md#review-regression)。以下保留早期开发环境的测试过程和截图对应关系。

## 开发环境记录

- 当时的 `tests/online-e2e.mjs` 在本地临时端口（权威服务 `18260` + Vite `/ws` 代理 `5210`）以**两个独立浏览器上下文**跑通：桌面 `1280×800` 鼠标 + 手机 `390×844` DPR 2 触摸，**122/122 检查通过，退出码 0，双端零 console/page 错误**。
- 生产代码构建：`npm run build`（`tsc --noEmit && vite build`）通过。
- 单机回归（`npm test`，指向最新 `dist` 的 `http://127.0.0.1:4173/?quality=high`）：
  - `SMOKE PASS — 205 checks`
  - `STREET PASS — 68 checks`
  - `MAPCHECK PASS — 78 checks`
- 未修改 `server/`、`client/`、`shared/`、`vite.config.ts`、既有 `docs/`、`README.md`。本次联机实测未发现需要改动客户端/服务端依赖的缺陷。

## 可重复命令

```bash
# 类型检查 + 生产构建
npx tsc --noEmit
npm run build

# 联机端到端（默认模式：自己启动并清理临时 server/vite，端口被占用时会拒绝复用并报错）
node tests/online-e2e.mjs

# 联机端到端（外部同源现成服务：绝不启动/结束任何额外进程，19246 保留给容器）
ONLINE_E2E_URL=http://127.0.0.1:19246 node tests/online-e2e.mjs

# 可选环境变量
#   ONLINE_E2E_PORT / ONLINE_E2E_VITE_PORT（默认 18260 / 5210）
#   ONLINE_E2E_SCREEN_DIR（默认 tests/online-e2e-screens）
#   CHROME_PATH（默认 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome）

# 单机回归（需先用最新 dist 启动 vite preview；4173 为本地预览服务示例）
URL='http://127.0.0.1:4173/?quality=high' npm test
```

外部模式要求 `ONLINE_E2E_URL` 同源提供页面、`/ws` 与 `/healthz`；脚本只读取该服务，不注册退出清理钩子去结束外部服务。

## 覆盖内容（E1–E12）

- **E1 单机默认**：页面加载与空闲时不建立 WebSocket（`/healthz.connections` 不变）；主菜单显示真实「好友对战」按钮；会话保持 `entry/idle` 直到点击入口；截图 `01-main-menu-online-entry.png`。
- **E2 好友房**：从主菜单打开真实入口；提交前不建连；房主创建 6 位房间码；手机端打开邀请链接 `?room=CODE` 自动进入加入表单且房号预填；**双方使用同一个中文+尖括号昵称 `<b>星河</b>`**，验证大厅按 `playerId` 标 `is-self`（每端仅一行且等于本人 id、两端 id 不同）、昵称始终以纯文本渲染无 HTML 注入；房主 AI 补位开关（预览补至 8 席、关闭后仍 2 真人）。
- **E3 准备/倒计时/开打**：双端准备 → 房主开始 → 双端倒计时 → 权威 `playing`；截图 `04-countdown-host.png`。
- **E4 开局断言**：
  - 双端同 `roomId` / `matchId` / `mapSeed` / `mapVersion=2`；每端本地洞 id 来自服务端（`frame.selfHoleId` / `you.playerId`，不是 `'player'`），2 席名称/席位/分数一致，远端位置一致。
  - 渲染器按服务端 `RoundLayout` 建出与实体数完全一致的视图；金箱仅为 `gold_01..03`，无单机 `cargo_*`/`drop_*`，无单机尾局空投标记。
  - HUD 顶部显示「房间 + 房间码」而非本地最佳；左下网络条只保留连接灯 + 延迟（不重复房间码）；隐藏单机按键提示并带 `is-online`。
  - **开局 0-0 并列名次**：双端 `#hud-rank-mini` 与 `.lb-row` 均为第 1 名、名次 1；同分按服务端席位升序排列（非本地洞优先）；每端仅高亮本人行；昵称转义无 `<b>` 注入。
  - 相机各自跟随本地洞且视角不同；联机期间单机 `Simulation` 不推进/不重置、不写单机存档；联机 HUD 替代单机结算层；截图 `05-online-host-playing.png`、`06-online-guest-mobile.png`。
- **E5 移动/吞噬/死亡刷新/复活**：通过真实 PointerEvent（桌面鼠标/手机触摸）经 `InputController → OnlineSession` 驱动移动与成长；房主吞掉静止客人后，**双端事件流各有且仅有一条 `holeEat`**，双方一致为 `eaterId=房主, victimId=客人, points=260, multiplier=1, combo=0`；`opponentsEaten+1` 且总分至少 +260（追击途中吃掉的其他物品另计，不做总分差误判）。
  - **死亡期间刷新**：客人 reload 后自动恢复同一对局/席位/身份，因不重播 `playerDeath`，UI 依据本地洞 `!alive + respawnAt` 重建中性「重生中 · 0.0s 后重生」倒计时（无击杀者、无扣分）；截图 `07-online-guest-respawn-neutral.png`。
  - 3 秒后正常复活：保留积分、体型重置、获得保护期 `shieldUntil > tick`，倒计时清空并回到联机 HUD；相机随后收敛到复活后的本地洞；左下网络条重连后仍只显示灯 + 延迟。
- **E6 同栋楼争抢**：双端并行真实输入长到 `r ≥ 2.36`；同时冲向同一栋活跃 `house`；双端权威实体均变为 `inactive`，**双端事件流各有且仅有一条该 `entityId` 的 `eat`**，吞者与分数一致（基础 260）；下沉动画结束后双端渲染器该视图 `visible=false` 且无残留 `sink`（不是只看 `viewIds`）；双端分数/吞楼数收敛一致。
  - 争楼过程中任一方若被吞（途经房屋成长可能导致），测试会记录并等待正常复活与保护期，再进入断线与金箱阶段；bot 寻路把其他存活玩家洞作为动态障碍绕开。
- **E7 短断线恢复**：关闭房主底层游戏 WebSocket；通过公开 `online.subscribe` 观察到 `reconnecting` 状态，LobbyUI 实际渲染 `.mp-reconnect` 重连遮罩（`MutationObserver` + 观察记录交叉验证）；旧 WS 有真实 `close` 事件，新 WS 以新 transport generation 建立 `open`；新 socket 收到同一 `matchId` 的 `full` 快照并追回断线期间推进的 tick；保留原 `playerId`/席位/分数，不重放旧奖励；随后回到联机 HUD。
  - 说明：对局中服务端按设计不广播 `roomState`，客户端 `viewState.room` 是开局缓存（客人在某些路径下甚至为空），因此**不在 E7 用缓存的 `room` 判断房主**；房主转交改在 E10 的真实双端 lobby 快照和开始按钮上验证。
- **E8 金箱预告/落地/拾取**：复活后按客人当前位置选金箱点并避开房主（寻路同时绕开对方洞）；等待预算按「距离 1810 帧的剩余帧数 × 50ms + 12s 余量」动态计算（例如从 ~900 帧出发给 55–66s），**若在观察到预告前已越过 1800 帧则明确失败，不静默跳过**。
  - 双端同时在 1700–1799 帧观察到：权威 `goldPreview` 3 处坐标、HUD「金箱预告」徽标、渲染器 3 个金色落地预告标记（独立 `onlineGoldGroup`，不复用单机空投标记）；`goldPreview` 原始网络事件送达主循环；截图 `08-online-gold-preview-host.png`、`09-online-gold-preview-mobile.png`。
  - 1800 帧落地后：站在落点的客人吞掉第一个金箱，**双端各一条 `eat(kind='gold')` 且 +520 固定分**、只记一次；剩余 2 个金箱双端一致保持活跃；HUD 显示「金箱 剩 2」；预告标记隐藏；`goldSpawn` 原始网络事件送达；截图 `10-online-gold-spawn-host.png`、`11-online-gold-spawn-mobile.png`。
- **E9 局内菜单与结算**：`Esc` 打开独立联机菜单 `#screen-online-pause`（不出现单机暂停层）；菜单期间服务器 tick 持续推进、另一客户端照常运行；恢复后等待权威 2399 帧结束。
  - 双端公共排名行完全一致（`rank/id/name/score/buildings/opponents/isChampion/tied`），仅视角字段 `isSelf` 按各自 id 互异；`roundId` 与 `championCount` 一致；LobbyUI 结算面板双端渲染，DOM 行的 `data-rank`/`data-result-hole`/`is-champion` 与权威行逐一匹配，本人行按 id 高亮；截图 `13-online-result-host.png`、`14-online-result-mobile.png`。
  - 结算隐藏联机 HUD，绝不显示单机结算面板；不写单机记录/最佳分。
- **E10 同房再来一局**：任意一方点击「再来一局」后全员回到同一房间大厅（`roundNumber=2`、同房间码）；**在真实双端 lobby 快照中断言房主已转交给客人**（`room.hostId === 客人 selfId`，客人为 `isHost`、房主客户端无开始按钮，仅客人显示并点击开始）；新局 `matchId` 变化、`mapSeed` 变化且双端一致；第二局权威 `full` 快照显示双方 0 分、无金箱预告/落地（实时抓取已允许极早期被动拾取的小额分数，不误判）；清空记录后原始 WebSocket `full/delta/result` 帧**只携带新 `matchId`**，新局 delta 从 tick 0 附近单调递增；第二局真实移动/吃物品产生的事件在两端记录中均保留原始网络 `matchId`（不是用帧字段覆盖后自证）。
- **E11 退出/回单机/单机回归**：局内菜单退出 → 大厅入口页（联机 HUD 隐藏）；另一方仍在运行的对局继续（服务器不因一方退出停止）；另一方退出并关闭大厅回到主菜单；全部在线 socket 关闭（服务端连接数回到基线）。随后在同一浏览器上下文启动单机：本地 `Simulation` 正常推进、标题恢复「本地最佳」、在线状态条隐藏、键盘移动/暂停/回主菜单正常、单机记录与菜单数值未被联机改动，且单机全程不建立 WebSocket。
- **E12 页面健康**：双端均无 `pageerror`/console error。

## 截图

均位于 `tests/online-e2e-screens/`（已在 `.gitignore` 中忽略）：

- `01-main-menu-online-entry.png`
- `02-lobby-host.png`
- `03-invite-mobile.png`
- `04-countdown-host.png`
- `05-online-host-playing.png`
- `06-online-guest-mobile.png`
- `07-online-guest-respawn-neutral.png`
- `08-online-gold-preview-host.png`
- `09-online-gold-preview-mobile.png`
- `10-online-gold-spawn-host.png`
- `11-online-gold-spawn-mobile.png`
- `12-online-local-menu.png`
- `13-online-result-host.png`
- `14-online-result-mobile.png`

## 本轮生产代码与测试文件变更

- `src/main.ts`：接入 `OnlineSession + LobbyUI` 主流程（入口、邀请链接、恢复、帧驱动联机渲染分支、局内暂停菜单、退出/重开/回单机、事件上下文 `localHoleId`、原始金箱网络事件、失焦/隐藏不暂停联机）。
- `src/game/ui.ts`：联机 HUD（房间码替换本地最佳、并列名次=1+更高分人数且同分按席位排序、金箱预告/剩余徽标、联机道具时长）、昵称 `escapeHtml`、联机暂停/状态条、**死亡刷新中性重生倒计时恢复（`!alive + respawnAt`，未知击杀者不虚构扣分，复活/离开清空）**、左下网络条仅保留连接灯与延迟。
- `src/game/render/renderer.ts`：按 `state.holes` 动态创建/销毁 `HoleView`（支持 2–8 席及服务端 id/颜色/本地标记）；独立联机金箱预告标记；吞噬/拾取脉冲与 `playerRespawn` 使用本地洞 id（不再硬编码 `'player'`）。
- `index.html` / `src/style.css`：主菜单「好友对战」入口、联机 HUD 状态条与最佳标签、独立联机暂停菜单、`.lb-ai` 等样式。
- `tests/online-e2e.mjs`：上述真实双浏览器端到端测试（默认临时进程模式 + `ONLINE_E2E_URL` 外部现成服务模式；原始 WS 帧在页面脚本前注入记录，保留协议原始 `matchId`/`tick`；临时端口被占用时拒绝复用；通过 detached 进程组清理自己的子进程）。
- `tests/smoke.mjs`：仅修正单机冲刺速度测量的时序脆弱点——在 `KeyD` 世界方向扫描无障碍直线路径，并以**仿真时钟**前进 0.42s 作为测量点（保留 `> 13.0` 要求）；未改任何生产规则或断言阈值。
- `.gitignore`：忽略 `tests/online-e2e-screens/`、`tests/online-e2e-tmp/`、`tests/*-report.json` 等测试产物；保留测试源文件与本报告。

## 限制与说明

- 按分工未触碰 19246 专用容器服务；外部模式（`ONLINE_E2E_URL`）代码路径已实现且默认模式不会影响外部进程，但本次实测均在自建临时端口完成。
- 外部模式依赖目标服务同源提供 `/healthz` 与 `/ws`（即仓库提供的生产服务形态）。
- E10 房主转交验证点是 rematch 后的新鲜 lobby 快照与开始按钮可见性；对局中客户端缓存的 `roomState` 不能作为房主归属证据。
- 单机回归中 `smoke.mjs` 的并行负载抖动问题已通过「无障碍路径 + 仿真时钟测量」处理，并在本轮用最新构建单独复跑通过（205 + 68 + 78 项）。
