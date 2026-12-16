# 好友对战 · 联机客户端模块说明

本模块位于根目录 `client/`，由联机客户端负责人独占编写，只依赖原有 Vite/TypeScript/Three 工程与 `shared/protocol.ts`，**未修改** `src/`、`index.html`、根 `package*.json`、`server/`、`shared/`。单机流程保持不变：没有进入多人、没有邀请链接、没有本标签页未完成对局时，不会创建任何 WebSocket。

服务端协议以 `shared/protocol.ts` 为准（`PROTOCOL_VERSION = 1`），客户端未另起一套协议或服务端。

---

## 1. 文件结构

| 路径 | 作用 |
| --- | --- |
| `client/index.ts` | 对外统一出口：`OnlineSession`、`LobbyUI`、类型与同步工具 |
| `client/lobby/model.ts` | 大厅视图模型、8 色板（与 `PLAYER_COLORS` 一致）、房间码/邀请链接解析、并列名次计算、开局门槛 |
| `client/lobby/controller.ts` | `LobbyController` 接口（`OnlineSession` 实现；测试夹具也实现它） |
| `client/lobby/LobbyUI.ts` + `lobby.css` | 独立作用域（全部 `.mp-*` / `.mp-lobby` 下）的中文好友大厅：入口、邀请链接、房间、AI 补位、准备、倒计时、结算、重连 |
| `client/net/transport.ts` | 同源 `ws/wss /ws` 传输：单连接代次隔离、心跳 2 s / 超时 6 s、RTT、发送缓冲上限、连接/响应超时 |
| `client/net/input.ts` | 输入调度：静止后首次非零意图立即 `start`、按住每 50 ms `sample`、松手立即 `release` 零向量、客户端令牌桶限速（20/s，突发 3）、暂停/失焦/后台强制 `stop` 零向量（不受预算限制） |
| `client/net/worldView.ts` | 协议适配：`RoomState→RoomView`、`MatchResult→OnlineResultView`、`NetEvent→SimEvent`、`MatchView→SimState`、错误码文案 |
| `client/net/session.ts` | `OnlineSession`：大厅命令 + 对局状态机 + 重连/刷新恢复 + 预测/插值 + 主流程挂接 API |
| `client/sync/clock.ts` | `RttClock`：心跳 RTT 与时钟偏移估计 |
| `client/sync/interpolate.ts` | `PoseTrack`：带时间戳的短缓冲插值；断流只保持、不外推；传送/生灭直接跳变 |
| `client/sync/predict.ts` | `LocalPredictor`：仅本地移动预演，权威确认后清除已确认输入并重放未确认输入；小误差平滑衰减、大偏差/死亡/出生/换局/重连立刻校正 |
| `client/tsconfig.json` | 单独严格类型检查配置（继承根 tsconfig，`npx tsc -p client/tsconfig.json --noEmit`） |
| `client/dev/lobbyHarness.html/.ts`、`client/dev/ScriptedLobbyController.ts` | **可移除的独立 UI 测试入口**（仅布局/交互测试，不联网、不被游戏入口引用，不是假联机） |
| `client/dev/liveHarness.html/.ts` | **可移除的联调入口**：挂载真实 `OnlineSession + LobbyUI` 到真实 `/ws`，对局中仅显示调试面板，用于双浏览器与刷新重连实测 |
| `tests/online-client.sync.test.mjs` | 离线同步测试（RTT、插值、预测、校正、20 Hz 调度、50 ms / 150 ms+jitter 模拟链路、与共享移动模型一致性） |
| `tests/online-client.session.test.mjs` | 基于 `shared/protocol.ts` 报文与假 Socket 的会话测试（大厅、差量完整性、事件去重、旧局丢弃、并列结算、再来一局、重连、刷新恢复、心跳超时、观战） |
| `tests/online-client.ui.mjs` | Playwright 大厅 UI/布局/交互测试与截图（桌面、375×667 竖屏、844×390 与 667×375 横屏、1440×900） |
| `tests/online-client.live.test.mjs` | 真实后端双客户端 Node 实测（专用端口启动 `server/src/index.ts`，真实 WebSocket） |
| `tests/online-client.live-ui.mjs` | 真实后端 + Vite `/ws` 代理的双浏览器实测（真实 `LobbyUI + OnlineSession`） |
| `tests/online-client.weak.test.mjs` | 真实后端双客户端弱网整局实测：客户端 FIFO 延迟队列注入 50ms / 150ms+抖动 / 850ms 停顿 / 快慢对调，真实 120 秒终局、同 tick 权威状态与最终排名一致性、输入→本机显示与权威 ack 延迟统计（中位数/p95，不含绘制），报告写入 `tests/online-client-weak-report.json` |
| `tests/online-client-screens/*.png` | 上述测试输出的界面截图 |
| `vite.config.ts` | 开发服与 `preview` 同源 `/ws` 代理到默认 `ws://127.0.0.1:8080`（可用 `BH_WS_TARGET` 覆盖） |

---

## 2. 游客模式与首屏邀请识别（主流程挂载）

规则与 `docs/multiplayer.md` 一致：

- 普通打开主页直接单机；点击主菜单「好友对战」才显示大厅入口并（在提交建房/加入时）连接 `/ws`。
- 入口只要求昵称：去掉首尾空白后不能为空、支持中文、最长 12 字；颜色默认桃粉，可点选改色；不要求选模式、不要求手动选色；无账号/密码/验证码/额外权限。
- 浏览器用 `localStorage['bh.online.profile.v1']` 记住上次昵称与颜色，读取/写入失败自动退回默认值，仍可建房/加入。
- 邀请链接格式：`<origin><path>?room=<六位房间码>`。`LobbyUI` 读取 `?room=`（也兼容 `#room=`），打开即直接显示**带目标房间码的昵称表单**（标题「加入好友的房间」、昵称输入框自动聚焦、房间码已填入且可编辑、颜色默认选中、加入按钮为主按钮、不显示建房卡片）。填好昵称按回车或点「加入房间」即可进房。
- 失效邀请：服务器返回错误后保留昵称与房间码，直接改码再回车即可；「改为创建自己的房间」/「使用邀请码 XXXXXX」可来回切换。
- 重名玩家由服务端分配不同 `playerId`，界面按 `playerId` 区分成员与自己（`isSelf` 来自 `welcome.playerId` / `full.you.playerId`），不按昵称去重。
- 颜色冲突由服务端分配空闲色，界面始终显示服务端下发的颜色。

### 首屏识别邀请（必须由主流程完成的一步）

`LobbyUI` 自己会解析邀请码，但**是否在大厅而不是主菜单落地**由主流程启动时决定：

```ts
import { LobbyUI, OnlineSession, parseInviteCode } from './client';

const online = new OnlineSession();
const lobby = new LobbyUI({
  controller: online,
  container: document.getElementById('app')!,
  onUiSound: (kind) => { /* 可选：audio.unlock(); audio[kind === 'error' ? 'bump' : 'uiClick']() */ },
  onExit: () => { lobby.hide(); /* 回到主菜单：appPhase = 'menu' */ },
});

// 1) 首屏：邀请链接优先于普通主菜单
const inviteCode = parseInviteCode(window.location.search, window.location.hash);
// 2) 本标签页刷新前在大厅/倒计时/对局中：restore(邀请码) 会用 sessionStorage 凭据自动重连（无凭据或邀请指向其他房间时不劫持）
const restoring = online.restore(inviteCode);
if (inviteCode || restoring) {
  lobby.show(); // 邀请：直接显示昵称+房间码表单；restore：显示重连遮罩直到恢复
}
```

- 主菜单加一个「好友对战」按钮，点击时调用 `lobby.show()`（不需要先连接；连接发生在点「创建房间/加入房间」时）。
- 带入邀请链接时**不要**自动提交加入：必须先等玩家填昵称（可记住上次昵称）再按回车/点加入。刷新已有昵称也仍然由玩家确认一次。
- `restore(inviteCode?)` 只在 `sessionStorage['bh.online.reconnect.v1']` 有效且与当前邀请房间码一致时返回 `true` 并发起重连；若 URL 带的是其他房间邀请码，会清除旧凭据并显示新邀请入口，绝不被旧房间凭据劫持。新标签页/无痕窗口没有该凭据，不会触发。刷新后不要求重新填昵称或点任何按钮，`restore()` 成功后直接进入大厅/倒计时/对局或结算。
- 大厅自身的显示/隐藏由 `LobbyUI` 按 `session` 状态自动管理：`entry`/`lobby`/`countdown`/`result` 显示面板；`playing` 且已连接时整层隐藏；`connection === 'reconnecting'` 时在任意阶段上方显示重连遮罩。**主流程不要在大厅打开后手动调用 `lobby.hide()`**，否则对局中断线时的重连遮罩不会出现。

---

## 3. 主流程挂接接口（`OnlineSession`）

### 3.1 构造与生命周期

```ts
const online = new OnlineSession({
  // 均可选
  interpDelayMs: 100,            // 远端插值缓冲（默认 100 ms）
  autoTick: true,                // 内部 25 ms 定时器：心跳/20Hz 输入/重连退避；测试可关
  onPhaseChange(phase, result) {}, // 'entry' | 'lobby' | 'countdown' | 'playing' | 'result'
  onRoundStart(info) {},           // info: { roomId, matchId, roundNumber, selfId, selfSeat, map, seats }
  onRoundEnd(result) {},           // OnlineResultView
});
```

- `online.restore(inviteCode?)`：应用启动时调用一次（见上），传入当前邀请房间码可防止旧凭据劫持新邀请。
- `online.hasStoredCredential()` / `online.getCredential()`：查询本标签页凭据。
- `online.destroy()`：应用卸载时清理监听、定时器和连接（**不清除** `sessionStorage` 凭据，以支持刷新恢复）。
- `LobbyUI` 直接以 `online` 作为 `LobbyController`。

### 3.2 每帧接口

| 调用 | 说明 |
| --- | --- |
| `online.sampleDisplay(nowMs?)` | 主循环每帧调用一次。返回 `OnlineDisplayFrame | null`（未开局/大厅为 `null`）。**一次性事件在本次调用后清空**。 |
| `online.setMoveInput(moveX, moveZ)` | 每帧把本地移动意图（世界方向，直接复用 `InputController.sample()` 的 `moveX/moveZ`）交给客户端。**意图变化时立即评估一次**：静止后首次非零意图在预算允许时立刻发送并进入本地预演（不等下一个 20 Hz 槽位）；松手传 `(0,0)` 立即发送零向量（预算不足时由后续 tick 优先补发）；持续按住只在 50 ms 槽位重发最新方向；变向在下一槽位生效。仅对局进行中且输入启用时生效。 |
| `online.setInputEnabled(false/true)` | 打开暂停菜单/任何本地菜单时传 `false`：立刻发送零向量并停止采样，**不暂停世界**；关闭菜单传 `true`。窗口失焦、切后台也会自动停止输入并在恢复可见后继续。 |
| `online.leaveRoom()` | 退出房间/对局：发送 `leave`（带房间/对局与凭据证明）、关闭连接、清空凭据并回到 `entry`；重连中断开时用一次性临时连接凭 token 立即释放席位。结果页「退出房间」与重连遮罩「放弃重连」均调用它。 |
| `online.rematch()` | 结算页「再来一局」：发送 `rematch {roomId, matchId}`，等待服务器 `roomState(lobby)`（保留房间码，下一局换 `matchId` 与种子）；支持大厅恢复的服务端上旧局凭据会转为大厅席位凭据（`matchId:''`）。 |
| `online.getAuthoritativeView()` | **只读**权威 `MatchView`（来自 `shared/protocol.ts`），用于调试/测试；绝不能被预测状态写回。 |
| `online.getPredictionDiagnostics()` | 预测诊断（待确认输入数、校正模式、偏移量）。 |

### 3.3 显示帧 `OnlineDisplayFrame`

```ts
interface OnlineDisplayFrame {
  roundId: string;            // = matchId，作为 SimState.roundId 触发渲染器换局
  tick: number;               // 最近应用的权威帧号（-1 表示第 0 帧前）
  phase: 'playing' | 'ended';
  sim: SimState;              // 可直接交给渲染器/单机兼容处理
  selfHoleId: string;         // 本地洞 ID（来自 full.you.playerId，不要假设为 'player' 或第一个真人）
  selfSeat: number | null;
  seats: OnlineSeatInfo[];    // 2–8 席真实身份：playerId、seat、name、isHuman、isAiFill、aiControlled、isSelf、颜色
  map: OnlineMapInfo;         // 服务端 RoundLayout 初始化数据：version、seed、bounds、initialSpawns、respawnPoints、goldSpawns、实体/道具/路线数量
  events: SimEvent[];         // 映射后的一次性事件（可直接喂给现有音效/飘字处理）
  netEvents: NetEvent[];      // 原始权威事件（含 goldPreview / goldSpawn；已按事件 id 去重）
  result: OnlineResultView | null;
  spectator: boolean;         // 重连时已由 AI 接管 → 观战，不可输入
  goldActive: boolean;        // 金箱已落地
  goldPreview: GoldCratePosition[] | null; // 金箱落点预告（帧 1700 起）
  rttMs: number | null;
  prediction: PredictorDiagnostics;
  remoteHoldingMs: number;    // 远端插值断流保持时长（诊断）
  interpDelayMs: number;
}
```

`sim` 的生成规则（`client/net/worldView.ts::buildSimState`）：

- `holes`：本地洞在第一位且 `isHuman: true`（仅本地），其余席位按 `seat` 升序且 `isHuman: false`。这样现有渲染器 `state.holes.find(h => h.isHuman)` 的镜头/逻辑仍指向本机；真实真人/AI 身份请看 `frame.seats`。本地洞 `x/z/vx/vz` 为渲染用预演位置，远端洞与动态实体为 100 ms 缓冲插值位置；**分数、体型、存活、复活/保护/道具截止帧、吞噬计数全部来自权威帧**。
- 帧号→秒换算：`now = (tick + 1) × 0.05`、`timeLeft = 120 − now`；`shieldUntil/magnetUntil/boostUntil/doubleUntil`（exclusive）乘 0.05；`comboUntil`（inclusive）`(comboUntil + 1) × 0.05`；`respawnAt` 乘 0.05。
- `goldRushActive` 恒为 `false`：联机金箱不是「金潮 ×2」，不要显示单机的 ×2 金潮徽标；金箱状态用 `frame.goldActive / frame.goldPreview / frame.netEvents` 与 `sim.entities['gold_01'..'gold_03']`。
- `sim.entities` 覆盖服务端 `full.entities` 的全部实体（稳定 ID 与当前单机 `ENTITY_DEFS` 一致；静态物被吃后 `active:false` 不再出现，行人/车辆/道具按权威帧复活）。
- **行人动画状态（供 `src/game/render/props.ts`）**：`SimState.entities[pedId]` 在 `active === true` 时传递服务端 `NetEntityState` 的全部适用字段：`pedMode`（`walk | react | flee | calm`）、`vx/vz`（行走/逃跑速度，`props.ts` 据此得到 `speed` 并驱动跑步步频与摆臂）、`alertX/alertZ`（头部朝向目标）、`threatHoleId`（威胁洞 ID，可为 `null`）、`reactUntil`（**服务器帧号 × 0.05 换算为 SimState 秒**，与 `sim.now` 同一时基）、`fleeDirX/fleeDirZ`、`avoidSide`（`1 | -1`）；`rotY/dist/x/z` 照常提供。非行人实体不带这些字段。
  - **与 100 ms 插值对齐**：每个行人状态样本与位姿样本共用同一 `(at, tick)` 时间线；`sampleDisplay()` 在插值时刻 `renderTime = now − interpDelayMs` 取「当前插值所基于的那一帧样本」的动画状态（`renderTime ∈ [sample.at, next.at)` 取前者；断流保持最新样本；激活/重生只有新样本时立即使用新样本）。因此 `react→flee→calm` 等模式切换与显示位姿到达对应权威样本的时刻一致，不会提前 100 ms 切换。
  - **不携带旧生命状态**：行人状态只从 `full`（活动实体）或 `delta.entities` 的**原始条目**构建，不从 `shared applyDelta` 合并后的实体读取；不可见（`active:false`）的实体在 `sim.entities` 中不暴露任何行人字段；被吃后 100 ms 消失窗口结束后立即隐藏；同一 ID 再生（`active:false→true`）时重置位姿/状态轨道并当帧立即激活，只带新生命的权威行走状态（即使服务端重生差量省略部分字段，也不会复用合并残留的 `threatHoleId/fleeDir/reactUntil/alert/avoidSide`）。重连/换局/`requestFull` 恢复会清空插值轨道，行人字段直接来自新全量快照。对应测试见 `tests/online-client.session.test.mjs` [15]（含 full→walk→react→flee→calm→被吞→再生→第二次死亡/部分字段再生→重连 全流程及逐字段断言）。
- `sim.result` 为兼容单机 `RoundResult` 形态的只读映射；联机结算以 `frame.result` / `onRoundEnd` 为准。
- **地图身份（`mapSeed` / `mapVersion`，随 `src/game/sim/types.ts` 的 MapLayout 变动）**：
  - `sim.mapSeed`、`sim.rngState`、`OnlineMapInfo.mapSeed`/`seed` 一律取**本局服务器 `full.layout`** 的种子；`sim.mapVersion`、`OnlineMapInfo.mapVersion` 取服务器 layout 的数值版本，`OnlineMapInfo.version` 保留服务器版本标签；`OnlineMapInfo.blockThemes` 保留服务端 `layout.blockThemes`（A1…D4 街区主题的独立拷贝；旧布局缺失时为空对象），供正式渲染器的 `MapLayout` 适配使用。
  - 服务端 `RoundLayout.version` 始终是字符串标签（旧布局 `bh-city-1`，现为 `bh-mapgen-<N>`），数值版本通过可选的 `mapVersion` 与 `mapSeed` 字段下发（当前真实服务端总会填写，见 `shared/protocol.ts` 的 `RoundLayout`）。`layoutIdentity()` 优先取数值 `mapVersion` / `mapSeed`（或未来 MapLayout 的数值 `version`），缺失时回退为 `seed` 与标签末尾数字（`bh-city-12 → 12`）。**同步约定**：服务端若只改 `version` 文本而不同步 `mapVersion`，`mapVersion` 只会取到字符串末尾数字；新增地图数值版本必须写入 `mapVersion`（或保持尾号一致），客户端无需再改。
- **终局公共目标（`lateWarned` / `lateSpawned` / `lateWarnAt` / `lateSpawnAt`）**：联机以服务器 layout 的 3 个联机金箱（`layout.goldSpawns`，ID `gold_01..03`）和共享协议时刻为准——服务器在第 1700 帧预告（`full/delta.goldPreview` 非空、第 1800 帧前 `goldActive=false`）、第 1800 帧落地（`goldActive=true`，三个金箱实体 `active=true`）。`sim.lateWarned = goldPreview !== null || goldActive`，`sim.lateSpawned = goldActive`，全部来自权威帧，不用本地时钟推断。`sim.lateWarnAt = 85.05`、`sim.lateSpawnAt = 90.05`（`(frame + 1) × 0.05 s`，对应服务器处理第 1700/1800 帧时的 SimState 时钟），使现有 UI 的 `ceil(lateSpawnAt − now)` 在预告帧显示 5 s、第 1799 帧显示 1 s；`OnlineMapInfo` 同步暴露 `goldPreviewFrame=1700`、`goldSpawnFrame=1800`、`lateWarnAt`、`lateSpawnAt`。**同步约定**：若服务端调整金箱预告/落地帧，共享常量 `GOLD_PREVIEW_FRAME/GOLD_SPAWN_FRAME` 更新后客户端这些时刻自动跟随（当前协议固定 1700/1800）。真实后端实测中 `lateWarned`/`lateSpawned` 恰在权威帧 1700/1800 翻转、3 个金箱实体在帧 1800 同时激活（见 §6 弱网整局测试与 `tests/online-client-weak-report.json`）。若服务器 layout 显式声明没有金箱落点（`goldSpawns` 或 `goldIds` 为空数组），两者恒为 `false`；若未来 layout 改用其他字段名（两者都不存在），则继续跟随权威 `goldPreview`/`goldActive`。联机金箱事件仍作为原始 `goldPreview`/`goldSpawn` 放在 `frame.netEvents`，**不会**被映射成单机货运/空投的 `lateWarn`/`lateDrop`。`sim.goldRushActive` 仍恒为 `false`。

### 3.4 事件

- `frame.events`：`NetEvent → SimEvent` 映射（字段与原单机 `SimEvent` 一致），可直接复用 `src/main.ts` 的音效、飘字、重生横幅逻辑：
  - `eat`、`holeEat`、`pickup`（`duration` 已换算为秒）、`powerupEnd`、`levelUp`、`playerDeath`（`respawnAt` 已换算为秒）。
  - `holeRespawn`：本地洞的复活会映射为 `playerRespawn`（便于复用「隐藏重生横幅/护盾提示」），远端洞保持 `holeRespawn`。
  - `goldPreview` / `goldSpawn` / `roundEnd` 不在 `SimEvent` 联合内，只出现在 `frame.netEvents`；终局请使用 `frame.result` / `onRoundEnd`，**不要**把联机对局交给单机 `finalizeRound`（那会写本地最佳/冠军记录并显示单机结算）。
- 事件去重由 `shared/protocol.ts::applyDelta` 按 `lastEventId` 完成；全量快照不重放历史事件；重连/换局会清空尚未消费的事件队列。

### 3.5 主循环接入示意

```ts
// 在线阶段（online.getViewState().phase === 'playing' || 'result'）走这里：
const frame = online.sampleDisplay(performance.now());
if (frame) {
  renderer.sync(frame.sim, frame.events, dt, dt);
  renderer.render();
  handleOnlineEvents(frame); // 复用音效/飘字；自行处理 goldPreview/goldSpawn/frame.result
  if (frame.phase === 'playing' && !frame.spectator) {
    const cmd = input.sample(); // 现有 InputController：屏幕方向 → 世界方向
    online.setMoveInput(cmd.moveX, cmd.moveZ);
  }
  // HUD：分数/体型/排名/时间显示全部读 frame.sim + frame.seats；不写本地记录
  return;
}
// 离线阶段（menu / 单机 playing / paused / result）保持原逻辑不变
```

注意：

- 联机中 **不要** 调用 `sim.step`、`sim.reset`、`finalizeRound`、单机 `pauseGame` 的「冻结世界」行为；`Esc`/暂停菜单只调用 `online.setInputEnabled(false)` 并显示联机菜单（继续 / 退出对战 → `online.leaveRoom()`）。世界时间与对局继续由服务器推进。
- 进入对局前（倒计时结束、收到 `full` 快照）会触发 `onPhaseChange('playing')` 与 `onRoundStart(info)`；此时再让主循环切到在线渲染分支（或在主循环里直接判断 `online.sampleDisplay()` 是否返回帧）。
- `online.subscribe(listener)` 可监听大厅视图状态（`LobbyUI` 已使用），一般主流程只需 `onPhaseChange/onRoundStart/onRoundEnd`。

---

## 4. 需要最终集成修改的文件（本次未触碰）

最终把联机真正接进游戏画面，需要主线程修改以下文件（均不在本模块写入范围）：

| 文件 | 需要做的事 |
| --- | --- |
| `src/main.ts` | 启动时 `parseInviteCode` + `online.restore()` + `lobby.show()`（见 §2）；主菜单增加「好友对战」按钮调用 `lobby.show()`；主循环在 `online` 有显示帧时改用 `frame.sim/frame.events` 渲染与更新 HUD；`Esc`/失焦在联机中改为 `online.setInputEnabled(false)` + 联机菜单（不暂停世界）；结果阶段用 `frame.result`/`onRoundEnd`，不要调用 `finalizeRound`；「退出对战」调用 `online.leaveRoom()`；不要给联机对局调用 `applyResult` 写单机记录。 |
| `src/game/render/renderer.ts`（及可能需要 `holeView.ts`） | 目前 `GameRenderer` 构造时只为 `HOLE_DEFS`（固定 4 个洞）创建视图，`ENTITY_DEFS`/`PICKUP_DEFS` 取自单机布局。联机需要按 `frame.seats`（2–8 席，含 AI 补位/接管）动态创建/复用洞视图：ID 用 `seat.playerId`、名字用 `seat.name`、颜色用 `seat.colorA/B/C`、本地标记用 `seat.isSelf`（画本地箭头/高亮）。`sim.holes[0]` 恒为本地洞且 `isHuman:true`，相机/遮挡逻辑可继续工作。金箱火花等按 `frame.goldActive` 处理（`sim.goldRushActive` 联机恒为 false）。单机加载逻辑保持不变（按是否联机传入席位元数据/布局）。 |
| `src/game/ui.ts`（或新增联机 HUD） | 现有 `updateHud` 读取第一个 `isHuman` 洞、单机本地最佳、金潮 ×2 徽标；联机阶段应改用 `frame.seats + frame.sim` 显示自己的分数/体型（`sim.holes[0]`）、全员排行榜、服务器 `timeLeft`，隐藏本地最佳/金潮 ×2；`showRespawn` 可直接复用 `playerDeath/playerRespawn` 事件（已换算成秒）；联机结算与倒计时/重连/退出由 `LobbyUI` 承担，可用 `frame.result` 做背景或完全交给 `LobbyUI` 的结果面板。 |
| `index.html` / `src/style.css` | 主菜单增加「好友对战」入口按钮（与现有按钮不冲突的位置与样式）；如需在线 HUD 专属元素再加 DOM。`client/lobby/lobby.css` 随 `LobbyUI` 模块自动打包，全部 `.mp-*` 前缀，不影响现有样式。 |
| `tests/smoke.mjs` / `tests/screens/*` | 单机冒烟需确认新增主菜单按钮不破坏原有布局断言；可增加联机入口可见性断言。 |

`client/index.ts` 已导出所需全部符号；`LobbyUI` 的 `onUiSound` 可在主流程接入现有 `AudioEngine`。

---

## 5. 与 `shared/protocol.ts` 对齐的细节

- **连接**：`resolveWsUrl()` → `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws`；`vite.config.ts` 的 `server.proxy` 与 `preview.proxy` 都把 `/ws`（`ws: true`）代理到 `ws://127.0.0.1:8080`（可用环境变量 `BH_WS_TARGET` 覆盖）。`vite preview` 同样生效；生产环境由同源 HTTP 服务直接提供 `/ws`。
- **消息**：仅使用 `ClientMessage` / `ServerMessage` 联合：
  - 大厅：`createRoom {name, color?, requestId}`、`joinRoom {code, name, color?, requestId}`、`ready {roomId, ready}`、`setAiFill {roomId, enabled}`（仅房主）、`start {roomId}`（仅房主）、`leave {roomId, matchId?}`、`rematch {roomId, matchId}`。
  - 对局：`reconnect {roomId, matchId, playerId, reconnectToken}`、`input {roomId, matchId, seq, moveX, moveZ}`、`requestFull {roomId, matchId}`、`getResult {roomId, matchId}`、`ping {t}`。
  - 接收：`welcome`、`roomState`、`error`（直接展示服务端 `message`，缺省用错误码表）、`full`、`delta`、`result`、`left`、`pong`。
  - **开局失败提示（`START_FAILED`）**：服务端地图生成失败时先发 `error(START_FAILED, 中文原因)`，紧接 `roomState(lobby, 全员未准备)`。客户端将这次失败原因作为粘性大厅错误保留，穿越紧随其后的 `roomState(lobby)` 及无关大厅快照，稳定展示并允许重新准备/重试；本地下一次大厅交互（`ready`/`setAiFill`/`start`/`rematch`）、成功进入倒计时/开局（`full`）、离开房间、进入新房间或换局/重开时立即清除，绝不跨房间或跨局残留。其他非 `START_FAILED` 的大厅错误仍按原规则被下一条大厅快照清空。
- **房间与身份**：`roomId` 即六位邀请码；`self` 由 `welcome.playerId` / `full.you.playerId` 决定；房主由 `roomState.hostId` 决定；本地洞 ID 永远使用 `full.you.playerId`。
- **快照与差量**：直接使用共享的 `createViewFromFull` / `applyDelta` / `applyFull` 语义：
  - `MATCH_MISMATCH` / `STALE_DELTA`（跨房、旧局、重复/过期 tick）：丢弃。
  - `BASE_MISMATCH`：不应用该差量，发送 `requestFull`（250 ms 节流），收到 `full` 后整体替换视图并快照式校正预测。
  - 事件按 `lastEventId` 去重；`full` 不重放历史事件。
  - 差量 `holes` 只带变化字段（`HoleDelta`），由 `applyDelta` 合并进 `full` 的完整 `NetHoleState`。
- **输入（起步立即响应 + 限速 + 可靠停止）**：`InputScheduler` 同时服务 `setMoveInput`（意图变化即调用一次 `update`）和会话 25 ms 定时器（`tick` 中调用 `update`）。
  - **静止→首次非零（`start`）**：不等待下一个 50 ms 槽位；预算允许时在 `setMoveInput` 内同步发送 `{seq, moveX, moveZ}` 并 `predictor.pushSample`，本地预演与显示当帧推进。
  - **持续按住（`sample`）**：首次发送后每 50 ms 一个槽位（20 Hz），每槽携带最新方向；60 秒按住平均 ≤20 Hz；长停顿后不补发积压；变向不单独抢发，随下一槽位发送。
  - **松手（`release`）**：若之前确实发出过非零向量，立即发送零向量（不等槽位）；若预算暂时耗尽，零向量保持待发并**优先于任何新采样**，在下一个令牌（≤50 ms）可用时立即发出；若按键在发出任何非零前就松开则不发送任何消息。
  - **限速与快速反复按松**：客户端令牌桶 20 条/秒、突发容量 3（上限远低于服务端 20/s、容量 24 的输入桶）。快速点按（如 55 次/秒尝试）多数被丢弃/延后；预算为空时按住采样跳过该槽位（不排队），任意 1 s 窗口输出 ≤ 23 条；松手零向量始终优先并在最后一个非零输入后 ≤50 ms 内发出，最终状态可靠回到“停住”。
  - **同帧轻点不保证移动**：按下立即发出非零 `seq n`、松开立即发出零 `seq n+1`；服务端 20 Hz 帧只采用该帧内最高序号输入，两包同帧到达时零向量胜出，角色不会移动、也不得分。客户端只做本地移动预演，随后按权威 `acks` 校正并收敛到权威位置（预测误差不会写回权威状态，更不会在本地判定吞噬/得分）。
  - **失焦/菜单/后台/死亡/离开/终局**：`setInputEnabled(false)`、窗口失焦、`visibilitychange` 隐藏、本地洞死亡/观战、`leaveRoom`、终局都调用 `stop()`：若最后发出的是非零向量，**无条件立即**补发零向量（即使预算已空也不阻塞），并停止采样；恢复输入后按当前预算重新起步。
  - **序号与重连**：每连接/每局序号从 1 连续递增；重连/刷新恢复/换局 `resetSequence()` 同时重置序号基线与令牌桶（恢复满预算），旧连接上的输入与待发零向量不重放；`requestFull` 同连接恢复保留序号与预算状态。所有向量用 `moveX/moveZ`（世界方向，与 `shared MOVE_MODEL` 同坐标系），先经共享死区/归一化规则处理。
- **移动预演**：`LocalPredictor` 使用与 `shared/protocol.ts::stepMovement` 完全一致的加速度/速度/边界模型（测试用 500 组随机状态逐项比对，差值 < 1e-9；黑洞仅受边界钳制，可自由穿过不可吞场景物）。每次收到 `full`（新局、重连、刷新恢复、`requestFull`）都在 reconcile/重放之前用 `full.layout.bounds` 更新预测边界；畸形边界保持原值，自定义物理参数不受影响。仅本地洞位置/速度预演；收到权威帧后以 `acks[you.playerId]`（`full` 为 `you.lastProcessedSeq`）为准：丢弃 `seq <= ackSeq` 的未确认输入，从权威状态重放剩余输入；小误差（阈值 `1.6 + 0.35 × r`）进入渲染偏移按 90 ms 时间常数衰减，不跳屏；超过阈值、死亡/复活、换局、重连、`full` 替换、观战一律立刻对齐。`MatchView` 永不被预测写回。
- **远端插值**：远端洞与发生变化的动态实体进入 `PoseTrack`（时间戳为本地到达单调时间，保留 24 个样本）。渲染时钟 = `now − interpDelayMs`（默认 100 ms），在相邻样本间线性插值位置/旋转/路线距离；超出最新样本只保持不外推并报告 `holdingMs`；消失/传送不跨帧扫过。**由不可见变为可见的实体**（联机金箱在第 1800 帧激活、行人/车辆重生）在权威激活帧立即以权威位置出现，不额外延迟 100 ms；之后的位置变化再进入短缓冲插值。**行人动画状态**（`pedMode/vx/vz/alertX/alertZ/threatHoleId/reactUntil(秒)/fleeDirX/fleeDirZ/avoidSide`）与位姿样本同刻入队、按同一渲染时刻取「起始样本」的状态，模式切换与显示位姿严格同步；状态直接取原始 `delta` 条目，不继承旧生命/合并残留。真实弱网整局实测中 3 个金箱实体恰在权威帧 1800 激活。
- **服务器时钟与倒计时**：协议 `pong` 只回显 `t`，不带服务器时间，因此只估计 RTT；倒计时由 `roomState.countdownMs` 换算成本地 `Date.now() + countdownMs` 仅用于显示，到 0 后只显示「正在进入城市…」，真正开局以收到 `full` 为准。对局时钟完全由 `tick` 推算。
- **重连**：`createRoom/joinRoom` 声明 `capabilities:['lobbyReconnect']`；服务端 `welcome.capabilities` 确认后，客户端立即把 `{v:1, roomId, matchId:'', playerId, reconnectToken, roundNumber, lobby:true, lobbyReconnect:true, lobbyGraceMs}` 存入 `sessionStorage['bh.online.reconnect.v1']`（每标签页独立；不可用时退回内存，刷新后失效但仍支持不刷新的自动重连）。对局 `full.you` 把凭据换成 `matchId` 非空的局内凭据并保留能力标记；`rematch` 回大厅时转为大厅凭据。分享链接只含 `?room=CODE`，绝不携带凭据。
  - 对局/结算阶段连接意外断开：立刻进入 `reconnecting`，停本地输入；15 s 窗口内自动重连（第 1 次立即，之后退避 250 ms 起、指数增长至 2 s + 抖动；可在界面点「立即重连」）。每次尝试新建同源 WebSocket 并发送 `reconnect`；连接/响应超时（连接 8 s、等待 `full`/roomState 5 s）会放弃该次并继续退避。
  - 大厅/倒计时阶段断线（仅服务端确认支持 `lobbyReconnect` 时）：保留大厅画面并显示重连遮罩，房主 3 分钟、普通成员 30 秒窗口内自动重连；`reconnect` 省略 `matchId`，重连成功以 `welcome + roomState` 恢复同一 `playerId`/名字/颜色/房主权限/好友列表，不产生重复席位；倒计时中掉线或服务器取消倒计时后回到大厅并清准备。旧服务端/未声明能力时仍保持原行为：直接回入口并提示重新加入/倒计时已取消。
  - 重连成功以 `full` 全量覆盖：新 `matchId`（旧局不覆盖）、新 `reconnectToken` 存回、清空未确认输入、重置序号基线、预测立刻对齐、清空未消费事件（不重放旧粒子/音效）；若 `full.you.spectator === true` 则以观战身份显示且不发送输入。若 `full.result` 已存在直接进入结算。
  - 服务器返回终结性错误（`ROOM_NOT_FOUND`、`NOT_RECONNECTABLE`、`STALE_MATCH`、`INVALID_TOKEN`、`RECONNECT_*` 等）：清除凭据、关闭连接、回入口并显示服务器文案（如「房间已结束或不存在」）。超过窗口：回入口并提示「重连超时，已退出房间/对局」。
  - `roomState.members[].online === false` 映射为 `MemberView.online=false`，沿用 LobbyUI 现有「掉线 / 等待重连」和房主掉线页脚；房主离线时普通成员不能开局，离线成员超时清理或被房主开局锁席时释放席位/颜色；旧客户端瞬间掉线行为不变。
  - 主动退出/放弃重连：先发带凭据证明的 `leave` 再关闭，清空凭据，不再自动重连；连接已断开时开一个一次性临时连接发送凭据 `leave`，服务器立即释放席位/凭据并转交房主或删房。
- **心跳与后台恢复**：连接建立后每 2 s 发 `ping {t: 递增 id}`；6 s 未收到对应 `pong` 判定假死并触发重连；标签页隐藏期间暂停超时判定，恢复可见/网络恢复(`online`)时若上次 pong 已超过超时阈值会保留旧基线并在下一 tick 立即判死重连，否则重置基线并立即补一次 ping；若发现 socket 已死但未触发事件也会进入重连。旧心跳/旧连接 `pong` 因代次或 id 不匹配被忽略。大厅底部显示平滑 RTT；好友对战 HUD 复用现有 RTT 并置于排名卡下方，断线/重连或缺少样本时清空旧数字（显示「重连中」/「延迟 -- ms」），不保留陈旧延迟。
- **旧连接/旧局隔离**：每次 `transport.connect()` 生成新的代次号，旧 socket 的所有回调先解绑且回调内再次校验代次；会话层对 `roomId/matchId` 再校验，旧局 `delta/full/result` 不会修改新局；`applyDelta` 的事件去重保证同一建筑只消失一次、分数只加一次。
- **`full` 快照校验（`classifyFull`）**：只有同时符合「当前连接、房间、本地席位、局 ID、当前阶段」的快照才会被应用：
  - `lobby`（含终局点「再来一局」刚回到大厅）与普通 `entry`：**一律拒绝** `full`，上一局的 `full` 不可能把房间导回旧局（保留 `lastFullMatchId` 作废标记，且不重置本地局号/凭据）。
  - `countdown`：只接受新一轮的 `full`；与上一局 `lastFullMatchId` 相同的快照直接丢弃；若服务器已通过 `roomState(playing)` 公布新 `matchId`，快照必须与之相等；`you.playerId` 必须等于 `welcome` 中的本人 ID。
  - `playing` / `result`（已连接）：只接受**同一 `matchId`、同一 `roomId`、同一本地席位且 `tick` 严格更大**的 `full`（即 `BASE_MISMATCH` 后的 `requestFull` 恢复）。较旧或同 tick 的重复 `full` 被丢弃，视图不会倒退，也不会重复触发 `onRoundStart`。同连接恢复保留输入序号基线与未确认输入（不重置为 1、不丢未消费事件）。
  - 重连/刷新恢复（`reconnectActive`，含 `restore()`）：只接受凭据中 `roomId + matchId + playerId` 完全一致的 `full`，且同局 `tick` 不得小于断线前视图（刷新时无旧视图直接接受）；不匹配的快照被忽略，重连继续等待/退避，不会假装恢复成功。重连/换局/恢复会把输入序号重置为 1、清空待确认输入与未消费事件。
  - 结构不完整（缺字段/类型错误）的 `full` 一律忽略，不替换权威视图。
- **HUD 小地图与附近方向提示（不增加网络）**：右下角 `#mini-map` 是单个 2D Canvas 小地图（`src/game/minimap.ts`），按当前 `bounds` 与相机朝向投影显示「当前自身半径可吞资源热区」和存活洞标记（自己/真人/AI/接管分色）；未落地或仅预告的金箱/空投不计入热区，联机金箱仅在权威落地后计入，地标挑战模式 AI 不把地标计热。好友对战额外由 `src/game/nearby.ts` 在屏幕边缘为附近且完全离屏的存活真人对手显示方向箭头（不含自己、AI 补位与 AI 接管），带距离与屏幕进出滞回并避让 HUD/摇杆/小地图/其他箭头。两者只读取已有 `SimState`/`frame.seats`/权威视图与本地渲染投影，不新增消息、请求或服务端字段；单机只显示小地图，暂停/观战/重连/结算时隐藏。
- **Enter / IME 交互（`LobbyUI`）**：输入法组合期间（`compositionstart..compositionend`、`isComposing` 或 `keyCode === 229`，含 Safari 在 `compositionend` 之后才派发确认回车的情况）按 Enter 不会建房/加入；焦点离开输入框会复位组合状态。昵称栏 Enter 的意图：只要房间码非空（手填、邀请码被改了一半、或切回邀请流程后清空），都走加入/提示「请输入六位房间码」并聚焦房间码输入框，绝不误建新房；只有点「改为创建自己的房间」显式切到建房（且未再输入房间码）或普通入口房间码为空时才建房。房间码栏 Enter 始终尝试加入/提示补全。

---

## 6. 测试与结果

以下为旧版地图/规则下的测试记录（保持原样；本批变更未重跑，不代表新版本实测通过）：

| 命令 | 覆盖 | 结果 |
| --- | --- | --- |
| `npx tsc -p client/tsconfig.json --noEmit` | `client/` 严格 TypeScript（含导入的 `shared/protocol.ts` 检查） | 通过，0 错误 |
| `node tests/online-client.sync.test.mjs` | 心跳 RTT/时钟；插值 100 ms 缓冲与断流保持/传送；本地预演、未确认输入重放、死亡/复活/换局；小误差平滑收敛（<2 cm 约 0.65 s 内）与大偏差立即对齐；**输入调度**（静止后首次非零立即 `start`、按住 1 s 恰 20 条 = 1 次 immediate + 19 次 50 ms 样本、松手立即 `release` 零向量、短点按立即非零+立即零、40 次 55/s 快速按松限速在 burst 3 + 20/s 内且以零收尾、预算耗尽时释放延后 ≤50 ms、60 s 平均 ≤20 Hz、长停顿不补发、反压、`stop()` 不受预算限制、60 fps 等）；**50 ms RTT** 理想链路零预测误差；**150 ms RTT + ±22 ms 抖动**：只平滑不硬切、终态与服务器一致；与共享 `stepMovement` 500 组随机状态一致性、色板一致 | 通过，136 项 |
| `node tests/online-client.session.test.mjs` | 仅使用 `shared/protocol.ts` 报文 + 假 socket + 手动时钟：进入多人前不建连接；昵称/房间码校验；游客加入与身份映射（本地非 `player`、非首位）；房主 AI 补位/准备/开局门槛；倒计时取消与本地倒计时显示；`full` → `SimState` 字段/单位/席位；20 Hz 输入与松手零向量、输入禁用不暂停世界；远端/动态实体插值、断流只保持；差量事件映射、`pickup`/`respawn`/`shield` 单位换算；**同一建筑只消失一次**、重复事件不重复加分；`BASE_MISMATCH → requestFull` 节流与全量恢复；旧房间/旧局 `delta/full/result` 丢弃；并列排名与冠军、重复 `result` 幂等；**再来一局**（同房间码、新 `matchId`/种子、本地局号、清凭据）；断线 15 s 内自动重连（退避、立即重连、全量覆盖、序号基线重置、旧输入/旧事件不重放、token 轮换、观战）；15 s 超时与终结错误清凭据；**刷新恢复**（同标签页凭据、恢复原席位、已结束局直接显示结算、失效凭据回入口）；心跳 RTT 与超时触发重连；大厅/倒计时断线、主动退出、结算页断线重连后仍可再来一局；入口错误与超时；**新增 [13] `full` 快照校验**（终局回大厅/进入倒计时拒绝上一局 `full`、同局旧 tick/同 tick/错误席位/错误局/错误房间/畸形快照被忽略、同连接 `requestFull` 恢复保留输入序号与事件、重连/刷新只接受凭据对应的席位+局 ID 且不倒退）；**新增 [14] MapLayout 适配**（`mapSeed/mapVersion/rngState` 来自服务器 layout，兼容字符串 `bh-city-1` 与数值 `version/mapSeed`；`lateWarned/lateSpawned/lateWarnAt/lateSpawnAt` 在 1699/1700/1799/1800 帧按服务器金箱预告/落地切换、倒计时读数 5 s/1 s，无金箱 layout 恒 false；兼容 `bh-mapgen-<N>` + `mapVersion/mapSeed` 数值字段；实体由不可见变可见时当帧立即出现） | 通过，590 项（[27] 大厅/倒计时席位恢复 43 项：能力协商、房主 3 分钟/成员 30 秒窗口、离线 online=false 映射、假活心跳重连、刷新恢复、倒计时重连、再来一局大厅凭据、放弃重连临时连接凭据 leave、终结错误清凭据；[15] 行人动画状态 41 项；**新增 [16] 起步响应 34 项**：静止后首次非零在 `setMoveInput` 内同步发送并预演、不等 50 ms 槽位、49 ms 不发下一采样/50 ms 发、松手即时零、同帧按松两包按序发出且零胜出时最终收敛无位移无得分、30 次快速按松限速≤14 条且以零收尾后静默、`setInputEnabled(false)` 强制零/禁用期静默/恢复即刻起步、重连序号重置 1 且预算重置；**新增 [17] `START_FAILED` 回归 22 项 + [18] countdown 异步失败 19 项**：大厅内 `error(START_FAILED)`→`roomState(lobby, 全员未准备)` 与异步 worker 顺序 `roomState(countdown)`→`error(START_FAILED, roomId, 无 requestType)`→`roomState(lobby, 全员未准备)` 均保留中文原因，房主/客人回到可准备大厅、无关大厅快照不清空、重新 ready/重试/下一次正常倒计时与开局成功/取消倒计时/换局/再来一局/退出/换房均正确清除、异房间 `roomId` 的失败不锁存、非 `START_FAILED` 仍按原规则） |
| `node tests/online-client.ui.mjs` | 独立大厅 UI：无痕首次打开邀请链接（昵称空且自动聚焦、目标房间码已填可改、默认色已选、只有昵称+房间码两个输入、无需选模式/选色）；空昵称（含全角空格）拒绝、中文昵称、按回车直接加入；同昵称不同人（不同 `playerId`、仅本人带「你」）；`localStorage` 不可用时仍可加入；昵称记忆与编辑；失效邀请就地改码并重新提交；切换建房/邀请；房主改色/建房/复制房间码与邀请链接/AI 补位重置准备；房主开局 → 3 秒倒计时 → 进入对局后大厅整层隐藏；**并列排名**、数据列（总分/吞楼/吞对手）、冠军标记、再来一局等待服务器并回原房准备（房间码不变、局号 +1）；重连遮罩倒计时/立即重连/放弃重连、对局中仅显示遮罩；桌面 1440×900、竖屏 375×667、横屏 844×390 与 667×375 无横向溢出、面板不超视口、移动端按钮可点、8 人满房含 AI 徽标与重名 | 通过，184 项；截图 18 张（新增 [B] Enter/IME 路由回归 35 项：中文 IME 组合与确认选字回车不提交、真实 Chromium CDP IME、邀请码改半/清空不误建、手填半码提示补全、显式切建房后回车建房、切回加入后再改码不误建） |
| `node tests/online-client.live.test.mjs` | **真实后端双客户端**（自动在专用端口 18181 启动 `server/src/index.ts`，两个 `OnlineSession` 直连真实 WebSocket）：建房/错误码/同昵称同色加入（服务端分配不同 `playerId` 与空闲色）/大厅加入退出/房主 AI 补位重置准备/全员准备/3 秒倒计时/8 席（2 真人 + 6 AI）/双端同 `matchId` 同席位顺序/各自本地洞 ID/地图种子与 3 金箱落点一致；真实按键输入推动双方洞、**同一 tick 两客户端权威洞状态与实体状态完全一致**；本地显示收敛、远端插值接近权威；**局中关闭底层 Socket 后 1 s 内自动重连**：新连接替换、原席位/原 `matchId`、全量恢复 8 席、预测立刻对齐、序号从头、继续可移动且对方不掉线；退出/清凭据；另校验 `OnlineMapInfo/SimState` 的 `mapSeed/mapVersion/rngState` 来自真实服务器 layout 且初始 `lateWarned/lateSpawned=false` | 通过，39 项（快测约 15 s；新增真实服务器 blockThemes、行人字段完整性与 walk 非零速度断言） |
| `ONLINE_LONG=1 node tests/online-client.live.test.mjs`（`ONLINE_LIVE_PORT=18186`，约 140 s） | 在上述基础上真实打满 **120 秒 2400 帧**：终局冻结结算（8 席）、按分数降序与并列名次公式、各自本地高亮、冠军数一致、分数/吞楼/吞对手统计、结算 1.5 s 后保持不变；**再来一局**回原房准备（同房间码、清凭据、清准备）；由于主机 A 在 L3 掉线重连，服务器按 A5 规则把房主转给仍在线的 B，重连后的 A 为普通成员——断言结算大厅房主为 B 并由 B 成功开局第二局；第二局新 `matchId` + 新种子、分数/tick 清零 | 通过，53 项（`LIVE TWO-CLIENT PASS — 53 checks (long mode…)`，最终代码在新版服务端上重跑） |
| `node tests/online-client.lobby-reconnect.live-ui.mjs` | **真实后端 + Vite代理 + 双移动浏览器**（随机端口）：手机房主建房、复制邀请链接只含房间码不含 token、切后台断网保留席位与 3 分钟凭据、朋友原链接加入看到离线房主「等待重连」且不能开局、回前台自动重连同身份同房主无重复席位、大厅同标签页刷新恢复、房主重连后正常倒计时开局、同标签页打开另一房间新邀请不被旧凭据劫持 | 通过，21 项 |
| `node tests/online-client.lobby-reconnect.live.test.mjs` | **真实后端双 OnlineSession 单客户端**（随机端口）：房主独自建房断网不发 tick 保房、朋友离线期间用原房间码进入等待、房主自动重连保留玩家 ID/颜色/房主权限和好友列表、朋友同标签页刷新恢复席位并替换旧连接(4001)、房主重连后正常开局、局中 15 秒自动重连不回归、主动退出清凭据 | 通过，23 项 |
| `node tests/online-client.live-ui.mjs` | **真实后端 + Vite `/ws` 代理 + 双浏览器**（真实 `LobbyUI + OnlineSession + liveHarness`，专用端口 server 18183 / vite 5198 — 默认代理 8080，可用 `BH_WS_TARGET` 指向其他端口）：打开页面未进多人时服务器连接数 0；无痕主机建房；无痕邀请链接手机竖屏直接进入昵称表单（昵称空聚焦、码已填、默认色、无凭据）；同中文昵称加入；失效邀请真实报错→就地改码→回车加入→退出；AI 补位→准备→真实 3 秒倒计时→双方进入对局大厅隐藏、8 席帧；真实键盘移动推动权威位置、本地预演收敛、双端同 tick 快照完全一致；**刷新访客标签页**：无任何点击自动 `restore()` 回原局、同席位/同 `matchId`、凭据复用、tick 前进、键盘继续可动、无控制台错误；退出后回入口、清 `sessionStorage`、服务器连接归零 | 通过，31 项；另存 8 张真实联机截图 |
| `node tests/online-client.weak.test.mjs`（server `:18191`，约 155 s） | **真实后端双客户端弱网整局**：客户端 FIFO 延迟队列注入 50 ms RTT、150 ms RTT + ±20 ms 抖动、849.6 ms 双向停顿后按原序恢复、A 慢/B 快与 A 快/B 慢对调；真实 120 秒（`m_XYNURA_1`，`bh-mapgen-2`，`blockThemes` 16 项保留），线序严格校验 2400 条 delta（帧 0..2399，`tick 2399` 为末帧编号）；同 tick 权威视图比较 2315 个 tick、0 不一致；`lateWarned/lateSpawned` 在帧 1700/1800 翻转、三金箱帧 1800 激活；终局原始结果/公共排名/各端自身行与冠军字段分别校验；第 2 局无旧数据残留；**首个非零输入在按下后 0–0.1 ms 交给 transport**（中位 0 / p95 0 ms），输入→本机显示（**不含绘制**）n=26 中位 2.8 ms / p95 6.4 ms；输入→权威 ack（严格绑定本次按下的**首个非零输入**的 seq+方向+发送时间）n=26 中位 156.7 ms / p95 202.8 ms（50 ms RTT 组中位 62.6 ms），26/26 普通手势 + 2/2 停顿手势绑定验证通过；停顿中预测仍动、ack 仅后到、恢复收敛（详见 §9 与 `tests/online-client-weak-report.json`） | **通过，101 项**（`LIVE WEAK-NETWORK PASS — 101 checks`；本机回环 + 客户端延迟队列，**非真实公网**） |

### 长局实测记录

真实后端长局（`ONLINE_LONG=1 ONLINE_LIVE_PORT=18186 node tests/online-client.live.test.mjs`，MapLayout 新版服务端，最终代码上重跑）：**53 项全部通过**（含 120 秒整局、冻结结算、房主转交、新主机开局第二局）；详见 §9 测试记录。

> 说明：50 ms 以内 RTT 是设计目标而非保证值；八百余项检查中与延迟相关的断言均基于可控测试桩/客户端延迟队列/本机回环，**不代表真实公网弱网表现**。

---

## 7. 界面截图

位于 `tests/online-client-screens/`：

- 独立大厅（布局/交互测试）：`entry-invite-desktop.png`、`entry-invite-expired.png`、`entry-invite-mobile.png`、`entry-invite-landscape.png`、`entry-invite-landscape-small.png`、`lobby-guest-desktop.png`、`lobby-guest-mobile.png`、`lobby-host-desktop.png`、`lobby-host-landscape.png`、`lobby-full-mobile.png`、`lobby-full-landscape.png`、`lobby-rematch-desktop.png`、`countdown-desktop.png`、`countdown-landscape.png`、`result-tie-desktop.png`、`result-tie-mobile.png`、`result-tie-landscape.png`、`reconnect-desktop.png`。
- 真实后端 + 代理双浏览器（`live-ui`）：`live-invite-mobile.png`、`live-lobby-host.png`、`live-lobby-guest-mobile.png`、`live-lobby-ready-mobile.png`、`live-countdown.png`、`live-playing-host.png`、`live-playing-guest-mobile.png`、`live-after-refresh-mobile.png`。

---

## 8. 已知边界与待最终集成事项

1. **本次不改 `src/`**：真正的 3D 画面/HUD 仍由主流程接入（§4）。`liveHarness` 中的对局调试面板仅用于验证帧数据，不是最终界面。
2. `GameRenderer` 目前只识别固定 4 个 `HOLE_DEFS`；在最终集成改为按 `frame.seats` 动态创建洞视图之前，联机对局中非本地席位不会正确显示为各自颜色/昵称的洞。`frame` 数据已完整提供所需元数据与 `holes[0]=本地` 约定。
3. 联机金箱视觉/音效提示（预告 5 s、落地、每箱归属）需主流程按 `frame.goldPreview`、`frame.goldActive`、`frame.netEvents(goldPreview/goldSpawn/eat kind='gold')` 自行添加；`SimState.lateWarned/lateSpawned/lateWarnAt/lateSpawnAt` 已按联机金箱 1700/1800 帧填好，可直接驱动「空投预告/落地」徽标，但 **不要** 复用单机 `MapLayout.late.drops`（cargo/drop 实体）的落点标记或 `lateWarn/lateDrop` 事件来画联机金箱（联机是 3 个 `gold_01..03`）。`SimState.goldRushActive` 故意保持关闭以免误显示单机 ×2 金潮。主游戏 `GameRenderer` 现在依赖 `MapLayout`（`src/game/sim/mapgen.ts`）；联机渲染集成时应用 `frame.map` + `frame.sim.entities`（服务器 `RoundLayout` 的实体/布局）初始化场景，把服务器 layout 适配成渲染器需要的布局数据，而不是读取单机当前一局的全局 MapLayout。
4. `holeRespawn`/`playerDeath` 中 `respawnAt`、`shieldUntil` 为秒（已换算），服务器帧号本身只在 `frame` 层保留；主流程若需按帧精确显示请直接读 `getAuthoritativeView()`（只读）或 `netEvents`。
5. 页面在**大厅/倒计时**刷新也会用 `sessionStorage` 大厅凭据自动恢复原席位（需新服务端 `lobbyReconnect` 能力；旧服务端仍退回入口重新加入）；局中/结算页刷新沿用同一存储恢复原席位。新邀请链接指向其他房间时会清除旧凭据，优先显示新邀请。
6. 观战（超时被 AI 接管后重连）可正常显示与结算，但 `LobbyUI` 不额外显示「观战中」横幅；主流程可用 `frame.spectator` 自行提示并隐藏输入提示。
7. `localStorage` 记住昵称、`sessionStorage` 保管重连凭据均包裹 `try/catch`；无痕模式下会话内可用，关闭标签页后清除。

---

## 9. 测试记录

运行环境：macOS，Node v22.20.0，TypeScript 7.0.2，`playwright-core` + 本机 Chrome（headless 或 CDP IME），真实后端 `server/src/index.ts`（`npm start` 同款入口，`tsx`）。最终结果基于当时的新版 MapLayout 服务端（`bh-mapgen-2`）、含行人状态的 `shared/protocol.ts` 与当时 `src/game/sim/types.ts`；属于旧版记录，保持原样。

| 日期 | 命令 | 实际结果 |
| --- | --- | --- |
| 2026-12-16 | `npx tsc -p client/tsconfig.json --noEmit` | 0 错误（另以 `--noUnusedLocals --noUnusedParameters` 复核亦为 0） |
| 2026-12-16 | `node tests/online-client.sync.test.mjs` | **OFFLINE SYNC PASS — 136 checks** |
| 2026-12-16 | `node tests/online-client.session.test.mjs` | **ONLINE SESSION PASS — 400 checks** |
| 2026-12-16 | `node tests/online-client.ui.mjs` | **ONLINE LOBBY UI PASS — 184 checks** |
| 2026-12-16 | `node tests/online-client.live.test.mjs`（server `:18181`，约 15 s） | **LIVE TWO-CLIENT PASS — 39 checks (fast mode)** |
| 2026-12-16 | `ONLINE_LONG=1 ONLINE_LIVE_PORT=18182 node tests/online-client.live.test.mjs`（约 140 s） | **LIVE TWO-CLIENT PASS — 53 checks (long mode incl. full 120 s round + rematch)** |
| 2026-12-16 | `node tests/online-client.live-ui.mjs`（server `:18183` + vite `:5198` 代理 `/ws`） | **LIVE BROWSER E2E PASS — 31 checks** |
| 2026-12-16 | `node tests/online-client.weak.test.mjs`（server `:18191`，约 155 s，报告写入 `tests/online-client-weak-report.json`） | **LIVE WEAK-NETWORK PASS — 101 checks (1 full 120 s round + rematch sanity; not a public-network measurement)** |

### 行人动画状态实测（`sampleDisplay` 输出 ↔ 权威数据）

- **离线逐字段测试**（`tests/online-client.session.test.mjs` [15]，41 项）：`full` 快照直接输出 `pedMode/vx/vz/alertX/alertZ/threatHoleId/reactUntil/fleeDirX/fleeDirZ/avoidSide`；`delta` 按 100 ms 缓冲对齐——例如 react 样本在 t=1200 到达时，`sampleDisplay(1250)`（renderTime 1150）仍显示 walk 模式/速度且位姿插值趋向 react，`sampleDisplay(1350)` 才切换为 react（`reactUntil 120 帧 → 6 s`、`vx/vz=0`、`threatHoleId='p2'`、`alert=(5.5,2.2)`、`fleeDir=(0.6,0.8)`、`avoidSide=-1`）；flee/calm 同理；被吞后 100 ms 窗口内保留最后可见位姿/状态，窗口结束 `active:false` 且 **不暴露任何行人字段**（断言 `shared applyDelta` 确实在失活实体上留下旧字段，而 `SimState` 全部为 `undefined`）；再生当帧立即激活且只带新生命字段；第二次生命被吞后用一个**省略部分字段的再生差量**验证旧生命的 `threatHoleId/fleeDir/reactUntil/alert/avoidSide` 不会经合并残留复活；重连全量快照中行人字段完整替换断线前状态，失活实体的旧字段被清洗。
- **真实服务器实测**（`tests/online-client.live.test.mjs` 与弱网整局）：`sampleDisplay` 中每个带 `pedMode` 的行人都具备完整字段且对应权威行人（模式合法、`vx/vz/alertX/alertZ/fleeDirX/fleeDirZ` 有限、`reactUntil` 为秒且 0≤值<15、`threatHoleId` 为 `null|string`、`avoidSide` 为 ±1）；walk 行人 `hypot(vx,vz) > 0.2`，`props.ts` 不再因缺字段退回 `walk/0` 速度。`OnlineMapInfo.blockThemes` 与权威 `layout.blockThemes` 深比较一致且为独立拷贝（真实布局 16 个街区主题），`mapVersion` 与服务器数值一致（本次 `bh-mapgen-2` / `2`）。

### 弱网整局实测数据（`tests/online-client.weak.test.mjs` 最后一次运行）

> 测量性质：**不是真实公网测量**。客户端 A/B 是同一台机器上的真实 `OnlineSession`，通过真实 WebSocket 连接本机 127.0.0.1 上项目自有服务进程；延迟、抖动与停顿由**客户端自己的 FIFO 延迟队列包装层**（`DelayedSocket` + `LinkShaper`）在发送/接收两个方向注入，交付时间单调递增，同一连接绝不乱序；没有修改系统网络、代理其他服务或改动 server/shared/src。

- **对局**：`m_XYNURA_1`，地图 `bh-mapgen-2`（`mapVersion=2`、`mapSeed=seed=2993028251`、`blockThemes` 16 项），8 席（2 真人 + 6 AI 补位），真实 3 秒倒计时后打满 2400 帧（`startedAtMs ≈ 120044`），终局 tick 2399。第 2 局 `m_XYNURA_2`，新种子 `1399694764`。本次无死亡重试（`retries=[]`）。
- **链路轮换**：① 双方 50 ms RTT（25+25 ms）各 3 次手势；② 双方 150 ms RTT + 每方向 ±20 ms 抖动各 3 次；③ 双方暂停收发队列 849.6 ms 后按原序释放并恢复，停顿后另做 1 次 150 ms+抖动正常手势；④ 对调：A 慢（150 ms+抖动）/ B 快（50 ms）各 3 次；⑤ 再对调：A 快 / B 慢 各 3 次。每端 **13** 个有效手势，合计 **26** 个样本。
- **起步发送时延（`firstNonZeroSendMs` / `firstNonZeroWireMs`）**：定义为按下 → 本次首个非零输入由 session 交给 client transport（`queuedAt`，尚未叠加注入的上行延迟）以及实际写入 WebSocket（叠加延迟/抖动后）的时间。全部 `n=26`：`sendMs` 中位 **0 ms** / p95 **0 ms**（范围 0–0.1 ms）；`wireMs` 中位 60.9 ms / p95 89.8 ms（与各阶段注入上行延迟一致，50 ms RTT 组中位 25.2 ms）。说明静止→起动不再等待 0–50 ms 的 20 Hz 采样槽位。
- **输入 → 本机显示移动（`displayMs`，不含绘制）**：定义为按下移动意图 → 5 ms 驱动循环调用 `sampleDisplay()` 后首次看到本地洞渲染位置移动 ≥ 0.05 世界单位；**只测到渲染数据（`SimState` 本地预演位置），不包含 `renderer.sync`、Canvas/WebGL 绘制或合成器**。全部样本 `n=26`，中位数 **2.8 ms**，p95（nearest-rank）**6.4 ms**，范围 0–6.4 ms；A：n=13 中位 **3.2 ms** / p95 **6.4 ms**；B：n=13 中位 **2.6 ms** / p95 **6.4 ms**。（上限来自 5 ms 轮询量化与意图事件到达时机，与 RTT 基本无关。）
- **输入 → 权威 ack（`ackMs`，不含绘制；严格绑定本次手势的首个非零输入）**：
  - 口径：每次按下前先 `waitSettled`（`pendingInputs=0`，此前输入全部已确认）；按下时记录 `seqBefore = acks[selfHoleId]`，并令 `targetSeq = seqBefore + 1`（本次按下后第一个会被发出的移动输入序号）。`ackMs` 从按下计时，到首个已应用权威差量满足 `acks[selfHoleId] >= targetSeq` 为止。**每次手势都在客户端 wire log（`shaper.upLog`）中校验**：按下后送达服务端队列的**第一条** `input` 消息必须 `seq === targetSeq`、方向非零且与本次按下的归一化 `(dx, dz)` 一致（`moveX/moveZ`）、`queuedAt >= 按下时刻`，实际转发时刻 `at` 不早于 `queuedAt` 且不晚于 ack 观测时刻，`ackValue >= targetSeq`，按下前发出的最大 seq < `targetSeq`；不满足即判失败（`first-input-not-gesture-seq` / `first-input-direction-mismatch` / `ack-not-bound-to-gesture-seq`），不会用历史 ack 或别的输入冒充本次确认。停顿手势使用同一规则，并额外要求 `targetSeq` 的输入只在队列恢复后送达。
  - 结果：全部样本 `n=26`，中位数 **156.7 ms**，p95 **202.8 ms**，范围 59.7–215.4 ms；A：n=13 中位 **154.9 ms** / p95 **200.5 ms**（59.7–200.5 ms）；B：n=13 中位 **162.2 ms** / p95 **215.4 ms**（59.8–215.4 ms）。**26/26** 普通手势与 **2/2** 停顿手势通过 wire-log 绑定校验；本次各手势 `firstSeq` 范围 1–89，`ackValue ≥ firstSeq` 全部成立。
  - 按链路拆分（中位数 / p95）：50 ms 双方 62.6 / 99.5（A 60.6/72.8、B 60.4/101.5，上一轮实现改造前为 73.5/73.5，更早一次为 113.6/113.7）；150 ms+抖动双方 170.8 / 215.4（A 194.6/228.8 级别，本轮 A 154.9 综合含各阶段；分组明细以报告 `latency.byProfile` 为准）；停顿后抖动 179.2 / 196.1；对调① A（慢）130.5/200.5（组内 6 手势混合）、B（快）；对调② A（快）、B（慢）139.3/202.8。快/慢分组中位（`slowVsFastAckMedianMs`）：A 快 **84.4** vs 慢 **162.3**；B 快 **71.8** vs 慢 **190.3**——ack 延迟随各自当前链路变化而非随席位固定。
  - 结论：50 ms RTT 下中位 ack 已从约 113 ms 降到约 60 ms（接近理论上限：首包立即发出 + 单程 25 ms 上行 + 服务端 50 ms 帧定时 + 25 ms 下行）；本地预演不等待上行。
- **停止输入后收敛**：每个手势松手后 `pendingInputs=0`、`offsetMagnitude=0`、本机显示位置与服务端权威位置误差最大 **0**（阈值 < 0.02），收敛耗时中位 576.1 ms / p95 696.6 ms（范围 421.2–700.5 ms）；全部阶段结束后空闲状态同样收敛（无待确认输入、无残余校正偏移、终局显示与权威位置重合）。
- **停顿与恢复**：849.6 ms 双向停顿期间两端 `connection` 始终为 `connected`（未触发误判心跳超时/重连），队列恢复时 A 积压 发送 4 / 接收 19 条、B 积压 发送 4 / 接收 18 条；停顿中本地预演仍立即移动（采样 1.3/1.4 ms，首非零输入在停顿期间 0.03/0 ms 交给 transport 并排队），权威 ack 只在队列恢复后到达（A 122.4 ms 后，`firstSeq=43 → ackValue=46`；B 115.9 ms 后，`firstSeq=43 → ackValue=46`），期间无 ack 提前到达；恢复后按原序送达、无丢失、两端收敛（显示↔权威误差 0）。
- **同帧权威状态一致**：5 ms 监视循环在两端持有相同 tick 时深比较完整权威视图（`holes/entities/pickups/goldPreview/goldActive/acks/phase/lastEventId/result`）；共比较 **2315** 个不同 tick（覆盖 tick −1 … 2399，含终局 2399），**不一致 0 次**。
- **线序、帧数与异常**：每端 1 个 `full`、**2400** 个 `delta`（帧编号 0..2399，`prevTick === 2399` 是末帧编号；测试显式断言 `deltas.length === 2400`、首条 tick 0、末条 tick 2399、`baseTick→tick` 连续无缺帧）、1 个 `result`；输入序号连续（A/B 各 95 条，含第 2 局重新从 1 开始）、`requestFull` 0 次、`reconnect` 0 次、连接异常 0 次、服务端 error 0 次。
- **终局冻结与视角字段**：原始 `MatchResult`（`winners`、8 席 `ranking` 分数/名次/统计）两端深比较完全一致；**公共排名**（去掉 `isSelf`）完全一致；分别校验 A/B 各自恰有一行 `isSelf=true` 且为本人席位、该行与原始排名中本人条目一致、`isChampion` 等于 rank 1 且属于原始 `winners`、`selfChampion` 等于本人是否在原始 `winners` 中、`championCount` 等于原始 `winners.length`。本次结果：冠军 `ai_1_2`（薄荷，33069 分），A `疾风` 52 分第 7、B `慢半拍` 0 分第 8；两端 `selfChampion=false`、`championCount=1`。结算后保持不变。
- **无跨局污染**：`再来一局` 后两端回原房大厅（`roundNumber=2`、`result=null`、旧视图清空，旧局凭据转为 `matchId:''` 的大厅席位凭据）；第 2 局 `matchId/seed` 全新（`m_XYNURA_2` / `1399694764`）、`tick=4`（检查点）、第 2 局 `full` 装入时 8 席分数全为 0 且不带上一局 `result`、人类随后只有少量新得分、第 2 局开始后的事件全部属于 `m_XYNURA_2`、第 2 局输入序号从 1 连续（1..7）、旧局 `result` 未被再次触发；第 2 局手势正常（A 显示 6.4 ms / ack 101.5 ms，B 显示 6.3 ms / ack 101.4 ms）。
- **终局公共目标**：`SimState.mapSeed/mapVersion/rngState` 与服务器 layout 一致（`2993028251` / `2`）；`lateWarned` 与 `lateSpawned` 在两端都**恰好在权威帧 1700 与 1800 翻转**，3 个金箱实体（`gold_01..03`）**恰好在帧 1800 同时激活**；`lateWarnAt=85.05`、`lateSpawnAt=90.05`。

### 发现并修复的问题

- **起步响应与大 RTT 首按延迟**：`InputScheduler` 原实现静止→非零必须等下一个 50 ms 槽位（0–50 ms 额外延迟，极短点按可能整段漏掉）。现改为静止后首次非零立即 `start` 发送并同步预演，后续保持 50 ms `sample`，松手立即 `release` 零向量，客户端令牌桶（20/s，突发 3）限制快速反复按松，强制 `stop()` 不受预算限制；服务端仍按 20 Hz 帧裁决（同帧零胜出不保证轻点移动），客户端不判定任何结果。重跑弱网 50 ms RTT 组 ack 中位由约 113 ms 降至约 60 ms，首个非零输入交给 transport 中位 0 ms（p95 0–0.1 ms），本机显示 p95 6.4 ms；新增 sync [5] 24 项与 session [16] 34 项覆盖静止起步、同帧再松、快速切换/反复按松、失焦/禁输入、持续按住频率、重连序号与预算、反压与收敛。
- **`START_FAILED` 提示被紧随的大厅快照清空**：服务端地图制作失败先发 `error(START_FAILED, 中文原因)` 再发 `roomState(lobby, 全员未准备)`，原 `handleRoomState` 立即重置 `error: null`。现以 `lobbyFailure` 粘性保留该原因：既覆盖大厅内失败（`error` 后紧跟 `roomState(lobby)`），也覆盖异步地图 worker 在 `roomState(countdown)` 广播之后失败的真实顺序（`roomState(countdown)` → `error(START_FAILED, roomId, 无 requestType)` → `roomState(lobby, 全员未准备)`，countdown→lobby 的 `resetRoundState` 不再清除该失败），且仅当 `error.roomId` 属于当前房间时锁存。房主和客人均回到可准备大厅、原因持续可见，允许重新准备/重试（本地下一次大厅交互清除），成功进入下一次正常倒计时/`full`、离开/换房、换局/再来一局时清除、不残留；新增 session [17] 22 项大厅顺序回归 + [18] 19 项 countdown 后异步失败回归。
- **行人动画数据缺失**：`buildSimState` 原只复制位姿，`props.ts` 只得退回 `walk/0` 速度。现从原始 `full/delta` 传递 `pedMode/vx/vz/alertX/alertZ/threatHoleId/reactUntil(帧→秒)/fleeDirX/fleeDirZ/avoidSide`，与位姿样本共用时间线并按 100 ms 插值起始样本对齐；失活/再生不继承旧生命字段（即使合并后的 wire entity 残留旧字段），再生与金箱激活当帧立即出现。
- **`OnlineMapInfo.blockThemes` 缺失**：已保留服务端 `layout.blockThemes` 独立拷贝，并与 `mapVersion/mapSeed/lateWarnAt/lateSpawnAt` 一并暴露；真实服务端 16 个街区主题实测一致。
- **弱网测试 ack 口径**：由「acks 超过按下前值」改为绑定 `targetSeq = 按下前 acks[self]+1`，并在 wire log 校验该 seq 的输入在按下后发出、ack 在其后到达；重跑 26/26 + 2/2 全部验证通过。
- **`LobbyUI` Enter/IME**：加入组合态拦截（`compositionstart/end`、`isComposing`、`keyCode 229`、失焦复位）与显式加入/建房意图判定；35 项 UI 回归（含真实 Chromium CDP IME）。
- **`full` 快照过期/倒退**：`classifyFull` 拒绝大厅/普通入口的 `full`、拒绝倒计时旧局与错误席位/局 ID、拒绝同局旧/同 tick `full`；同连接 `requestFull` 恢复保留输入序号与未消费事件；重连/刷新凭据校验；新增 33 项测试。
- **联机金箱出现延迟 100 ms**：金箱/重生实体在权威激活帧立即出现（之后移动再插值），弱网复测三箱帧 1800 同时激活。
- **测试自身问题（已修正，不掩盖）**：弱网测试启动期 `fetch` 重试、结果比较改为原始 `MatchResult` + 去掉 `isSelf` 的公共排名 + 各端自身行/冠军归属分别校验、第 2 局改为在 `onRoundStart` 捕获全量零分/无旧 `result` 快照再检查后续得分；中途服务端迁移阻塞时未改 server/shared/src，保留命令待迁移完成后全部重跑。
- **既有发现保留**：联机房主掉线后由服务端转交房主（长局测试由新主机 B 开局第 2 局）；观战不参与本地预测；`RoundLayout.version` 为字符串标签时 `layoutIdentity` 优先读取 `mapVersion/mapSeed` 数值字段。
