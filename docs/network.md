# 黑洞大冒险 · 好友对战网络协议与联调指南

本文件是服务端（`server/`）与客户端（`src/`）之间的实现契约，配合 [玩法设计](multiplayer.md)、[20 项验收计划](multiplayer-acceptance.md) 使用。共享类型、常量、共享移动模型与快照还原辅助全部在 [`shared/protocol.ts`](../shared/protocol.ts)，客户端与服务端都直接 import 它。

> 状态（2026-12-16）：`server/` 权威 WS 服务端已实现并可独立运行，可通过 `cd server && npm test` 复测；联机客户端模块位于 `client/`（由前端同事维护，直接 import 本协议）。本文末尾记录实际运行与 Docker 回环验证结果。

---

## 1. 本地对接（Vite 开发 / 单服务生产）

### 1.1 只启动服务端（同源静态 dist + /healthz + /ws）

```sh
cd server
npm ci
npm start                 # 默认 0.0.0.0:8080，静态目录默认 <项目根>/dist
# 或：PORT=8080 DIST_DIR=../dist npm start
curl http://localhost:8080/healthz
```

- `/` 等 GET 请求由 `dist/` 提供静态文件（无扩展名路径回退 `index.html`）；`/healthz` 返回 `{ok, protocolVersion, rooms, roomsByPhase, connections, uptimeSec}`。
- `/ws` 同源 WebSocket 升级端点；其它路径升级被拒绝。单个 Node 进程同时承载 HTTP 与 WS。
- 生产前端与 WS 同源：客户端用 `const proto = location.protocol === 'https:' ? 'wss' : 'ws'; new WebSocket(`${proto}://${location.host}/ws`)`。

### 1.2 Vite 开发代理（client 开发时）

根 `vite.config.ts` 已由前端同事配置 dev/preview 同源 `/ws` 代理（默认目标 `ws://127.0.0.1:8080`，可用 `BH_WS_TARGET` 覆盖）。参考配置：

```ts
server: {
  host: '0.0.0.0',
  port: 5173,
  proxy: {
    '/ws': { target: 'ws://127.0.0.1:8080', ws: true, changeOrigin: true },
    '/healthz': { target: 'http://127.0.0.1:8080', changeOrigin: true },
  },
},
```

开发时同时运行 `cd server && npm run dev`（或 `npm start`）和根目录 `npm run dev`，浏览器只访问 `http://localhost:5173`，`/ws` 自动代理到 8080。客户端代码始终连接同源相对路径 `/ws`，不写死端口。

### 1.3 导入共享协议与最小客户端骨架

```ts
import {
  createViewFromFull,
  applyDelta,
  parseServerMessage,
  stepMovement,
  normalizeMoveInput,
  NET_RULES,
  type ClientMessage,
  type FullSnapshot,
  type MatchView,
  type DeltaMessage,
  type NetEvent,
  type ServerMessage,
} from '../../shared/protocol';
// 按实际目录调整相对路径；若放在 src/net/ 下可用 '../shared/protocol'（由 Vite/tsconfig 解析）。
```

```ts
// 连接与还原示例（省略 UI）
const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
const send = (m: ClientMessage) => ws.send(JSON.stringify(m));

let view: MatchView | null = null;
let localPlayerId: string | null = null;
let nextSeq = 1;

ws.onmessage = (ev) => {
  const msg = parseServerMessage(ev.data);
  if (!msg) return;
  switch (msg.type) {
    case 'welcome':
      // 仅建房/入房时收到；roomId 即六位邀请码
      sessionStorage.setItem('bh_mp', JSON.stringify({
        roomId: msg.roomId, playerId: msg.playerId, reconnectToken: msg.reconnectToken,
      }));
      break;
    case 'roomState':
      // 大厅/倒计时状态；members / hostId / aiFill / countdownMs
      break;
    case 'full':
      // 全量快照（含完整地图、初态/当前态、you.playerId）；重连或 requestFull 时整体替换旧视图
      view = createViewFromFull(msg);
      localPlayerId = msg.you.playerId;           // 本地 ID，各视角不同
      nextSeq = msg.you.lastProcessedSeq + 1;
      // 保存 matchId 以便刷新重连
      break;
    case 'delta': {
      if (!view) break;
      const res = applyDelta(view, msg);
      if (res.ok) {
        view = res.view;
        for (const e of res.events) handleEvent(e); // 每个事件 id 只处理一次
        // 用 view.acks[localPlayerId] 丢弃已确认的本地预测输入
      } else if (res.reason === 'BASE_MISMATCH') {
        send({ type: 'requestFull', roomId: view.roomId, matchId: view.matchId });
      }
      // MATCH_MISMATCH / STALE_DELTA：旧局/重复差量，直接丢弃
      break;
    }
    case 'result':
      // 与 delta.result / full.result 相同的冻结结算；重复 getResult 返回同一份
      break;
    case 'error':
      // error.code / error.message；大厅错误可展示给玩家
      break;
  }
};
```

刷新页面/断线重连（**只能凭服务端下发的临时凭据，绝不能按昵称/playerId 恢复**）：

```ts
// 连接 open 后
const saved = JSON.parse(sessionStorage.getItem('bh_mp') ?? 'null');
if (saved) {
  send({
    type: 'reconnect',
    roomId: saved.roomId,
    matchId: saved.matchId,        // 进入对局时保存的当前 matchId
    playerId: saved.playerId,
    reconnectToken: saved.reconnectToken,
  });
} else {
  send({ type: 'createRoom', name: nickname }); // 或 joinRoom: { code, name }
}
```

对局中移动输入（20Hz；松手立即发零向量；持续移动时按 20Hz 重发当前方向）：

```ts
setInterval(() => {
  if (!view || view.phase !== 'playing' || !localPlayerId) return;
  const input = readInput(); // 归一化前：x/z 分量，长度 <= 1
  const n = normalizeMoveInput(input.x, input.z);
  send({
    type: 'input', roomId: view.roomId, matchId: view.matchId,
    seq: nextSeq++, moveX: n.x, moveZ: n.z,
  });
}, 50);

// 本地预演：用共享移动模型从确认状态重放未确认输入（仅受边界钳制，可自由穿过不可吞场景物；互吞/拾取仍以服务端为准）
// const h = view.holes[localPlayerId]; stepMovement(h, input, frame, view.layout.bounds)
// 远端角色约 100ms 缓冲插值；物体下沉/粒子/音效只用 events，由事件 id 去重。
```

---

## 2. 消息总览

所有消息都是 UTF-8 JSON 对象，`type` 为判别字段。**所有对局消息显式携带 `roomId`（六位邀请码）与 `matchId`**；输入另带 `seq`。服务端按连接绑定席位，不信任客户端坐标/分数/时钟。

### 2.1 客户端 → 服务端

| 消息 | 字段 | 说明 |
| --- | --- | --- |
| `createRoom` | `name`, `color?`, `requestId?`, `capabilities?` | 仅需昵称（清洗与唯一规则见 §3）；`color` 可选，可为主题 id（如 `pink`）或 `colorA` 十六进制；默认分配空闲色。可选 `capabilities: ['lobbyReconnect']` 声明支持开局前保席；旧客户端省略。返回 `welcome` + `roomState` 广播 |
| `joinRoom` | `code`, `name`, `color?`, `requestId?`, `capabilities?` | 仅昵称 + 房间码（大小写/首尾空白归一化）；房间内昵称不可与在席真人（含掉线保留席）重复：按展示名归一化查重，重名返回 `NAME_TAKEN` 且不占席，跨房可同名；颜色冲突自动分配空闲色；房间满/已开局/错误码有对应错误。可选 `capabilities: ['lobbyReconnect']` 声明支持开局前保席 |
| `ready` | `roomId`, `ready` | 仅大厅；切换自己的准备状态 |
| `setAiFill` | `roomId`, `enabled` | 仅大厅且仅房主；**值变化时重置所有准备状态**；开启时总席位补足 8 |
| `transferHost` | `roomId`, `targetPlayerId` | 仅大厅且仅当前房主；`targetPlayerId` 须为同房在线的其他真人玩家（不能是自己、AI、离线保留席、外房/不存在玩家），否则 `BAD_MESSAGE`；成功仅切换 `hostId` 并向所有在线成员广播 `roomState`（`members[].isHost` 同步更新），不重置准备状态、不修改 `aiFill`、不改变房间码/邀请链接、席位/昵称/颜色、连接或重连凭据，不发送 `welcome`。非房主 `NOT_HOST`、非大厅 `BAD_PHASE`、房间不匹配 `ROOM_MISMATCH`、未绑定/未入房 `NOT_IN_ROOM`；错误均带 `requestType: 'transferHost'` |
| `start` | `roomId` | 仅大厅且仅房主；至少 2 名在线真人、所有真人已准备；进入 3 秒倒计时并锁定席位 |
| `input` | `roomId`, `matchId`, `seq`, `moveX`, `moveZ` | 仅对局中有效；`seq` 为正整数递增；`moveX/moveZ` 有限数值，服务端归一化/截断；每连接每秒最多 20 条（突发桶 24） |
| `reconnect` | `roomId`, `matchId?`, `playerId`, `reconnectToken` | 对局中 `matchId` 必填，在帧初处理（见 §6）；结算后立即处理并下发终态全量；大厅/倒计时可省略 `matchId`，凭据恢复原席位并回 `welcome` + `roomState`（未声明能力或席位已释放返回 `NOT_RECONNECTABLE`；空房已回收返回 `ROOM_NOT_FOUND`） |
| `requestFull` | `roomId`, `matchId` | 缺基线/主动重同步；立即返回当前 tick 全量（不重放历史事件） |
| `getResult` | `roomId`, `matchId` | 结算后重复请求返回同一份冻结结果（最近 4 局保留） |
| `rematch` | `roomId`, `matchId` | 结算后回原房大厅（保留房间码与真人，清准备/AI 补位席位，保留 `aiFill` 选项）；大厅内重复发送幂等返回 `roomState` |
| `leave` | `roomId`, `matchId?`, `playerId?`, `reconnectToken?` | 大厅/倒计时立即释放席位；对局中在下一帧交给 AI；结算后立即离开；旧局 `matchId` 的 leave 被忽略。未绑定连接（放弃重连/后台释放）可携带 `playerId + reconnectToken` 验证后立即离房 |
| `ping` | `t?` | 返回 `pong {t}`（应用层；另有 WS 原生 ping/pong 心跳） |

### 2.2 服务端 → 客户端

| 消息 | 关键字段 | 说明 |
| --- | --- | --- |
| `welcome` | `roomId, playerId, reconnectToken, hostId, requestId?`, `capabilities?` | 建房/入房/大厅重连成功；`reconnectToken` 仅发给本人，勿广播/打日志；`capabilities` 仅回显客户端声明且服务端支持的能力（如 `['lobbyReconnect']`），旧客户端忽略 |
| `roomState` | `phase, hostId, aiFill, members[], humanCount, aiCount, totalSeats, matchId, countdownMs?` | 大厅/倒计时成员（含保留的离线真人席位，`RoomMember.online` 标明在线状态、`RoomMember.isHost` 标明当前房主；AI 以 `aiCount/totalSeats` 表示）；`transferHost` 成功时向在线成员广播更新后的 `hostId`/`isHost`；开局瞬间广播一次含 AI 席位的 `playing` 状态；之后对局中不再广播，避免泄露离线信息 |
| `full` | 见 §5.1 | 目标连接专用全量快照；初始（tick=-1）、重连帧末、`requestFull`、结算后重连 |
| `delta` | 见 §5.2 | 每帧一次（20Hz）；最后一帧带 `result` |
| `result` | `roomId, matchId, result` | 终局广播与 `getResult` 回复；同一份冻结对象，重复请求字节一致 |
| `error` | `code, message, roomId?, matchId?, requestType?, requestId?` | 仅错误提示；客户端按 `code` 处理 |
| `left` | `roomId` | `leave` 生效确认；连接可继续用于创建/加入新房间 |
| `pong` | `t?` | 对应 `ping` |

### 2.3 错误码

`BAD_JSON`（忽略）/`BAD_MESSAGE`、`INVALID_NAME`、`NAME_TAKEN`、`ROOM_NOT_FOUND`、`ROOM_FULL`、`ROOM_STARTED`、`ROOM_LIMIT`、`ALREADY_IN_ROOM`、`NOT_IN_ROOM`、`ROOM_MISMATCH`、`BAD_PHASE`、`NOT_HOST`、`NEED_PLAYERS`、`NOT_ALL_READY`、`INVALID_TOKEN`、`STALE_MATCH`、`NOT_RECONNECTABLE`、`NOT_IN_MATCH`、`MATCH_NOT_ENDED`、`MATCH_IN_PROGRESS`、`BUSY`。

---

## 3. 身份、昵称、颜色与邀请

- **无账号体系**：建房只需昵称，加入只需昵称 + 六位房间码。昵称清洗控制/不可见字符、折叠空白并去首尾，按 Unicode 码点保留中文与可见 emoji 组合（单个 😀 算 1 个码点）；服务端最多 16 个码点，前端输入上限 12 个码点并整字截断；清洗后为空或仅剩不可见字符拒绝（`INVALID_NAME`）。
- **房间内昵称唯一、跨房可同名**：`joinRoom` 与房间内在席真人（含掉线保留席）比较实际展示名，查重键经 NFKC 归一化并忽略大小写、全半角、空白及 Unicode 默认可忽略字符；重名返回 `NAME_TAKEN`（不占席、不挤掉原玩家），主动离开或保留席到期释放后（无需等待下一次定时清扫）可再次使用，不同房间可同名。身份由服务端生成的 `playerId` 与 `reconnectToken` 唯一确定；`full.you.playerId` 是每个视角的本地 ID（2–8 人各自不同），客户端必须用它定位自己的洞。AI 补位名自动避让房内真人及彼此，不影响 AI 难度属性。
- **颜色**：`PLAYER_COLORS` 提供 8 套主题（`id/colorA/colorB/colorC`）。未指定或冲突时分配第一个空闲色；成员离开/新一轮空闲色自动释放。
- **邀请只包含房间码**：邀请链接形如 `?room=ABCDEF`（客户端生成）；房间码为 6 位大写字母数字（去除易混淆字符的 32 字母表拼接）。邀请链接不携带任何凭据。
- **重连凭据**：建房/入房时服务端通过 `welcome.reconnectToken` 下发 32 位十六进制随机串（128 bit）；`full.you.reconnectToken` 仅下发给本人。开局前（大厅/倒计时）凭据同样有效（声明 `lobbyReconnect` 能力的客户端），`matchId` 为空；服务端校验 `(roomId, playerId, reconnectToken)` 三元组，绝不按昵称或 `playerId` 单独恢复。声明能力且席位尚在时错误凭据/他人凭据返回 `INVALID_TOKEN`，不会挤掉在线玩家；未声明能力或席位已释放返回 `NOT_RECONNECTABLE`，空房已回收返回 `ROOM_NOT_FOUND`。旧连接被同凭据新连接替换时收到 `4001 replaced`，不新增席位。
- **房主**：开局前由建房者担任；仅大厅阶段的当前房主可通过 `transferHost` 主动转让给同房在线的其他真人（倒计时、对局中与结算阶段拒绝，见 §2.1）。转让成功只把 `roomId` 内 `hostId` 切换为 `targetPlayerId` 并广播 `roomState`（`members[].isHost` 同步更新）：**保留所有成员准备状态**、`aiFill` 设置、房间码与邀请链接、席位/昵称/颜色、连接和 `(roomId, playerId, reconnectToken)` 重连身份；原房主立即失去开始对局、修改补位与再次转让等权限并成为普通成员（凭据不变，在线替换后仍不夺回房主），新房主获得全部房主权限并可再次转让或转回。离线保留席、AI、自己、外房玩家或其他无效目标均不可作为受让人且不改变状态。房主意外掉线时在保留窗口内继续保留房主席位与权限（3 分钟，按当前新房主身份计算；原房主按普通成员窗口），超时清理或主动退出时才转给剩余在线真人中最早加入者；全员离线且大厅无保留席位时回收。对局中掉线/离开后立即转给剩余在线真人中最早加入者；全员离线时 `hostId=null`，对局中首位有效重连者接任，原房主随后回来仍是普通成员。结算后回大厅（`rematch`）时对离线成员清出席位并清准备，当前房主仍在线则保留房主身份（含转让后的新房主），否则交给最早加入的在线真人。

---

## 4. 权威帧顺序与规则边界（与单机数值的差异）

### 4.1 时基

- 20Hz，固定 `TICK_MS = 50ms`；有效帧 `0..2399` 共 2400 帧（120 秒），**不存在有效帧 2400**。
- 倒计时 `3000ms`（独立于 120 秒赛程）。倒计时结束时刻为 `matchStartAt`；帧 `k` 在 `matchStartAt + (k+1)*50ms` 到期执行（帧 0 在倒计时结束后第 50ms 处理并广播），帧 2399 在 `matchStartAt + 120000ms` 处理并立即冻结结算。
- 服务端使用单调时钟并**有界追帧**：每次定时器唤醒最多连续执行 8 帧，剩余到期帧用随后的 0ms 回调继续追上；不跳过帧、不丢帧。达到 2399 后停止，不再调度帧。
- 帧号 `tick` 表示“最后已处理完的帧”；全量初始 `tick = -1`。道具/保护/金箱等所有时间字段都是服务端帧号，不使用客户端时钟。

### 4.2 单帧固定顺序（帧 f）

1. **帧初控制**：处理上一帧区间内检测到的掉线（第 f 帧记为 D，`applyDisconnect` 立即把速度/输入清零）；然后 `processDeadlines(f)` 处理 `f >= D+300` 的 AI 接管；再按到达顺序处理帧初队列里的重连/主动退出。重连请求即使与 D+300 同帧到达，也在接管之后处理，因此不会夺回控制权。
2. **帧初到期**：道具到期、连击到期、复活（`respawnAt <= f`，结算后不再复活）、行人/车辆再生、道具再生、权威小物滚动补给（周期检查，见第 5 步）；`f === 1700` 预告 3 个金箱落点；`f === 1800` 激活 3 个金箱。随后保存**本帧判定快照**：`r0 = 半径`、保护（`f < shieldUntil`）、boost/double/magnet 是否有效（`f < until`）。
3. **移动与动态实体**：
   - **3a 行驶车辆**：`kind === 'car'` 且带 `routeId` 的 10 辆行驶车沿路线以 `speed * 0.05` 前进（在路端沿半圆弧掉头，驶入对向车道）；路边 15 辆静止车与餐车无 `routeId`，保持位置/朝向不变，作为行人的障碍（不阻挡黑洞）。
   - **3b 玩家**：截取本帧输入（见 §4.3）后，真人按共享 `MOVE_MODEL` 的加速度模型移动：目标满速为 `(11.2 - 0.38 * clamp(r0, 1.05, 5.45)) * (boost ? 1.62 : 1)`（小洞更快、大洞稍慢；加速度 62 / 减速度 50，客户端本地预演共用），AI 按决策移动；使用 `r0` 与帧初 boost；位置只按有效边界（以 `full.layout.bounds` 为准）钳制，黑洞可自由穿过任意不可吞场景物（含建筑、地标、树、道具、静止车、过大的行驶车），不被推出/阻挡，原吞食体型门槛仍生效（见第 5 步）。**玩家之间不做分离推挤**，体型接近可交错通过。
   - **3c 行人**（数量按布局 `PED_ROUTE_PLAN` / 实际路线人数，当前密度仍在调参，不固定为旧版人数；`kind === 'ped'` 带 `routeId`）：在洞口移动之后、吃/互吞判定之前更新（与单机顺序一致）。每帧按状态机运行：`walk` 沿路线投影跟随 → 有存活洞进入其“触发半径” `((2.75 + min(洞半径, 4.2) * 1.1) * vision)` 时进入 `react`（停顿 `reaction` 秒并转向威胁）→ 主要威胁仍在则 `flee`（对触发半径 ×1.34 内所有洞做加权排斥 + 上次逃离方向滞回，绕障选向，最高 `fleeSpeed`）→ 威胁解除后 `calm`（投影回路线；若路线前方被静止的洞守住则原地等待，避免循环）→ 距路线 < 0.34 时恢复 `walk`。`walkSpeed/fleeSpeed/reaction/vision/avoidSide` 按实体 ID 数字后缀确定性推导，与单机一致。行人独立绕障：被建筑/地标/树/道具/静止车（AABB/圆）推出并抵消入墙速度，**不瞬移、不穿障碍**；只有隐式自由逃离，不离开边界。
4. **玩家互吞**：仅用移动后的位置、`r0` 与帧初保护状态。**按 `r0` 降序逐组处理**（同半径为一组，组内先计算胜者再统一结算）；被吞者立即退出本帧后续判定，**已死亡者不得再争抢**。对每个可吞目标，在仍存活的合格吞者中：**先比帧初半径（大者优先）→ 再比中心距离（近者优先）→ 完全等距按固定席位号**；因此较大但稍远的洞仍优先于较小且更近的洞。吞者固定 `+260` 分（一栋普通住宅基础分，独立于连击/双倍/金箱），`opponentsEaten+1`，**不增加体型、不改变连击**；被吞者**保留全部积分**，清空连击与全部临时效果（发 `powerupEnd`），`respawnAt = T+60`，下一次移动/争抢从 T+60 帧开始。
5. **城市物品 / 金箱争抢**：仅本帧未被吞且存活的席位参与，使用 `r0`、帧初 double/magnet 状态与移动后位置（**城市物品/金箱/普通道具只按距离与席位，不比较洞半径**）：
   - 普通城市实体：可吞条件 `def.size <= r0 * 1.0`；到达条件 `d <= r0 + def.size * 0.28`（中心到洞心距离）；获胜者在合格幸存者中取 `d` 最小，完全等距按席位号（较大但更远的洞不会优先）。
   - 磁力（`f < magnetUntil`）：只对普通小件（`ped/prop/tree/car`）额外允许 `d <= 8.4 + r0 * 2.2` 的收集范围；仍受 `def.size <= r0` 限制；对建筑、玩家、道具、金箱无效。
   - 城市计分：`combo = (连击仍有效 ? combo+1 : 1)`，`comboUntil = f + 60`（inclusive，T 帧吃的连击到 T+60 仍可续）；倍率统一调用单机 `scoreMultiplier(combo, doubleActive, false)`：`comboMultiplier(combo) = min(3, 1+floor(combo/2))`（`COMBO_CAP=3`），再乘双倍 2，并受 `MAX_MULTIPLIER=4` 封顶（**最多 4 倍，不会出现 6 倍**）；`points = def.score * multiplier`；`eaten+1`，建筑类（`house/building/tall/landmark`）另计 `buildingsEaten+1`。
   - 成长（`server/src/balance.ts::balancedGrowthArea`，对所有席位/角色完全一致，详见 §4.2.1）：以单机 `growthArea(size)`（`size <= 1.9` 为 `0.23*size^1.68`；更大尺寸按 `GROWTH_DIMINISH_POWER = 0.68` 软化，有效幂 `1.68 - 0.68 = 1.0`，随尺寸严格递增，不再递减）为基础，叠加小件低半径追赶、大件/吃楼系数与高半径平滑衰减；`r = min(MAX_RADIUS(5.45), sqrt(r² + balancedGrowthArea(size, kind, r)))`；升级发 `levelUp`。金箱不成长（固定 520 分），道具不成长。
   - 金箱（`kind === 'gold'`，`f >= 1800` 且已激活）：任意体型可吞，不设最小体型与大小门槛；到达条件 `d <= r0`；同样最近者胜、等距席位号；固定 `+520` 分（两栋普通住宅基础分），`goldCrates+1`，**不受 double/连击影响、不改变连击、不增加体型**。
   - 每个对象当前这次出现只结算一次，立即 `active=false`；静态实体默认不再出现（`respawnAt=0`）；普通原始建筑被吞后由重建系统按 §4.2.2 重新激活其 `rebuild_<sourceId>` 定义（地标/金箱/空投不重建）。普通低分小 prop（仅 `kind === 'prop'` 的低分普通小物；水景/摊位/餐车/沙堡/地标/道具/行人/车辆/金箱/末段货物不参与）被吞后写入计划回归帧，由服务端权威补给按分区枯竭程度与相对目标小批量滚动补回原 ID/原位；补给避开出生/复活/拾取/金箱驻点及存活洞的可吞范围与磁铁范围，使用独立确定性随机流、不消耗主 RNG，同一小物被吞后冷却固定 120 帧（6 秒），到期后按分区预算滚动回归；随席位数变化的是目标活跃量、每波上限与整局总预算（具体系数仍在试调，以 `server/src/supply.ts` 为准），不新增实体或协议字段。行人/车辆 `respawnAt = f + (80..140)` / `f + (240..360)`（4–7 / 12–18 秒，种子随机）；再生时回到路线起点位姿（行人重置为 `walk` 并清空威胁记忆/速度方向）；**同一 ID 再次出现后可重新争抢**。
6. **道具争抢**：存活席位中 `d <= r0 + 1.05` 者最近获胜（等距席位号）；`active=false`，`respawnAt = f + 220`（11 秒）；帧 T 拾取的道具**从 T+1 帧生效**，持续 N 帧时最后有效帧为 `T+N`，即 `until = T+1+N`（exclusive 截止帧），帧 `T+N+1` 开始时到期并发 `powerupEnd`。同类刷新截止帧（覆盖，不叠加）；异类并存。`MAGNET_DURATION=9s(180帧)`、`BOOST_DURATION=5.5s(110帧)`、`DOUBLE_DURATION=11s(220帧)`。本帧拾取的双倍不影响本帧已结算的城市场景（double 在步骤 5 前已捕获）。
7. **收尾**：更新 `tick=f`；若 `f === 2399` 冻结结算并附 `roundEnd` 事件。此后不再有任何有效帧与得分。

### 4.2.1 好友房多人平衡调优（`server/src/balance.ts`）

为让更多参与者逐步吃到楼、同时保留末段可追目标，联机权威引擎在**不改协议、互吞/复活/倍率/金箱/计分仲裁、不暗塞分/不强制 PvP** 的前提下，对全部席位统一调整成长曲线与 AI 参数：

1. **成长曲线**（`balancedGrowthArea(defSize, defKind, currentRadius)`；所有真人/AI 席位同公式）：
   - **低半径吃小件加成**：仅原始小件 `kind ∈ {ped, prop, tree, car}` 且 `defSize <= 1.9`、`r < smallGrowthBoostEndRadius(2.85)` 时，成长乘 `1 + (smallGrowthBoostMax(2.05) - 1) * clamp((2.85 - r)/(2.85 - 0.92), 0, 1)`；在初始半径 0.92 处取峰值 2.05 倍，随半径线性回落到 1，达到 2.85 及以上取消追赶加成（高半径衰减另计）。尺寸 > 1.9 的大件（如池塘 `pond` 2.15）不享受小件追赶。
   - **吃楼/大件系数**：`kind ∈ {house, building, tall, landmark}` 或 `defSize > 1.9` 的目标统一乘 `buildingGrowthFactor = 0.55`（相对单机保留 45% 抑制，含重建中档楼 `building`、重建高塔 `tall` 与 >1.9 大件，不随半径变化），修复大件误吃小件加成导致的倒挂。
   - **高半径平滑衰减**：当前半径 `r > 4.35` 时，普通小件、普通建筑/地标及 >1.9 大件的成长再乘 `1 - (1 - 0.10) * smoothstep((r - 4.35)/(5.45 - 4.35))`（`smoothstep(t)=t²(3-2t)`），到 `MAX_RADIUS(5.45)` 降至 0.10 倍；**真正高塔**（`kind === 'tall'` 且 `defSize >= 4.35`，含重建高塔）只乘 0.55，不吃高半径衰减。尺寸 < 4.35 的普通 `tall` 楼仍按普通建筑曲线衰减。
   - **单机基础曲线**：`src/game/sim/constants.ts` 的 `growthArea` 在 `size <= 1.9` 保持原开局小件曲线，`size > 1.9` 改为严格递增（高塔/大楼不再收益递减）；当前高半径衰减仅在联机生效，详见 [建筑与高塔成长曲线调整](building-growth.md)。
   - **半径封顶**：最终仍 `min(MAX_RADIUS = 5.45, sqrt(r² + …))`；金箱/道具不成长。
   - 重建建筑同样走上述成长公式（中档楼 `building`、高塔 `tall`）。
2. **AI 决策/移动**（`MP_BALANCE`，对所有 AI 席位包括补位与真人接管统一生效）：
   - 移动速度：`ai.speed + 1.81`（`aiSpeedBonus=1.81`、`aiRadiusSpeed=0`：固定中等体型加成，不随半径增大加速；受威胁逃跑时再乘 1.13；仍低于真人基础速度）。
   - 思考间隔：`4 + floor(rand*3)` 帧（4~6 帧；原 6~10 帧），更及时切换目标。
   - 追击其他洞的收益权重：×0.22（原 1.0），减少 AI 互相追逐/互吞而忽略发育；互吞规则本身不变。
   - 加速度：42（原 34）。
   - 调优前后 216 局旧参数对照与取舍见 §10.3（历史记录）。

### 4.2.2 多人建筑重建（街区更新）

- **静态定义**：每栋原始普通建筑（`kind ∈ {house, building, tall}`）在 `layout.entities` 末尾附带一个独立 ID 为 `rebuild_<sourceId>` 的替代定义（位于原址 `x/z/rotY`，沿用原地块 `w/d`，不放大），开局 `active=false`；原地图实体、生成指纹、地标、金箱、出生点与开局选择不变。地标（`landmark`）、金箱与空投/货物不重建；只有原楼被真正吞掉后才进入重建流程，未被吞不会生成。属性由 `mapSeed + sourceId` 确定性推导，重建使用独立随机流，不消耗主对局 RNG；同种子可复现，每局/重开重置为全部 inactive。
- **替代类型**：原 `tall` 楼对应高塔 `variant = renewal_tower`（`kind='tall'`，`size 4.35~5.1`、高 13~16、基础分 760~900）；其余普通楼对应中档楼 `variant = renewal_terrace`（`kind='building'`，`size 2.35~3.35`、高 6~9、基础分 340~480）。重建楼被吞后按普通建筑规则计分、成长、计入 `eaten/buildingsEaten`，并产生普通 `eat` 事件（带 `kind/variant`）；不新增实体 ID 或事件类型。
- **多人时间窗口与冷却**：窗口从赛程 20%（120 秒局为 24 秒）到结束前 1 秒，每 1 秒检查一批；冷却按地块中心到最近存活洞（含 AI）的距离分级：远处 ≥24 为 4–6 秒、中距 16 至不足 24 为 8–10 秒、近处 <16 不重建（持续推迟到无活洞靠近）。所有活洞仍须满足硬安全距离 `7 + r*1.4 + max(w,d)/2*0.5`；距地块矩形边缘须为活跃行人留 3、行驶车留 2.4、金箱/空投留 1.4、活跃拾取点留 0.9，且原址无活动静物重叠(0.1)；同批及已激活重建楼中心间距 ≥14。冷却按地块确定性计算，并在原楼或上一轮重建楼被吞的时刻重新开始。
- **动态上限与批次**：同时活跃重建楼上限 `4..18`（基础 `seats*2`，2/4/8 席为 4/8/16；按实际清空次数 `consumedTotal` 每 `max(4,seats)` 次 +1、最多 +3，故 2/4/8 席最高 7/11/18）；每批激活上限由 `max(2, ceil(seats*0.75))` 加消耗加成（最多 +2）得出，跨席位数范围为 2..8。高塔仅在至少一个存活洞能吃它（`size <= r * EAT_RATIO`，即 `r >= size`）时允许激活，同时活跃高塔最多占上限 35%（至少 1 座）、每批最多 2 座；场上无高塔且存在合法就绪高塔时优先占第一个名额。每批候选以种子 Fisher–Yates 随机顺序选取并优先远处地块。
- **有限多轮**：同一地块可重建轮数按席位数封顶：2 人 3 轮、3–4 人 4 轮、5–6 人 5 轮、7–8 人 6 轮。原楼被吞开始第 1 轮；重建楼被吞后同一 `rebuild_<sourceId>` ID 再次进入冷却，冷却后仍可在原址重新激活，直至耗尽；每轮被吞都重新计分/成长，耗尽后该地块永久为空地。`getRebuildStats()` 仅诊断用，不进入协议。
- **快照与差量**：激活和吞食重建楼都通过既有 `entities` 差量表达（`active:true, respawnAt:0` / `active:false, respawnAt:0`），无新增消息/事件/协议字段；`full` 携带全部静态重建定义及当前激活状态，重连/`requestFull` 可直接恢复，无需重放历史。

### 4.3 输入截取与归零

- 帧初截取自上一帧以来到达的输入队列；对每个当前绑定连接过滤 `roomId/matchId` 匹配且 `seq > 已采用序号` 的输入，取**序号最高**的一条作为本帧输入（重复/过期/旧局输入忽略）；随后清空连接队列。队列长度上限 32，输入令牌桶 24 容量 / 20 条每秒。
- 输入在帧 `T` 最后被采用后，覆盖帧 `T..T+4`（共 5 帧，250ms）；若无更新，**帧 `T+5` 移动前方向归零**并开始按减速度减速。零向量输入也是有效输入，会立即在采用帧生效（移动方向归零）。断线立即把速度和输入清零。
- 客户端应在移动/松手时按 20Hz 发送；收到 `delta.acks` 中自己的已处理序号后可丢弃对应未确认预测输入。

### 4.4 互吞与复活边界

- 可吞条件：`r0[eater] >= 1.25 * r0[victim]` 且 `d(victim, eater) <= r0[eater]`（**目标中心进入洞口，恰好等于边界也算**；仅边缘重叠而中心在外不吞）；双方都不能处于保护期（`f < shieldUntil` 任一方则双向都不能互吞）。
- 保护：帧 `T` 被吞 → 帧 `T+60` 开始时复活，半径 `min(MAX_RADIUS, max(NET_START_RADIUS, 被吞前半径 * 0.85))`，其中 `NET_START_RADIUS = 0.92`（`shared/protocol.ts`，已核实单机 `START_RADIUS = 0.92` 一致，无需修改）；`shieldUntil = T+100`，帧 `T+60..T+99` 受保护（不能互吞但能吃城市物品/道具/抢箱），帧 `T+100` 起恢复互吞。开局无初始保护（`shieldUntil=0`）。
- 复活点（`layout.respawnPoints`，确定性、不使用随机数）：威胁 = 当前存活且 `r >= 新半径 * 1.25` 的其它洞。先保留距最近威胁最远的安全档（容差 2 格：候选的最近威胁距离不低于最安全候选减 2；无威胁时全体同档）；档内依次优先：`3 倍新半径` 内全部可吞非金箱城市物品基础分总和 → 可吞小物数量 → 可吞小物分值 → 最近威胁距离（更远优先）→ 候选 `id` 字典序。
- 结算后不再复活：帧 2399 被吞的洞保持 `alive=false`，不处理 T+60。

### 4.5 与单机数值/行为的明确差异

| 项 | 单机 `src/game/sim` | 好友对战（权威服务端） |
| --- | --- | --- |
| 步长/时基 | 60Hz `dt=1/60`，以秒计 | 20Hz `dt=0.05`，全部以帧号计；0..2399 |
| 城市基础分/连击/成长/倍率 | 单机表 | **复用** `def.score`、`comboMultiplier`、`growthArea`、`levelForRadius`、`MAX_RADIUS`；倍率调用 `scoreMultiplier(combo, doubleActive, false)` 并封顶 `MAX_MULTIPLIER=4`；**成长在单机 `growthArea` 上叠加联机 `balancedGrowthArea`：仅 ≤1.9 小件低半径最高 ×2.05 线性回落、建筑/地标及 >1.9 大件 ×0.55、r>4.35 普通对象平滑衰减至 ×0.10、真正高塔（tall 且 size≥4.35）仅 ×0.55 不衰减，半径仍封顶 5.45** |
| 玩家移速 | 与联机一致（`MOVE_MODEL` 与单机常量对齐）：目标满速 `(11.2 - 0.38 * clamp(r,1.05,5.45)) * (boost ? 1.62 : 1)`，加速 62 / 减速 50 | 同左（小洞更快、大洞稍慢；加速道具倍率 1.62），服务端与客户端预演共用 |
| 互吞门槛 | `1.16` 倍，`d <= r + 0.3r` | `1.25` 倍，`d <= r`（中心进入洞口） |
| 吞对手奖励 | 按分数百分比 + 成长，被吞扣 20% | 固定 `+260`，不成长、不受连击/双倍影响；被吞者**保留积分** |
| 被吞复活 | 2.4s/5s，半径系数 0.68/0.74 | 统一 60 帧（3s），系数 0.85，最低初始半径 `NET_START_RADIUS`（= 0.92） |
| 保护 | 玩家 4s / AI 4.5s，单向 | 复活后 40 帧（T+60..T+99），双向不能互吞 |
| 金箱/金 Rush | 45–61s 全图 2x + 8 个金箱 | 仅最后 30 秒：1700 帧预告 3 个，1800 帧落地 3 个共享金箱；固定 520 分，无全图 2x、无成长、无倍率、任意体型 |
| 磁力 | 把实体吸向玩家 | 只扩大普通小件收集范围至 `8.4 + r*2.2`；不影响建筑/玩家/道具/金箱 |
| 道具时长/生效 | 秒，立即 | 帧：magnet 180 / boost 110 / double 220；帧 T 拾取从 T+1 生效，最后有效帧 T+N |
| 互吞裁决 | 按配对距离 | 按帧初半径降序逐组处理；同目标先比半径大、再比中心距离近、最后按开局抽定的固定席位号；城市/金箱/普通道具仍只按距离与席位 |
| 玩家间碰撞 | 有分离推挤 | 无分离推挤，可交错通过 |
| 普通建筑重建 | 普通房屋/楼房/高塔被吞后原址重建一次（窗口 35%–85%、每 2 秒检查、冷却 12 秒、每批最多 2/同时最多 3、间距 ≥14；真正高塔需可吞；重建楼被吞后不再重建；地标/金箱/空投不重建） | 按 §4.2.2：窗口 20%–结束前 1 秒、每 1 秒检查、远处 4–6 秒/中距 8–10 秒/近处推迟、动态上限 4–18 与每批 2–8、单地块 3–6 轮、同 ID 复用、独立种子与 full/delta 恢复 |
| 小物回补/补给 | 仅被吞普通低分小 prop 延迟后按街区/局部枯竭分批分散回补原 ID/原位，避让存活洞与玩家、分区间隔与整局上限、独立随机流；大件/水景/特殊物不重刷 | 权威补给只滚动回收原布局中的低分普通小 prop（排除特殊/非 prop），冷却固定 6 秒，按分区枯竭与相对目标小批量补回原位；避让驻点/活洞可吞与磁铁范围，独立确定性随机流，活跃目标/每波上限/总预算按席位数与池规模缩放并仍随版本试调（`server/src/supply.ts`） |
| 复活选点 | 安全/威胁随机加权，同等安全时附近可吞资源加成 | 确定性安全档（最近威胁距离容差 2 格）内 3r 全部可吞非金箱总分 → 可吞小物数量 → 可吞小物分值 → 威胁距离 → 候选 id |
| AI 随机/移动 | 单机 AI 启发式；基础速度 + 固定中等体型加成（约 +0.91），不随半径增大；受威胁逃跑 ×1.13 | 由对局种子驱动的确定性随机（同种子同输入结果一致）；联机 AI 速度 `ai.speed+1.81`（固定加成、不随半径变化），受威胁逃跑 ×1.13，思考 4~6 帧、追击权重 ×0.22、加速度 42（`server/src/balance.ts`） |
| 行人/车辆 | 按布局 `PED_ROUTE_PLAN` / 实际路线人数的行人行为状态机 + 10 行驶车 + 15 路边静止车/餐车 | **同语义**：黑洞可自由穿过任意不可吞场景物（原体型门槛仍生效）；行人 walk/react/flee/calm、独立绕障不瞬移；行驶车沿闭环路线在路端掉头、静止车不动可被大洞吞；权威状态随 full 下发，偶数帧差量更新 |

---

## 5. 快照兼容与差量约定

### 5.1 `full` 全量（开局、重连帧末、`requestFull`、结算后重连）

```ts
interface FullSnapshot {
  type: 'full'; protocolVersion: 1;
  roomId: string; matchId: string;
  tick: number;                 // 初始 -1；重连时为当前帧；结算后 2399
  phase: 'playing' | 'ended';
  you: { playerId; reconnectToken; hostId; spectator; lastProcessedSeq };
  seats: MatchSeatInfo[];       // 固定席位顺序（0..N-1），重连不改
  layout: RoundLayout;          // 完整地图定义（见下）
  holes: NetHoleState[];        // 全部席位完整当前态
  entities: NetEntityState[];   // 全部实体当前态（含非活跃的静态被吃物、未激活金箱与未激活重建定义）
  pickups: NetPickupState[];    // 全部道具
  goldPreview: GoldCratePosition[] | null;
  goldActive: boolean;
  acks: Record<playerId, number>; // 各玩家已处理输入序号
  lastEventId: number;          // 已分配最大事件 id；full 不重放历史事件
  result: MatchResult | null;
}
```

- **完整地图**：`layout = { version, seed, mapVersion, mapSeed, blockThemes, bounds, entities: EntityDef[], pickups: PickupDef[], routes: RouteDef[], respawnPoints, initialSpawns, goldSpawns }`。`EntityDef/PickupDef/RouteDef` 复用单机 `src/game/sim/types.ts` 的形状与字段语义（渲染层无需重建数据）。完整地图的 `entities` 在原始生成实体末尾附带每栋原始普通楼一个 `rebuild_<sourceId>` 静态定义（`variant = renewal_terrace/renewal_tower`，位于原址并沿用原地块 `w/d`，初始 `active=false`，见 §4.2.2），不改变原地图指纹、地标、金箱与出生点。
  - 每房布局直接调用单机按种子地图生成 API `src/game/sim/mapgen.ts::generateMap(seed)`，并把结果深拷贝为独立 `RoundLayout`（无第二套地图生成器，也不修改 `src` 或生成器缓存）。当前为地图生成 v3（`mapVersion = 3`）：可玩区域为 154×132 矩形（`x∈[-78,76]`、`z∈[-66,66]`，城墙在边界外约 1.12 单位连续围合、墙外为水），包含城市街区、主题区、可进入的外圈公园与东侧步道/海滩；四周有效边界以 `full.layout.bounds` 为准；`version = "bh-mapgen-<mapVersion>"`、`mapSeed = seed`、`blockThemes` 为 A1..D4 的主题映射。
  - **固定骨架与随机范围**：海岸线、道路网、A1..D4 共 16 街区、固定行人/车道路线网、外圈公园地基/步道、外圈 26 棵可吞树、固定公园池塘 `park_pond`、街灯、海岸棕榈、中央开局锥桶与地标 ID（摩天轮/灯塔锚点固定，蛋糕钟楼随甜点街区中心）不随种子变化；按种子变化的是街区模板/主题、楼群规格/配色/店名、街区随机树木、楼间长椅与花盆、街边小物与停放车、8 个道具的类型与点位、金箱点位，以及新增区域物件布局/配色（含南侧水景花园按种子放置的池塘/喷泉）等。
  - **可吞水景与 9 类新物件**：`pond`、`fountain`、`market_stall`、`fruit_crate`、`picnic_basket`、`beach_ball`、`skateboard`、`mailbox`、`ice_cart` 均为 `kind:'prop'` 实体，可被足够大的洞吞食（沿用统一体型门槛；池塘/喷泉也遵循同一门槛而非静态装饰，含固定 `park_pond` 与南侧水景花园按种子放置的水景）；新增区域与物件使用独立 `zoneRng`，保留既有核心城市的种子随机序列。
  - 适配时过滤单机 8 个 `gold_01..08` 与末段 `cargo_01..03` / `drop_*`（`kind` 为 `gold/cargo/drop`）；保留联机自己的 3 个金箱 `gold_01..03`（`score=520`、`size=1.75`、`solidR=0`），落点从生成器给出的 8 个金箱候选位中按种子选 3 个彼此最远的（复用其无碰撞开阔位置）。
  - 8 个开局出生点（`initialSpawns`）由本房地图数据确定性选取，公平性口径（`server/src/layout.ts::collectSpawnCandidates` 纯函数）：
    - **真实初始位置与共享吞食阈值**：食物统计只计第 0 帧移动前可立即吞食的城市小件，`size <= NET_START_RADIUS * EAT_RATIO`（≈0.92，不再用 1.08）；路线实体（行人/行驶车）按 `routeId + startDist` 的实际路线起点计算初始位置，不再使用定义里的 `(0,0)` 占位；道具（pickups）、金箱、末段货物不计入食物；静止车/树/建筑等超过初始半径的不计入。
    - **每席硬性门槛**：8 格内可吞食物 ≥2（目标尽量 ≥3）、14 格内 ≥6；且不能全靠动态行人：8 格内静态食物 ≥2、14 格内静态食物 ≥4。
    - **候选池**：无碰撞（建筑/地标/树/道具/静止车/拾取/金箱/边界余量）、满足硬性门槛的候选点至少 8 个；由生成器原始洞位/安全重生池（`respawnPoints`）提供，必要时补 4 单位网格扫描候选。
    - **平衡选择**：候选硬门槛不变（8 格≥2 可吞且静态≥2、14 格≥6 可吞且静态≥4）；在满足门槛的候选池中以 `items8`/`base8` 中位数为目标，多排序贪心构图并优先最小化对中位数总偏离、再最小化房内方差，其次最低资源；8 点两两间距 ≥8，不满足时明确失败回大厅重试（不再静默放宽到 7）。
    - **双人前两席**：在入选 8 点中优先选公平合格（8 格可吞数量差 ≤1 且 8 格基础分差 ≤30）且距离 ≥28 的配对；无则选公平合格且距离 ≥24；仍无则回到距离保底路径（先满足 `min(28, 最大可选距离)` 距离底线再按资源接近度）。首对内部先后与其余 6 席由种子洗牌；保证两人房两席资源接近且分散、无碰撞。
    - `respawnPoints` 仍来自生成器安全重生池（与出生点选择独立）。
  - 相同种子生成完全相同布局；不同种子按上述随机范围变化；每房对象独立，修改一房布局不影响其他房或 `src`。
- **初态与时序**：倒计时结束后、帧 0 处理前发送 `full`（`tick=-1`），随后每帧一个 `delta`（`baseTick=-1, tick=0` 起）。`full` 本身包含 `NET_RULES` 所需的全部时序常量（客户端直接 import `NET_RULES`/`PICKUP_DURATION_FRAMES` 等）。客户端也可用 `full.you.lastProcessedSeq` 继续输入序号（新连接从 1 起也可，服务端重置该席位 ack 基线）。
- **不重放旧事件**：重连或 `requestFull` 只给当前状态；`lastEventId` 之后的新事件才编号递增。客户端应清空未确认预测输入，丢弃旧本地快照。

### 5.2 `delta` 差量（每帧）

```ts
interface DeltaMessage {
  type: 'delta'; protocolVersion: 1;
  roomId; matchId; baseTick; tick; // baseTick 必须等于客户端当前 tick；连续帧 baseTick=tick-1
  phase: 'playing' | 'ended';
  holes: Array<Partial<NetHoleState> & { id: string }>; // 全席位动态字段（合并进已有完整洞状态）
  entities: EntityDelta[]; // 变化的实体（被吃/再生/补给回归/金箱激活）；偶数帧附带全部活跃行人/车辆（10Hz）
  pickups: PickupDelta[];  // 仅变化的道具（拾取/再生）
  events: NetEvent[];      // 本帧事件，唯一递增 id + tick
  acks: Record<playerId, number>;
  goldPreview?: GoldCratePosition[]; // 仅 1700 帧
  goldActive?: boolean;              // 仅 1800 帧
  lastEventId: number;
  result?: MatchResult;              // 仅 2399 帧
}
```

- **洞**：`holes` 每帧包含全部 2–8 席的**动态字段**（`id, x,z,vx,vz,r, score, alive, respawnAt, shieldUntil, combo, comboUntil, magnetUntil, boostUntil, doubleUntil, aiControlled, level, eaten, buildingsEaten, opponentsEaten, goldCrates`）；`seat/name/isHuman/colorA/B/C` 等静态身份只在 `full.seats`/`full.holes` 中提供。`applyDelta` 负责合并。
- **静物不重复全量**：静态实体、全部实体定义、路线定义、道具定义只在 `full.layout` 中发送。差量里 `entities` 只含变化项（例如建筑/静止车被吃 `active:false`，静态 `respawnAt=0`；普通楼重建激活/重建楼被吞也以既有实体变化项写入 `active:true/false`、`respawnAt=0`，见 §4.2.2；低分普通小 prop 由权威补给写入/清零计划 `respawnAt` 并原位回归）；全部活跃行人/行驶车（行人数量按布局 `PED_ROUTE_PLAN` / 实际路线人数，另有 10 行驶车）的位置/朝向/行人状态在偶数帧（tick 为偶数，10Hz）随差量下发，可在 50ms 内插值。行人条目含 `vx,vz,pedMode,reactUntil,alertX,alertZ,threatHoleId,fleeDirX,fleeDirZ,avoidSide`（JSON 有限数，`threatHoleId` 可为 `null`），`applyDelta` 会合并这些字段；静止车无 `pedMode/vx/vz`。奇数帧通常只有 `holes`、`events`、`acks` 等（约 2.6KB；偶数帧约 9.2KB，为旧版实测）。`applyDelta` 合并实体时，`active:true` 且未给 `respawnAt` 会把 `respawnAt` 归 0。
- **基线规则**：`delta.baseTick` 必须等于客户端当前 `tick`；否则 `applyDelta` 返回 `BASE_MISMATCH`，客户端应发送 `requestFull`。旧局（`roomId/matchId` 不同）返回 `MATCH_MISMATCH` 丢弃；`tick <= 当前 tick` 返回 `STALE_DELTA` 丢弃；事件 `id <= lastEventId` 被过滤，不重复触发画面/音效。WS 是可靠有序传输；服务端不会对某连接回滚或补发已跳过的帧。
- **数值精度**：内部模拟为双精度；输出到快照前位置/速度/路线距离量化到 3 位小数、半径/朝向 4 位小数，保证 JSON 体积与跨端一致。所有输出数值均为有限数，**不出现 `Infinity/NaN`**。

### 5.3 与 `src/game/sim/types.ts` 语义映射

| 单机类型 | 网络对应 | 差异 |
| --- | --- | --- |
| `EntityDef` / `PickupDef` / `RouteDef` / `MapLayout` | `RoundLayout` 中同名字段 + `mapVersion/mapSeed/blockThemes` | 直接复用生成器 `generateMap(seed)` 的实体/道具/路线；过滤单机金箱与 `cargo/drop`，金箱 def 改为联机 3 个 `gold_01..03`（`score=520`、`solidR=0`）；另追加每栋普通楼的静态重建定义 `rebuild_<sourceId>`（`renewal_terrace`/`renewal_tower`，初始 inactive，见 §4.2.2） |
| `HoleState` | `NetHoleState` | 复用 `id,name,colorA/B/C,x,z,vx,vz,r,score,alive,level,combo,comboUntil,magnetUntil,boostUntil,doubleUntil,shieldUntil,respawnAt`；时间字段单位改为帧；新增 `seat,isHuman,aiControlled,eaten,buildingsEaten,opponentsEaten,goldCrates`；移除内嵌 `ai`（AI 由服务端持有）；`until` 字段为 exclusive，`comboUntil` 为 inclusive；`respawnAt=0` 表示无计划（替代 `Infinity`） |
| `EntityState` | `NetEntityState` | 复用 `id,active,x,z,rotY,respawnAt,dist`，并新增行人可选状态 `vx,vz,pedMode,reactUntil,alertX,alertZ,threatHoleId,fleeDirX,fleeDirZ,avoidSide`（仅活跃行人输出；`alertX/alertZ` 无威胁时默认为自身位置）；`respawnAt=0` 表示无计划/不再出现（低分小 prop 由补给管理计划回归帧）；移除 `grabbed/bumpAt/dir`（网络磁力不拖拽实体） |
| `PickupState` | `NetPickupState` | 相同字段 `id,active,respawnAt`（帧） |
| `SimEvent` | `NetEvent` | 每个事件加 `id,tick`；保留 `eat/holeEat/pickup/powerupEnd/levelUp/playerDeath/holeRespawn/roundEnd` 语义；`holeEat` 的 `points` 固定 `260`、`multiplier: 1`、`combo: 0`，`victimWasHuman` 指原真人席位；`playerDeath.penalty` 为 `0`；`pickup` 带 `durationFrames` 与 `until`；新增 `goldPreview/goldSpawn`；`roundEnd.result` 与 `delta.result`/`result` 消息为同一冻结对象 |
| `SimSnapshot` | `FullSnapshot` / `MatchView` | 网络增加完整 `layout`、稳定席位/本地 ID、`acks`、事件编号、金箱预告与结算；`MatchView` 为客户端可还原的当前视图 |
| `RankingEntry` / `RoundResult` | `MatchRankingEntry` / `MatchResult` | 网络结算多玩家无“唯一玩家视角”；见 §6 |

`shared/protocol.ts` 对上述类型保持纯 TS、无 DOM/Node/三方依赖；`src/game/sim/` 的导入全部是 type-only（运行时常量/移动公式由 `shared/protocol.ts` 与 `src/game/sim/constants.ts` 对齐并由测试守护）。

---

## 6. 同分排名与结算约定

- 仅服务端生成并冻结（`Object.freeze`）`MatchResult`；客户端消息无法提交分数/结果。
- `ranking` 按 `score` 降序排列（同分仅按固定席位号稳定列出，**不构成名次先后**）。
- 名次 `rank = 1 + 分数严格高于自己的玩家数`；因此同分者 `rank` 相同（如 1,1,3），`champion = (score === 最高分)`，`winners` 为所有最高分玩家（`rank === 1`）的 `playerId` 列表（按席位顺序稳定输出）。同分不按加入顺序、房主、延迟或隐藏规则区分；即使全部 0 分也同为冠军。
- 每条 `MatchRankingEntry`：`playerId, seat, name, isHuman, aiControlled, rank, champion, score, r, alive, eaten, buildingsEaten, opponentsEaten, goldCrates, colorA/B/C`。`buildingsEaten` 为吞楼数（house/building/tall/landmark），`opponentsEaten` 为吞噬对手次数，`eaten` 为城市物品数（不含金箱），`goldCrates` 为金箱数。
- `MatchResult`：`kind:'result', protocolVersion, roomId, matchId, seed, layoutVersion, endedAtTick: 2399, durationFrames: 2400, winners[], ranking[]`。
- 终局分发：帧 2399 的 `delta` 含 `events[roundEnd]` 与顶层 `result`；同时向所有在线连接单发 `result` 消息。之后：
  - `getResult`（相同 `matchId`）无论重复多少次都返回同一份冻结对象（序列化字节一致）；房间最多保留最近 4 局结算，旧局在下一局进行中/结束后仍可按 `matchId` 取回。
  - 结算后重连（`reconnect` 且 `matchId` 等于当前已结束对局）返回 `full`（`phase='ended', tick=2399, result` 冻结对象），不重放粒子/音效，不产生新帧。
  - `rematch` 回大厅后保留 `lastResult`/历史供旧局 `getResult`，新局使用新的 `matchId` 与 `seed`。
- `server/integration` 与 `acceptance` 覆盖：帧 2399 得分计入；不存在帧 2400；同分并列（不同席位顺序/3 人情形）；重复 `getResult` 字节一致。

---

## 7. 连接生命周期、重连与清理

### 7.1 大厅与倒计时
- 建房/入房默认仅昵称；六位码唯一；大厅容量 8 名真人（AI 不计入真人门槛，补位后总席位 8）；同房昵称唯一（重名 `joinRoom` 返回 `NAME_TAKEN`，跨房可同名，AI 补位名避让真人）。`createRoom/joinRoom` 可带 `capabilities: ['lobbyReconnect']`；服务端在 `welcome.capabilities` 回显。未声明能力的旧客户端保持原行为：大厅/倒计时掉线立即清出席位。仅大厅阶段允许当前房主通过 `transferHost` 转让房主；成功只换 `hostId` 并广播 `roomState`，保留准备状态、`aiFill`、邀请链接/房间码与所有成员重连身份（详见 §3）。
- 声明能力的客户端在大厅/**倒计时**阶段掉线：保留成员席位/名字/颜色，`roomState.members[].online=false`（LobbyUI 显示等待重连），清除该成员准备状态。倒计时中掉线还会取消倒计时回大厅并清除所有真人准备。**房主保留席位与原房主权限 3 分钟**（即使只有房主，朋友仍可用原房间码加入等待）；普通成员保留 30 秒短时重连。窗口内凭 `(roomId, playerId, reconnectToken)` 发送 `reconnect`（省略 `matchId`）恢复原席位：同凭据新连接替换旧连接（旧连接 `4001 replaced`），不新增席位。超时后（加入/重连检查或清扫器）移除席位并释放颜色和昵称：房主超时后按加入顺序转交给在线真人；无真人则删除房间。加入/重连前先按当前时间清理已到期的开局前掉线席（无需等待下一次定时清扫），因此到期昵称可立即再用，已回收空房的加入/重连返回 `ROOM_NOT_FOUND`。房主或成员主动 `leave`（含未绑定连接携带凭据的放弃重连）立即移除席位/失效凭据并转交或删房。
- 开局门槛：至少 2 名在线真人（AI 不算）；所有在线真人准备；仅房主可 `start`；修改 `aiFill` 会重置所有准备状态。满足后进入 3 秒倒计时并锁席（倒计时起新真人不能加入：`ROOM_STARTED`）。离线保留席位不拖住开局：房主开局时只校验在线真人并在锁席前释放离线席位。旧客户端/未声明能力席位无重连，旧 `reconnect` 仍返回 `NOT_RECONNECTABLE`。大厅离线席被开局清理后，持无 `matchId` 大厅凭据重连已 playing/ended 的房间同样返回带 `requestType:'reconnect'` 的 `NOT_RECONNECTABLE` 终态与中文原因（`对局已开始/已结束，原大厅席位已释放，请重新加入`），避免客户端卡在重试。

### 7.2 对局中掉线、重连与 AI 接管
- 服务端在检测到连接关闭后的**下一帧** D 判定断线：该角色立即停止移动/输入清零、原地停留并可被吞；席位保留，凭据 15 秒（300 帧）内有效。房主权限即时转给最早加入的在线真人（全员离线则 `hostId=null`）；对局中不广播任何掉线/重连/房主变更，避免泄露重连状态。
- **重连帧对齐**：`reconnect` 在对局中进入帧初队列。帧 R 开始时依次执行：处理 D 判定 → `processDeadlines`（若 `R >= D+300` 则 AI 接管）→ 处理重连请求 → 截取输入 → 推进模拟 → 帧末发送 `full`。
  - `R <= D+299`：恢复控制权；**重连帧 R 方向归零、不采纳任何输入**，帧末收到 `full`（`tick=R`），从 **R+1** 帧起接受新移动。
  - `R >= D+300`：帧初先由 AI 永久接管（保留原分数与体型，`aiControlled=true`，本局不再交还）；随后到达的重连请求只绑定为观战连接：返回 `full`（`you.spectator=true`），后续输入被忽略。
  - 旧连接（含在线被替换的情况）立即解绑并关闭（close code `4001`）；其排队输入全部丢弃；新连接从 `seq` 基线 0 重新计数（`full.you.lastProcessedSeq=0`，`acks[playerId]=0`）。新连接在重连请求之后、全量到达之前流水线发送的输入会保留到 R+1 帧按局 ID/序号过滤。
  - 重连终态拒绝（`STALE_MATCH`/`INVALID_TOKEN`/`NOT_RECONNECTABLE` 等）立即返回并带 `requestType:'reconnect'` 归因，不进帧队列、不改变状态；临时 `BUSY` 不带该字段以允许重试。对局中/结算阶段缺失或空 `matchId` 只可能来自已释放的大厅凭据，返回终态 `NOT_RECONNECTABLE`（`requestType:'reconnect'`）及中文原因，客户端应立即清除凭据并停止重试。
- **主动退出**：`leave` 在对局中于下一帧初处理，直接交给 AI（`aiControlled=true`，保留原分数/体型，本局不再交还），从房间真人列表移除、凭据失效；若因此无人则立即回收房间。连接收到 `left` 后可继续用于创建/加入新房间。同一连接在帧间流水线发送有效 `reconnect` 紧接带凭据 `leave` 时，按受理顺序先重连后离房，`leave` 正常生效；被新连接接管的旧连接迟到 `leave` 仍由连接代次拒绝，不影响新页面控制。
- **全员离线**：只要还有真人席位处于“离线但未接管且窗口未过期”状态，房间继续推进并保留；全部窗口过期（最后一席到 D+300 帧初接管）后立即回收房间、停止模拟。
- **结算后**：`ended` 阶段重连（凭据有效且 `matchId` 等于本局）立即返回终局 `full`（只展示最终成绩）。全员离线后保留 15 秒（墙钟，由清扫器检查）等待重连查看成绩，之后回收；在线房间终局保留上限 `ENDED_TTL_MS`（默认 10 分钟）；大厅空闲超过 `LOBBY_IDLE_TTL_MS`（默认 30 分钟）回收。服务重启导致内存房间丢失时，客户端收到 `ROOM_NOT_FOUND`/连接关闭，应提示房间已结束并回大厅重建。
- **旧局隔离**：所有对局消息必须匹配当前 `roomId` 与 `matchId`。旧局输入直接丢弃；旧局 `reconnect`/`requestFull`/`rematch`/`leave` 返回 `STALE_MATCH` 或无副作用；旧局 `getResult` 仍可取回冻结结果（若在最近 4 局内）。不同房间拥有独立 `Match`、布局、种子、计时器与结算，互不影响。

### 7.3 对局记录持久化
- 多人对局默认启用精简平衡记录并持久化到服务端本地磁盘（生产默认 `~/.black-hole-game/balance-records`，容器部署为 `/data/balance-records`；`BALANCE_RECORD_DIR=off` 可关闭）；房间状态本身仍只在进程内存。记录写入失败不影响对局进行，目录/权限/格式/保留与备份见 [部署指南](deploy.md)。

---

## 8. 限流、背压与安全

- 连接级：WS `maxPayloadBytes = 8192`（超限由 ws 以 1009 关闭）；二进制/非法 JSON 忽略；消息令牌桶 100 容量、30 条/秒；输入令牌桶 24 容量、20 条/秒；每连接待处理输入队列上限 32（丢最旧）；每帧每连接只取最高有效序号。
- 输入校验：`seq` 为 1..2^31-1 整数；`moveX/moveZ` 必须为有限数值，归一化后限制为单位向量（移动幅度不超速）；`NaN/Infinity` 无法通过 JSON，但 `null`/字符串/非有限值均被拒绝且不推进序号。
- 连接/房间上限：`MAX_CONNECTIONS=1000`（升级时 503）、`MAX_ROOMS=200`（`ROOM_LIMIT`）；每房最多 8 真人/8 席位。
- 慢客户端背压：逐连接按 `ws.bufferedAmount` 判断；缓冲 > 256KB（软阈值）时跳过该连接差量并标记待全量，`> 2MB`（硬阈值）直接 `terminate()` 断开，由正常掉线规则处理。跳帧后需排空到低水位（软阈值一半）再补发一次当前最新 `full`，随后恢复正常差量（保证基线连续）；`requestFull` 在对局中受同一低水位约束并合并待补全请求，不叠发多份 `full`；结算后（`ended`）没有游戏帧兜底，`requestFull`/重连校验凭据后立即返回终局 `full`（硬阈值仍不绕过）。针对刚发出的大 `full` 本身超过软阈值的情况，给予有界排空宽限：仅在该连接缓冲不超过「发送后缓冲 + min(64KB, 软阈值/4)」且未超 3 秒、未出现新的跳帧期间允许继续发差量排空；宽限到期、积压再增或缓冲排空到软阈值下方安全线即清除，持续过慢仍持续受软阈值跳过/硬阈值断开约束，宽限绝不越过硬阈值。小游戏暂停/恢复的 `full`/party 清理同用该背压决策（跳过时同时标记待全量与待 party 清理）；每帧出站序列化只做一次（全房共享同一差量 JSON）。
- 心跳：生产默认每 15 秒 WS ping，未收到 pong 的连接下一轮被 `terminate()`；客户端无特殊处理（浏览器自动回 pong）。`HEARTBEAT_INTERVAL_MS=0` 可关闭（测试用）。
- 隐私：`reconnectToken` 仅出现在发给本人的 `welcome`/`full`；`roomState`/`delta`/`result`/`error` 与日志不包含 token、重连截止帧或重连事件（大厅/倒计时 `roomState` 仅含 `online` 在线标志，供成员列表显示等待重连）；服务端日志只有启动/关闭信息。`roomState` 仅在大厅/倒计时/开局瞬间广播；对局中房主变化不广播。
- 无登录/注册/验证码；昵称仅用于展示与房内查重，不作为身份凭据。公网部署必须在反向代理终止 TLS 使用 `wss://`（见 [deploy.md](deploy.md)）。

---

## 9. 服务实现结构（维护入口）

| 文件 | 职责 |
| --- | --- |
| `shared/protocol.ts` | 唯一跨端契约：消息/状态/事件/结算类型、常量、共享移动模型、`createViewFromFull`/`applyDelta`/`parseServerMessage` |
| `server/src/match.ts` | 与传输无关的权威帧引擎：移动/AI/边界钳制与场景物穿越/行人 walk-react-flee-calm 与独立绕障/行驶车与静止车/互吞逐半径组/复活与资源选点/权威小物补给/建筑重建（调用 `RebuildingSystem`）/城市/金箱/道具/事件/冻结结算、控制状态机（掉线/接管/重连） |
| `server/src/balance.ts` | 联机成长曲线（小件低半径追赶、建筑/大件 ×0.55、高半径平滑衰减、真正高塔例外）与 AI 速度/思考/追击/加速度参数 |
| `src/game/sim/rebuilding.ts` | 普通楼原址静态重建定义、单机/多人窗口与冷却/上限/塔楼门槛、独立确定性随机流；由 `Match` 与 `Simulation` 共用 |
| `server/src/balanceRecord.ts` / `server/src/balanceStore.ts` | 多人对局精简平衡记录采集与默认本地持久化（gzip JSON、私有目录、失败告警不阻塞对局）；目录/环境变量/备份见 [部署指南](deploy.md) |
| `server/src/supply.ts` | 联机权威小物补给：仅原布局低分普通 prop 池，按分区枯竭与席位数缩放滚动补回原位，避开驻点/活洞可吞范围/磁铁范围，独立确定性随机流 |
| `server/src/layout.ts` | 每房独立布局 `buildRoundLayout(seed)`：调用单机 `generateMap(seed)`，过滤单机金箱/末段货物、生成联机 3 金箱、选取 8 个无碰撞且附近有食物的出生点、克隆主题/重生池、追加 inactive 重建定义 |
| `server/src/server.ts` | 房间/大厅/倒计时/帧调度（单调时钟 + 有界追帧）、WS 协议处理、输入截帧、重连/房主/清理、同源 HTTP/健康检查、慢客户端背压、心跳 |
| `server/src/clock.ts` / `config.ts` / `static.ts` / `index.ts` | 可注入时钟（测试 `ManualClock`）、环境配置、静态文件、生产入口 |
| `server/test/*` | 规则级、20 项验收、真实 WS 集成、性能与出站量脚本 |

单实例内存房间足够 NAS/好友房场景；房间状态仍只保存在进程内存，多人对局精简平衡记录默认持久化到本地磁盘（见 [部署指南](deploy.md)）。若要水平扩展多副本，需要外部房间路由/粘滞会话与状态迁移（当前未实现，见 deploy 文档）。

---

## 10. 验收测试逐项核对（20/20 通过）

> 以下验收、基准与实测记录基于旧版地图/选点/补给及旧版联机规则（如 `bh-mapgen-2`、当时同房同名允许、旧移速/成长参数、无多人建筑重建等），保持原样；本批变更未重跑这些测试，不代表新版本实测通过，其中同名加入等旧行为已不再适用。

复测命令（Node 22）：

```sh
cd server
npm ci
npm run typecheck
npm test                 # 全部：rules + acceptance + ws.integration + dynamics，共 61 个测试
npm run test:rules       # 26 个规则级精确 tick 测试（含 B4 共同目标/互吞竞争/倍率封顶/成长曲线）
npm run test:acceptance  # acceptance(12) + rules(26) = 38 个；覆盖 20 项验收
npm run test:integration # 14 个真实 WS/隔离集成测试
npm run test:dynamics    # 9 个地图适配/行人/车辆/动态重连测试
npm run test:perf        # 满房耗时与出站量
```

> `acceptance.test.ts` 覆盖 A/E/F 项（真实 WS + 手动时钟精确帧），`rules.test.ts` 覆盖 B/C/D 项（纯引擎逐 tick，含额外边界/互吞竞争/倍率封顶/JSON 安全测试），`dynamics.test.ts` 覆盖种子地图适配、8 出生点、行人状态机、静止/行驶车与动态重连。单独运行 `npm run test:acceptance` 会同时执行 acceptance 与 rules。`server/test/mp-balance.ts` 是另一任务的离线平衡脚本，不包含在服务端 tsconfig/测试命令内。

| 项 | 判据摘要 | 自动化测试位置 | 结果 |
| --- | --- | --- | --- |
| A1 房间码与真人容量 | 错误码不占席；2..8 人可入；第 9 人拒绝 | `acceptance.test.ts` A1 | 通过 |
| A2 AI 补位与开局门槛 | 补足 8 席；1 真人不可开；未全准备/非房主不可开；仅房主触发 | `acceptance.test.ts` A2 | 通过 |
| A3 倒计时与赛程时基 | 3 秒倒计时独立；20Hz 帧 0..2399 共 2400 帧；无 2400 | `acceptance.test.ts` A3 | 通过 |
| A4 开局锁席 | 倒计时/对局中新真人不能入房占席 | `acceptance.test.ts` A4 | 通过 |
| A5 房主转交 | 大厅/倒计时换房主并清席/清准备；对局全离线暂空，首位重连者接任，原房主不抢回 | `acceptance.test.ts` A5 | 通过 |
| A6 无全局暂停 | pause 无效；断线不冻结 tick，其他玩家继续操作 | `acceptance.test.ts` A6 | 通过 |
| B1 半径与洞口门槛 | 仅 R=1.25r 且中心恰在洞口边界被吞 | `rules.test.ts` B1 | 通过 |
| B2 先移动/帧初半径/下帧增长 | 移动后裁决；增长 N+1 帧才生效 | `rules.test.ts` B2①/B2② | 通过 |
| B3 争抢建筑/道具 | 最近者胜、等距席位靠前、与输入顺序无关、仅结算一次；双倍下帧生效；倍率封顶 4 | `rules.test.ts` B3 三个测试 + 倍率测试 | 通过 |
| B4 同帧连锁与大者优先 | A 吞 B；B 不吞 C/不得 X；C 存活；B 不扣分；**共同目标：较大者稍远仍胜、同半径更近胜、等距按席位、普通物品只按距离** | `rules.test.ts` B4 + 共同目标 + 互吞竞争交叉回归 | 通过 |
| C1 复活时刻/半径/位置 | T+60 复活、半径 1.7r / r；远离威胁优先；等距按食物分→id；下限 `NET_START_RADIUS` | `rules.test.ts` C1 两个测试 | 通过 |
| C2 保护期 | T+60..T+99 双向不互吞、可拾取；T+100 大吞小 | `rules.test.ts` C2 | 通过 |
| D1 最后 30 秒共享金箱 | 1700 预告、1799 不可领、1800 三个；等距席位优先；固定 520、无成长/倍率 | `rules.test.ts` D1 | 通过 |
| D2 最后一帧计分 | 帧 2399 得分计入；帧 2400 不存在；迟到输入不改结果 | `rules.test.ts` D2 两个测试 | 通过 |
| D3 同分并列 | 最高分全部冠军、同 rank、无唯一胜者（不同席位/3 人/WS 8 人） | `rules.test.ts` D3；`ws.integration.test.ts` 满 8 人 | 通过 |
| E1 15 秒内重连与全量快照 | 离线原地可被吞；重连同局同席全量一致、不被旧状态覆盖 | `acceptance.test.ts` E1 | 通过 |
| E2 接管时限 | D+299 可取回；D+300/D+301 先 AI 接管、只观战、保留分数/体型、不再交还 | `acceptance.test.ts` E2 | 通过 |
| E3 重连帧与旧局消息 | 重连帧旧输入无效/方向归零、下一帧新连接移动；M2 新 ID/种子/几何；M1 消息不污染 M2；旧结算幂等 | `acceptance.test.ts` E3 | 通过 |
| E4 不同房间互不干扰 | R1 离开/接管/争抢/金箱/结束不影响 R2；**双端原始消息逐一核对房间/局号/事件/未提前结算** | `acceptance.test.ts` E4 | 通过 |
| F1 延迟对调后终态一致 | A/B 延迟 0↔150ms(+抖动) 对调，建筑/道具争抢与双向互吞终态、事件帧、客户端视图一致 | `acceptance.test.ts` F1 | 通过 |

额外覆盖（非 20 项编号内）：**开局前大厅/倒计时保席**（旧客户端无能力字段保持掉线即释放；新客户端 `lobbyReconnect`：房主独自建房断网保留席位与原房主权限 3 分钟、朋友离线期间原链接加入等待、房主重连保留身份/好友列表/房主并可正常开局、普通成员 30 秒重连与超时清理、离线成员不拖住开局、倒计时掉线取消并保席、新连接 4001 替换旧连接不重复席位、非法/跨房凭据拒绝、主动离房与未绑定凭据 leave 立即释放并转交/删房）；仅昵称/中文/去空白/同名/颜色冲突自动分配；同名两人独立控制；刷新只凭 token 恢复原席位（错误 token/他人 token/仅昵称/playerId 不能挤掉在线玩家，多次重连）；主动退出交 AI 与凭据失效；满 8 真人 WS 整局从建房到结算→重连→重复 `getResult`→原房再来一局（新局 ID/种子/地图几何，状态清空）；输入最高序号/重复丢弃/限流/队列上限/幅度归一化/T+5 归零/`requestFull` 恢复基线；房间回收（大厅空、对局全员离线窗口过期、终局 15 秒）；慢客户端背压决策；HTTP 同源/healthz/静态/`/ws` 426/超大包关闭；对局中越权与旧局消息幂等安全；**E4 对 R2 双端全部原始消息（不预过滤）校验 roomId/matchId/事件编号与帧一致/无提前 result**。
本轮新增回归：`generateMap` 同种子相同、不同种子几何/主题/金箱不同、跨房对象隔离、再开局换几何；过滤单机 8 金箱/末段 `cargo/drop` 并保留联机 3 金箱；**12 个指定种子（11,23,37,53,71,89,107,131,151,173,197,223）+ 100 个额外种子（1000..1099）** 的真实 `Match` 初始权威位置独立断言（不调用被测食物统计/选择算法）：行人按路线起点而非 (0,0)、8 格内≥3 可吞（实测全部≥3，硬性最低 2）、14 格≥6、静态食物 8 格≥2/14 格≥4（不靠动态/道具）、8 点无碰撞且两两间距≥7.9、前两席公平分散、候选池≥8；真实生成地图 29 行人正常行走不瞬移/不穿楼车、10 行驶车沿车道移动与端点回绕、16 静止车不动；行人 `walk→react→flee→calm→walk` 全流程与绕障；行人被吞 4–7 秒回路线起点再生；静止车仅大洞可吞且不再生；行驶车被吞 12–18 秒后同 ID 从路线起点再生并可再争抢；真实 WS 对局中行人逃离状态经 `full` 完整恢复、后续偶数帧差量收敛；`full→delta` 合并行人状态字段。所有 WS 测试均显式等待各自连接上的 roomState/full/result，不依赖其他连接的广播先到。

### 10.1 实际运行记录（2026-12-16，旧版规则留存；本机 Node v22.20.0）

- `npm run typecheck`：通过（排除另一任务的 `test/mp-balance.ts`；其自行以 `node --import tsx` 运行）。
- `npm test`：`tests 61 / pass 61 / fail 0`，约 8.3–8.7 秒（测试文件并发执行）；`test:rules` 26/26、`test:acceptance`（acceptance 12 + rules 26）38/38、`test:integration` 14/14、`test:dynamics` 9/9；完整套件连续重复运行通过（8.28s / 8.73s）。`npm run typecheck` 通过。
- **出生点公平性实测（112 种子：12 指定 + 1000..1099；Node 22，本机）**：
  - 耗时（`buildRoundLayout`，含 `generateMap` 与候选选择）：112 个种子合计 **~2.63 s**，平均 **23.5 ms**，p50 19.0 ms，p95 39.9 ms，最大 **108.3 ms**；单测（含真实 `Match` 独立复核）约 4.0 s。
  - 896 个席位最差值：8 格内可吞食物 **≥3**（`seatsUnder3 = 0`，硬性最低 2 也全部满足）；8 格内静态食物最少 **2**；14 格内可吞最少 **6**；14 格内静态食物最少 **4**；8 格内近距可达基础分最少 **33**；8 点两两最小间距 **10.0**；可用基础候选池最少 **9**（≥8；补网格候选后最少 99）。
  - 双人前两席差异（跨全部 112 种子最差）：8 格可吞数量差 **≤1**；8 格基础分差 **≤24**（如 92 vs 68）；14 格基础分差最大 168（不参与“近距”门槛，仅记录）；前两席距离最小 **28.12**、最大 100.14，无碰撞。
  - 说明：旧实现直接读地图定义 `(d.x,d.z)` 把 29 个路线行人的占位 `(0,0)` 计入中心并误用 `size <= 1.08`，导致中心资源虚增、出生点选择偏向中心后一路选贫瘠角落；现测试用真实 `Match` tick=-1 实体位置与 `NET_START_RADIUS * EAT_RATIO` 独立复核，保留无碰撞/分散/食物充足等既有断言。
- `npm run test:perf`（测量范围：A=引擎 `stepFrame + buildDelta + JSON.stringify` 完整 2400 帧（含 29 行人状态机、10 行驶车、逐半径组互吞、真实生成地图）；B=真实 WS 8 真人连接、手动时钟逐段排空、含服务端 JSON 序列化与 WS 发送，不含客户端渲染/预测；本机 Apple Silicon，单进程）：

  | 指标 | 8 真人席 | 2 真人 + 6 AI 补位 | 真实 WS 满房（8 真人连接） |
  | --- | --- | --- | --- |
  | 完整 2400 帧引擎总耗时 | ~0.89 s | ~0.91 s | —（端到端模拟推进挂钟 ~2.4 s，非实时约束） |
  | 单帧耗时 mean / p50 / p95 / p99 / max | 0.37 / 0.36 / 0.53 / 0.73 / 3.85 ms | 0.38 / 0.34 / 0.57 / 0.78 / 3.20 ms | —（帧预算 50ms，余量 >100×） |
  | 初始 `full` 大小 | 97,365 B | 97,383 B | 96,987 B |
  | 差量大小（偶数帧 / 奇数帧 / 平均） | 9,241 / 2,555 / 5,453 B | 9,048 / 2,584 / 5,846 B | 9,758 / 2,579 / 平均 ~6,280 B |
  | 出站量 | 8 客户端推算 ~105.5 MB/局 | 8 客户端推算 ~113.0 MB/局 | 实测服务端计数 = 客户端计数 = 120,559,210 B/房/120s（每客户端 ~15.07 MB，均值 ~1005 kbps；满房 ~8.04 Mbps） |
  | 客户端视图差量不匹配数 | — | — | 8 个连接均为 0 |

  - 出站量口径：每帧 1 条共享差量 JSON 发给房间内每个在线连接；`full` 仅在开局/重连/`requestFull` 发送（上表按每连接 1 份初始 `full` 计）；不包含 TCP/TLS 帧开销与客户端上行（输入仅 20Hz × 约 90 B/条 ≈ 1.8 KB/s/人）。
  - 与上一版相比，真实种子城市（更多树/道具/29 行人状态字段/行驶车）使偶数帧差量从约 5.6KB 增至约 9.2KB，8 真人满房出站约 120.6 MB/局（约 8.0 Mbps/房）；引擎单帧仍 <0.4ms（50ms 预算）。NAS/局域网可接受；公网弱网可在后续将行人状态同步频率从 10Hz 下调或裁剪仅渲染所需字段（当前洞 20Hz + 动态实体 10Hz）。实测 `viewMismatches` 全为 0，帧 2399 结算正确。
- Docker 回环验证（仅对本地 `colima-claude-env` context 的本次项目镜像/容器；未触碰其它容器/主机）：
  - 本轮重新构建：`Dockerfile` web 阶段已补 `COPY client ./client`（并保留 `src/`、`shared/`、`index.html`、`vite.config.ts`、`tsconfig.json`、`package*.json` 等实际构建输入）；`DOCKER_BUILDKIT=1 docker --context colima-claude-env build --pull=false -t bh-mp-verify2:local .` 成功（使用本机已有 `node:22-alpine`；无 `# syntax` 远程前端指令）。构建阶段 `npm run build`（`tsc --noEmit && vite build`）成功；运行阶段以 `node --import tsx src/index.ts` 启动，非 root 用户 `node`。
  - `docker run -d --name bh-mp-verify-2 -p 127.0.0.1:18080:8080 bh-mp-verify2:local`：`/healthz` 200 JSON；`/` 200 `text/html` 11939 B；两个真实 WS 客户端完成建房/同名加入/准备/开始→3 秒倒计时→`full`（tick=-1、2 席、`version="bh-mapgen-2"`、`mapVersion=2`、`blockThemes` 16 个、`entities` 284、`goldSpawns` 3 个、`initialSpawns` 8 个）→帧 0 `delta`（tick 0、baseTick -1、39 条动态实体）冒烟；启动日志仅监听信息。
  - 验证后已删除临时容器 `bh-mp-verify-2` 与镜像 `bh-mp-verify2:local`。`compose.yaml` 已通过 `docker --context colima-claude-env compose -f compose.yaml config` 解析校验。
  - 备注：本机 `node:22-alpine` 为 linux/amd64 而宿主为 arm64，容器运行走模拟，仅用于功能冒烟，性能数字取自 Node 原生直跑。

### 10.2 已知前端联调点 / 尚未由服务端完成的部分

- 客户端模块已由前端同事放在 `client/` 并直接 import `shared/protocol.ts`；本轮服务端协议变更均为**向后兼容的新增可选项**：`RoundLayout.mapVersion/mapSeed/blockThemes`、`NetEntityState` 行人字段。`client/net/worldView.ts::layoutIdentity` 已兼容数值 `mapVersion`/`mapSeed`（优先读取数值字段，`version` 字符串保留用于展示）。
- 客户端目前只消费实体的 `x/z/rotY/dist/active` 做插值；若需要行人受惊/逃离动画，可额外读取 `pedMode/vx/vz/reactUntil/alertX/alertZ/fleeDirX/fleeDirZ/avoidSide`（full 与偶数帧差量均提供，字段语义与单机 `EntityState` 一致）。
- 根 `vite.config.ts` 已配置 `/ws` 代理；生产由服务端 8080 同源提供 `dist` 与 `/ws`（`npm run build` 后）。
- 客户端必须使用 `full.you.playerId` 作为本地洞 ID（不是昵称/席位号/写死的 `'player'`）；同房真人昵称唯一（AI 补位名避让真人），仍不应以昵称作为身份键。
- 差量 `holes` 仅动态字段；渲染层需以 `full.holes` 为基础按 id 合并（`applyDelta` 已处理）。偶数帧才带活跃行人/行驶车（10Hz），洞状态每帧 20Hz；静止车/建筑/树木/道具等静态实体只在变化时出现。
- 重连后 `acks[自己]` 重置为 0，客户端输入序号可从 1 重新开始（或按 `full.you.lastProcessedSeq+1`，服务端两种都接受）；移动预测需丢弃旧未确认输入并整体替换为 `full`。重连全量包含行人的全部行为状态，不会重放过去事件。
- 结算后 `rematch` 回大厅会广播 `roomState (phase='lobby')`，所有在线客户端应一起切回大厅；离线玩家在 `rematch` 时被移出房间；下一局 `matchId/seed/mapSeed/几何/主题/金箱落点` 全部更新。
- 对局中房主变更不广播；`full.you.hostId` 仅在重连全量里给到本人，大厅 `roomState` 才展示房主徽标。
- 服务端每房直接调用 `generateMap(seed)`（不缓存跨房共享对象），开局/再来一局时同步构建布局约几十毫秒；若未来生成器更重，可在保持每房深拷贝的前提下按 seed 缓存只读模板。
- 房间状态仍只在内存，暂无跨实例房间、观战者列表、聊天、登录；多人对局精简平衡记录默认持久化到本地磁盘（可用 `BALANCE_RECORD_DIR=off` 关闭），目录/权限/格式/保留/备份与容量说明见 [部署指南](deploy.md)。AI 接管/补位行为为确定性模型（与单机 AI 启发式对齐）。`server/test/mp-balance.ts` 属于平衡评估任务，本轮未改动。


---

## 10.3 好友房平衡调优对照（固定快照 216 局，历史记录：上一轮 `buildingGrowthFactor=0.16`）

> 本节是上一轮（0.16 系数）的历史对照记录，保留原数据，不代表当前规则；当前参数与成长曲线已调整（`buildingGrowthFactor = 0.55`、高半径衰减与真正高塔例外、AI 速度固定加成等，见 §4.2.1 与 [建筑与高塔成长曲线调整](building-growth.md)）。

按“相同地图/常量/布局快照，仅替换 `match.ts`（并新增 `balance.ts`）”的严格对照：

- 固定快照：`server/src/layout.ts` SHA-256(前16)=`a4105c285987dc0b`、`src/game/sim/mapgen.ts`=`86c31fd557ffcf1d`、`src/game/sim/constants.ts`=`57b46112326706de`、`shared/protocol.ts`=`4950c50156dbb024`；旧版 `server/src/match.ts`=`1e167cd670653173`（来自只读快照 `/tmp/hole1o-spawns.gNiLgS`，未改动）。
- 新版：`server/src/match.ts`=`49494837e0ed57eb`、新增 `server/src/balance.ts`=`7b40ef317c3d5f5d`。
- `balance.ts` 参数（`MP_BALANCE`）：`smallGrowthBoostMax=2.05`、`smallGrowthBoostEndRadius=2.85`、`buildingGrowthFactor=0.16`、`aiSpeedBonus=0.9`、`aiRadiusSpeed=0.28`、`aiThinkBase=4`、`aiThinkSpan=3`、`aiChaseWeight=0.22`、`aiAccel=42`。
- 评估方法：在 `/tmp/bh-ab2` 的独立副本中使用最新 `mp-balance.ts`（临时副本，报告/JSON 重定向到 `/tmp/ab2-*.md|json`，未覆盖 `docs/mp-balance.md`），固定 12 个种子（11,23,37,53,71,89,107,131,151,173,197,223）× 三类房间（2H×2、2H6AI×8、8H×8 席位轮换）= **216 局**；改造后完整重跑一次与基线（`docs/mp-balance.md` 基线快照，同脚本同种子）对照，规则审计违规均为 0。耗时：改造后完整 216 局离线运行约 104 秒（临时副本，非依赖）。

### 核心对照数据

| 指标（12 种子 216 局） | 2H 基线 → 调优 | 2H+6AI 基线 → 调优 | 8H 基线 → 调优 |
| --- | --- | --- | --- |
| 脚本真人首屋达成率 | 100.0% → 100.0% | 93.2% → 85.9% | **47.3% → 67.8%** |
| 脚本真人首屋均时/中位 (s) | 22.7/21.6 → 13.0/13.2 | 25.4/24.3 → 18.5/14.4 | 23.3/19.8 → 17.6/15.6 |
| AI 首屋达成率 | — | **24.0% → 59.9%** | — |
| AI 均吞小件 / 终局均半径 | — | 33.0 / 2.30 → 43.6 / 2.90 | — |
| 最高级达成率（脚本 / AI） | 100.0% / — → 95.8% / — | 83.9% / 7.3% → 46.4% / 0.3% | 32.0% / — → 14.7% / — |
| 90s 剩余建筑（均栋 / 占初始 49） | 2.33 (4.8%) → 3.71 (7.6%) | 2.49 (5.1%) → 6.70 (13.7%) | **1.51 (3.1%) → 5.56 (11.4%)** |
| 120s 剩余建筑（占初始） | 1.0% → 2.0% | 1.8% → 7.0% | 0.9% → 5.9% |
| 最后 30s 吞楼（均栋/局） | 1.83 → 2.71 | 1.58 → 3.28 | 1.05 → 2.66 |
| 末 30s 吞楼席次（脚本真人） | 19/48 → 29/48 | 48/192 → 99/192 | **53/768 → 133/768** |
| 末 30s 吞楼席次（含 AI） | 19/48 → 29/48 | 75/768 → 144/768 | 53/768 → 133/768 |
| 末 30s 有吞楼的局数 | 18/24 → 21/24 | 51/96 → 86/96 | **45/96 → 82/96** |
| 90s 时已无任何建筑的局数 | 4/24 → 1/24 | 24/96 → 1/96 | 36/96 → 2/96 |
| 90s→120s 名次变动席次（脚本） | 4/48 → 0/48 | 8/192 → 52/192 | 137/768 → 199/768 |
| 90s→120s 有排名变动的局数 | 2/24 → 0/24 | 54/96 → 66/96 | 54/96 → 69/96 |
| 冠军分差（120s 第1-第2）中位 / 均值 | 24392/28591 → 28465/28799 | 24927/28937 → 18940/22554 | 15554/19666 → 17371/20659 |
| 场均互吞/死亡（脚本） | 0.00 → 0.08 | 6.18 → 3.88（AI 5.92 → 3.66） | 0.97 → 0.64 |
| 规则审计违规 | 0 → 0 | 0 → 0 | 0 → 0 |

### 结论与如实记录的取舍

- **8H 首屋达成 47.3% → 67.8%**（>65% 目标达成）；**末 30 秒仍有可吞建筑**：90s 剩余建筑 3.1% → 11.4%（约 1.5 → 5.6 栋），末 30 秒吞楼席次 53/768 → 133/768，有末段吞楼的局数 45/96 → 82/96，场均末 30 秒吞楼 1.05 → 2.66 栋；90s 无楼局数 36/96 → 2/96。
- **AI 不再明显过慢**：2H+6AI 中 AI 首屋达成 24.0% → 59.9%，AI 终局均半径 2.30 → 2.90，AI 场均死亡 5.92 → 3.66（减少 AI 内耗）；但 AI 最高级达成 7.3% → 0.3%（吃楼成长被大幅抑制后的取舍）。
- **三类房 90s/120s 剩余建筑均多于基线**，未出现“全城更早消失”；2H 由 4.8% → 7.6%，2H+6AI 5.1% → 13.7%，8H 3.1% → 11.4%。
- **取舍/回退如实记录**：
  - 因 `buildingGrowthFactor=0.16`，最高级达成率下降（8H 32.0% → 14.7%；2H+6AI 脚本 83.9% → 46.4%；2H 100% → 95.8%），得分总量下降（8H 冠军均分 47711 → 41023），这是为保留末段建筑与抑制领先者滚大的直接代价；若后续更看重满级节奏，可在 0.16~0.25 间做梯度复测（0.20 版本 8H 首屋 66.7%、90s 剩余 10.1%、最高级 16.3%）。
  - 2H+6AI 脚本真人首屋 93.2% → 85.9%（AI 变强后争抢更激烈），但全体参与者（脚本+AI）首屋席次从 317 → 510（+61%），更符合“让更多参与者吃到楼”。
  - 8H 冠军分差中位数 15554 → 17371、均值 19666 → 20659（略增），其余两模式分差中位数下降。
- 未引入任何新目标/新实体/预算外事件或协议字段；建筑/地标/金箱仍为原 `layout.entities`，客户端按既有 full+delta 显示，无新增显示分支需要核对（`shared/protocol.ts` 哈希未变）。
- 规则测试补强（`server/test/rules.test.ts`）：B2② 改用普通小件 `prop` 场景并严格断言“帧初 A 半径 <1.25×B、B 中心已在 A 洞内、帧 0 吃小件后帧末半径 >1.25×B 且同帧不吞、帧 1 才吞”；新增成长曲线纯函数与引擎回归（小件峰值/线性回落/结束后恢复、建筑四类统一 ×0.16、峰值上限与半径 `MAX_RADIUS` 封顶、不同真人席位同规则成长一致）。

## 11. 好友房派对事件

- `party` 按连接生成，包含 `roomId`、`matchId`、`tick`、服务器单调时钟 `serverMs` 和 `state`。常规帧只在派对状态变化时发送，重连时跟随全量快照。每名玩家只收到自己的选人界面与锁定答案。公共 `delta` 不携带私密信息。
- `partyAction` 必须匹配协议、房间、局、当前连接和事件 ID。`answer` 提交选项 ID，`target` 提交真人对手 ID 或 `null` 放弃。服务器按首次有效选择锁定，按绝对截止时间统一结算。
- [彩骰](creative-minigames.md) 暂停比赛帧，保留心跳和连接变更，每 500 ms 同步一次阶段。预留 350 ms 后开始，揭晓两秒后下发同 tick 全量并同步恢复。计时、复活保护、[捣蛋礼盒](penalty-items.md) 选人和效果均沿用比赛帧。恢复时清空旧移动输入，重设比赛时钟起点。
- 端到端验证使用临时端口。根目录 `npm run build` 完成后，在 `server` 目录执行 `node --import tsx test/party-e2e.mjs`。

### 11.1 趣味双选

- 至少两位在线真人时，首题在开局 9–14 秒之间抽取。服务器随机轮换受邀人，当局题目不重复。每次仅一名存活真人获得 `funPrompt`，可在 8 秒内通过 `poll` 提交选项 `0`、`1` 或 `null` 跳过。超时和跳过均无播报。
- 服务器从[题库](../server/src/funQuestions.ts)取出所选项对应的预写句子，只向其他玩家发送 `funAnswer`。屏幕上方显示高亮昵称和一句播报，持续 4 秒。客户端不传入播报文案。问答不暂停比赛、不影响体型、分数和道具。最后 10 秒不再出新题。
