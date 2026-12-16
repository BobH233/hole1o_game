# 开局地图准备隔离与出生点顺序

本轮只改动服务端开局准备与出生点顺序，不涉及 `match.ts`、共享协议、平衡脚本或其它文件。新增运行时代码：

- [`server/src/layoutWorker.mjs`](../server/src/layoutWorker.mjs)：工作线程入口（纯 JS 启动器）。
- [`server/src/layoutWorkerHost.ts`](../server/src/layoutWorkerHost.ts)：准备任务池、资源限制、超时、取消/关闭与结果校验。
- [`server/src/server.ts`](../server/src/server.ts)：倒计时期间预生成、失败回退大厅、生命周期回收。
- [`server/src/layout.ts`](../server/src/layout.ts)：出生点顺序按种子洗牌、移除静默放宽间距兜底。
- [`Dockerfile`](../Dockerfile)：运行阶段补齐 `/app/package.json`（`type: module`），修复 `/app/shared` 与 `/app/src` 的模块作用域。

## 1. 生产默认：倒计时内异步准备地图

### 流程

1. 房主 `start` 通过校验后，`startCountdown` 立刻确定本局实际 `seed`，创建准备任务并进入 3 秒倒计时；同时在工作线程中调用 `buildRoundLayout(seed)`。
2. 地图在倒计时结束前完成：结果暂存在房间的准备任务上，倒计时到点后同步 `startMatch`，保持现有 3 秒倒计时、`full tick=-1`、首帧在 50ms 后处理的语义。
3. 地图在倒计时到点后才完成：倒计时定时器只记录“到点”，不阻塞主线程、不等待同步生成；工作线程消息到达后立即开局，`matchStartAt` 使用实际开局时刻，首帧仍延后 50ms。
4. 测试注入的同步 `layoutFactory` 保持原有同步行为与手动时钟确定性；异常与损坏返回值同样走失败回退，不向主进程抛出。

### 工作线程兼容性

`Dockerfile` 以 `node --import tsx src/index.ts` 启动，生产只复制 `server/src`、`shared` 与 `src/game/sim`。worker_threads 不会自动继承主线程的 tsx 加载钩子，因此 `layoutWorker.mjs` 先调用 `tsx/esm/api` 的 `register()`，再动态 `import('./layout.ts')`，不需要新依赖或额外构建步骤，也不依赖 `tsconfig.json` 存在。

**生产容器修复记录**：运行阶段原先只复制 `server/package.json`（作用域仅 `/app/server`），`/app` 根没有声明 `type: module` 的 `package.json`。于是 `/app/shared/protocol.ts`、`/app/src/game/sim/*.ts` 落在 CommonJS 默认作用域；主线程由 `node --import tsx` 的 CJS 钩子掩盖了问题，但工作线程里 `mapgen.ts` 被当作 CJS，`require('./constants')` 找不到无扩展名 TS 模块，报错 `Cannot find module './constants'`，房间回大厅并等待 `START_FAILED`，部署 smoke 只表现为等待 `full` 超时、服务端无日志。修复为：

1. `Dockerfile` 运行阶段新增 `COPY package.json /app/package.json`，使 `/app/shared` 与 `/app/src` 与仓库本地/构建阶段一致按 ESM 解析。
2. `layoutWorker.mjs` 同时注册 `tsx/esm/api` 与 `tsx/cjs/api` 钩子，对缺少祖先 `package.json` 的部署副本也能兜底解析无扩展名 TS 导入。
3. `server.ts` 在准备失败时输出服务端诊断，仅含固定阶段与原因：`[black-hole-multiplayer] start preparation failed stage=<layout-worker|layout-factory|layout-validation|start-match> reason=<截断单行原因>`；不包含房间码、昵称、playerId、重连凭据或其它用户信息。

在 amd64 镜像/Apple Silicon 仿真环境下单次工作线程（含 Node/tsx 启动与地图生成）实测约 0.7s，仍在 3 秒倒计时内完成；准备超时默认 15s 计入仿真余量。

### 资源限制与超时

`LayoutPrepPool` 默认：

- 同时最多 2 个工作线程（`maxWorkers=2`），其余房间任务排队，避免多房同时开局占满 CPU/内存。
- 每个线程 `resourceLimits`：`maxOldGenerationSizeMb=192`、`maxYoungGenerationSizeMb=32`、`stackSizeMb=4`。
- 单任务超时 15000ms；超时终止线程并按失败处理。
- 每个任务独立线程、独立 `workerData={seed}`，不共享地图对象。

### 失败处理：明确返回大厅可重试

任一环节失败（工作线程抛错、加载失败、超时、退出、`seed` 不匹配、布局结构校验失败、`startMatch` 构造异常）都只影响当前房间：

1. 取消当前准备任务/定时器，清空 `room.layoutJob`。
2. 房间回到 `lobby`，`match` 保持为 `null`，所有真人 `ready=false`，成员、房间码与房主保持不变。
3. 向当前房间在线连接发送 `error`：`code='START_FAILED'`、带 `roomId`、中文 `message` 提示已返回大厅可重试；随后广播 `roomState(phase='lobby')`。
4. 玩家重新准备后即可再次 `start`，下一次使用新 `seed`。不删除房间、不影响其它房间、不触发进程退出。
5. 若 `startMatch` 已部分修改房间字段后抛错，也会清理回大厅。

没有采用“失败时用安全布局硬开”的分支；正常成功路径会校验 worker 返回的 `seed` 与 `layout.seed` 都等于任务 `seed`，并把同一 `seed` 与布局交给 `Match`，客户端 `full.layout.seed/mapSeed` 与实际对局 `seed` 一致。

### 取消、离房、重开与关闭

- 倒计时中玩家 `leave` 或断线、房间删除、`startCountdown` 重开、`GameServer.close()` 都会调用 `cancelLayoutJob`：使任务 `cancelled`、从队列移除或终止工作线程、清空定时器。
- 每个任务带有唯一任务对象身份与房间引用；回调只处理 `!room.deleted && room.layoutJob === job && !job.cancelled && room.phase==='countdown'` 的结果，因此过时工作线程结果不能串入新一局或已回大厅/已删除的房间。
- 关闭服务端会等待所有工作线程终止完成。
- 取消不消耗对局 `matchId`；重开重新选取 seed（`nextSeed` 会避开同房上一 seed）。

## 2. 出生点资源公平性与间距

### 席位顺序（固定席位偏置）

当前规则以 `server/src/layout.ts` 为准：`pickBalancedSpawnSet` 在满足硬门槛（无碰撞、8 格内 ≥2 可吞且静态 ≥2、14 格内 ≥6 且静态 ≥4、两点间距 ≥8）的候选池中，以 `items8`/`base8` 中位数为目标，用多排序贪心构图并优先最小化对中位数总偏离、再最小化房内方差，其次最低资源；`orderSpawnSet` 的首对优先选公平合格（8 格可吞数量差 ≤1 且 8 格基础分差 ≤30）且距离 ≥28 的配对，无则选公平合格且距离 ≥24，仍无则回到距离保底路径；首对内部先后与其余 6 席按地图种子洗牌，同种子结果完全可复现。

> 旧版规则（mapgen v2）历史记录：当时 `orderSpawnSet` 保留原公平首对选择逻辑，首对从 8 个已选点中按“资源差异最小且尽量远（目标 ≥28）”选出；首对内部先后由地图种子决定，其余 6 席按地图种子做 Fisher–Yates 洗牌，选中的 8 个点位坐标集合与当时修改前一致。下方旧版坐标对比与实测数据保持原样；当前 mapgen v3（外圈绿地/边界变更）与新选点规则未重测。

`server.ts` 中 participants 的种子洗牌保持不变。房间内真人入座本就经过该洗牌，因此不存在“房主/先加入者固定拿富点”的结论；本次修正的是布局内“席位索引固定对应富/贫点”的统计偏置，不新增任何第二层参与者乱序。

现有 112 个回归种子实测（真实 `Match` tick=-1 权威初始位置，按 `size <= 0.92 × EAT_RATIO` 统计 8 格内可立即吞食食物）：

- 各席 8 格可吞数量均值（席 1..8）：`5.96 / 5.96 / 6.38 / 6.11 / 6.38 / 6.29 / 6.29 / 6.48`
- 后 6 席均值最大差 `0.37`（修改前后 6 席按资源降序，均值存在数格差距）
- 后 6 席 8 格基础分均值最大差 `5.1`（各席均值 `81.3..89.3`）
- 首对公平约束、全部两两间距 ≥8、所有硬门槛断言仍通过

回归测试写入 `server/test/dynamics.test.ts`（112 种子席位资源均值、同种子顺序可复现）。

### 间距兜底

`chooseInitialSpawns` 移除了“放宽到 7”以及“无间距直接取 8 个”的静默兜底。若候选池无法在保持 `MIN_SPAWN_DIST=8` 和硬门槛的前提下选出 8 点，`buildRoundLayout` 明确抛错，由开局准备层捕获并让当前房间回大厅重试，而不是生成低质量布局。

## 3. 验证

- `cd server && npm run typecheck`：通过。
- `cd server && node --import tsx --test test/ws.integration.test.ts test/dynamics.test.ts`：通过。
  - 注入 `layoutFactory` 抛错 / 返回损坏布局：当前房回大厅、无 `full`、可再次准备开局、成员不丢。
  - 默认工作线程路径：倒计时到点等待准备不阻塞事件循环、并发多房独立开局、已有房间继续按帧推进、`layout.seed === match.seed`；首帧仍为开局后 50ms。
  - 倒计时中离房取消后旧 worker 完成不串局，换人重开后使用新 seed/matchId 正常收 `full`。
  - `LayoutPrepPool` 取消运行中/排队任务、关闭回收、线程加载失败只回调失败。
  - 失败诊断日志仅包含 `stage=... reason=...`，回归断言不泄露房间码/昵称/playerId/凭据。
- 生产默认命令短联调（`node --import tsx src/index.ts`，真实 WS 两客户端）：倒计时约 3.0s 后收到 `full tick=-1`，随后收到 `delta tick=0`，`layout.seed===layout.mapSeed`、8 个出生点最小间距满足要求，`/healthz` 正常，`SIGTERM` 干净退出（exit 0）。
- Docker 真实镜像双端短测（`docker --context colima-claude-env` 从独立副本构建，临时容器仅绑定 `127.0.0.1`）：使用固定旧版 `deploy-smoke.mjs` short 模式通过（4.0s）；日志显示倒计时 3.0s 后双端收到一致 `full`、初始 `delta tick=0`、真实输入吞食事件与双端位移归属均正常，容器 stdout 无失败诊断。
- 验证时 `npm test` 全部通过本轮相关用例；`rules.test.ts` 的 `B2② 帧初半径判定` 存在与本轮改动无关的既有失败（位于 `match.ts` 半径成长逻辑，本轮未修改该文件），因此未据此改动其它文件。边界：`START_FAILED` 是既有 `ErrorMessage.code` 字符串扩展，未改共享协议类型；若客户端只按固定错误码映射，会显示服务端中文 `message`。
