# 多人对局平衡记录格式（v1）

服务端为每场**已开始游玩**的多人对局保存一份供事后平衡分析的 JSON 记录，磁盘上由持久层直接 gzip 为 `*.json.gz`（UTC 日期子目录，每局独立文件，不按玩家归档，也不产生跨局用户标识）。本文档是记录字段、单位、编码与生命周期约定的唯一格式说明；与采集实现 `server/src/balanceRecord.ts` 及接线 `server/src/server.ts` 对应。

- 记录版本：`v: 1`；参数变动时通过 `rules` 数值指纹区分，不改变既有字段含义；字段含义/列位置变化时提升 `v`。后续新增的 `rules` 字段（地图生成版本、小游戏投放规则）、`seatEvents` 与可选顶层 `seatNames` 均保持在 v1 内向后兼容，旧 v1 记录缺失这些字段仍可被分析器读取。
- 触发对象：仅多人权威 `Match`（房间进入 `playing` 并成功创建对局后）。大厅、倒计时、地图准备失败、单机模式均不记录。
- 每局恰好一份：正常结算、再来一局（新局独立一份）、所有真人离开/掉线删房、优雅停机未完成局；重复关闭/重复结束绝不重记。`seatNames` 也随每局各自快照一份，不跨局合并。
- 隐私：只有白名单字段、**局内席位索引**与顶层 `seatNames`（每席名称，供事后核对具体玩家表现）；`seatNames` 保存服务端开局最终展示昵称（含补位 AI，真人断线/重连/离房转 AI 后仍保留原名），不包含账号、设备/IP、房间码、matchId、playerId、重连 token、原始消息、小游戏题面/选择/答案文本、聊天或问答文本。昵称只出现在记录正文的顶层 `seatNames` 一处，不重复写入 `events`/`samples`/`rules`/席位对象等其他字段，不进入文件名、日志、`/healthz`、HTTP 响应及离线分析 CLI 文本/JSON 聚合输出，也不作为分析分组键。
- 存储形态：记录是可直接 `JSON.stringify` 的稀疏数字数组 JSON；避免每帧全量快照（采样 2 秒一次、事件/阶段聚合），由 `BalanceStore` 异步入队并 gzip 落盘，不阻塞 20Hz 主循环。

## 1. 顶层对象

固定键（严格白名单，顺序不保证）：

| 字段 | 类型 | 单位/说明 |
|---|---|---|
| `v` | number | 格式版本，当前恒为 `1` |
| `startedAt` | number | 对局开始时的 UTC 毫秒时间戳（`Date.now()`，整数；只用于文件日期/排序，不是玩家标识） |
| `reason` | string | `'finished'`：正常打满 2400 帧结算；`'abandoned'`：所有真人离开/掉线导致删房；`'shutdown'`：服务优雅关闭时该局尚未结束 |
| `ticks` | number | **已完成帧数**（`match.tick + 1`），范围 `0..2400`。正常结算恒为 `2400`；早退/停服为删房或停服前已推进的帧数 |
| `hz` | number | 帧率，恒为 `20`（每帧 50ms） |
| `seed` | number | 本局地图/规则种子（无符号 32 位整数） |
| `rules` | object | 数值参数指纹（见 §2） |
| `seats` | object[] | 按席位索引升序的席位汇总（见 §3） |
| `seatNames` | string[] | 可选扩展（新版记录恒有，旧 v1 可能缺失）：按 `seat.index`（0 起）一一映射的服务端开局最终展示昵称；每个席位含补位 AI 均收录，每局独立快照；不在其他字段重复出现，不进入分析输出或分组键（见 §3.1） |
| `samples` | number[][] | 稀疏数字行采样（见 §4） |
| `kills` | number[][] | 互吞事件行（见 §5） |
| `respawns` | number[][] | 复活事件行（见 §6） |
| `games` | array | 小游戏结算行（见 §7） |
| `spawns` | number[][] | 开局出生位置行（见 §8） |
| `seatEvents` | number[][] | 掉线/重连/AI 接管事件行（见 §9） |
| `pickups` | number[][] | 道具拾取事件行（见 §10） |
| `penalties` | number[][] | 惩罚道具施加事件行（见 §11） |
| `eatPhases` | number[][] | 按 10 秒阶段聚合的吞食数量与得分来源（见 §12） |
| `rebuildEvents` | number[][] | 重建地块的生成/消耗事件（见 §13） |
| `rebuildSummary` | object | 结算时刻重建系统数值摘要（见 §14） |
| `worldSamples` | number[][] | 采样时刻全图活跃建筑/小物数量（见 §15） |

### 时间与帧号约定

- 所有事件/采样行中的 `tick` 是 **0 基已完成帧号**（与 `Match.tick` / 网络事件 `tick` 一致，`0..2399`）。
- 正常对局最后一帧为 `2399`，`ticks = 2400`；`tick / 20`（或完成时刻 `(tick + 1) / 20`）为秒。
- 若一局 0 帧即被放弃/停服，`ticks = 0`，最终状态采样行按 `tick = 0` 写出初始状态。
- 暂停小游戏期间对局帧号不前进：暂停跨帧只产生一次小游戏结算行，其 `tick` 为暂停前最后一帧已完成帧号。
- 帧内事件（互吞、复活、道具、吞食）的 `tick` 为发生帧；帧初连接控制触发的 `seatEvents`/`penalties` 等使用触发时最后一帧已完成帧号（`max(0, match.tick)`）。

## 2. `rules` 数值参数指纹

`rules` 是固定结构的数值对象（全部为 number/数值数组，无玩家/对局信息），用于按版本区分移动、成长、AI、计分、重建、补给、小游戏投放和惩罚参数，并记录本局地图生成版本。分析时按完整 `rules` 指纹分组，并用其余字段判断规则版本是否同一套；不要跨 `rules` 差异直接混合曲线。地图生成版本或小游戏投放时段/间隔/轮数/截止/停留规则变化都会改变指纹，避免新旧规则混组；旧 v1 记录中缺失新增字段时仍按其原有 `rules` 指纹单独分组分析。

| 子对象 | 关键字段与单位 |
|---|---|
| 顶层 | `version`(=1), `mapVersion`（本局地图生成器数值版本，优先取 `layout.mapVersion`，缺省为当前 `MAPGEN_VERSION`；当前为 `3`）, `tickRate`(Hz), `frameCount`(=2400), `startRadius`、`maxRadius`（世界单位半径）, `eatRatio`（可吞尺寸倍率）, `holeEatRatio`（互吞半径倍率）, `respawnDelayFrames`、`protectFrames`（帧）, `respawnRadiusFactor`（倍率） |
| `move` | `baseSpeed`、`radiusSpeed`（世界单位/秒 及 每半径）、`minRadius`、`maxRadius`、`accel`、`decel`（单位/秒²）、`boostFactor`（倍率）、`stopDeadzone` |
| `growth` | `coef`、`power`、`diminishStart`（尺寸阈值）、`diminishPower`；联机调优 `smallBoostMax`、`smallBoostEndRadius`、`buildingGrowthFactor`、`highRadiusDecayStart`、`highRadiusDecayEnd`、`ordinaryHighRadiusMinFactor`、`towerGrowthMinSize` |
| `ai` | `speedBonus`、`radiusSpeed`、`thinkBase`、`thinkSpan`（帧）、`chaseWeight`、`accel` |
| `score` | `opponentEat`、`goldCrate`（分）、`comboWindowFrames`、`pickupRespawnFrames`（帧）、`goldPreviewFrame`、`goldSpawnFrame`（帧）、`pickupDuration.{magnet,boost,double}`（帧） |
| `rebuild` | `windowStartFraction`、`endBeforeSeconds`、`checkIntervalSeconds`、`maxCyclesBySeats`（2..8 席每址最多次数数组）、`farTierDistance`、`midTierDistance`（世界单位）、`farCooldownMin/Max`、`midCooldownMin/Max`（秒）、`activePerSeat`、`activeMin/Max`、`activeConsumeBonusMax`、`perCheckMin/Max`、`towerActiveFraction`、`towerPerCheckMax`、`minSpacing`、`holeSafeBase`、`holeSafePerRadius`、`holeSafeFootprintFactor` |
| `supply` | `maxPropSize`、`maxPropScore`、`intervalFrames`、`cooldownFrames`、`targetBaseFrac`、`targetSeatFrac`、`fullSeatBoost`、`wavePerSeat`、`maxWave`、`budgetBase`、`budgetPerSeat`、`fullBudgetBoost` |
| `party` | 小游戏投放规则：`gameSlots`（各投放时段 `[minTick, maxTick]`，帧）、`maxGameRounds`（每局最多触发轮数）、`minGameTriggerGapTicks`（两次触发最小间隔，帧）、`gameTriggerCutoffTick`（停止投放/触发帧）、`gameMarkerTtlTicks`（标记最长停留帧） |
| `penalties` | `P01/P02/P04/P07/P08/P09/P10`（持续帧数）、`p04SpeedFactor`、`p07ClearItems`、`p09DistancePerCandy`、`p09MaxCandies`、`p09CandyDurationFrames`、`p09CandyScore` |

## 3. `seats`（按 `seat` 升序的席位汇总）

座位顺序是开局按种子固定洗牌后的权威席位索引（0 起），对应本局所有数组/事件中的 `seat`。记录**不含**席位原始 `playerId`/颜色；展示昵称只按席位索引记录在顶层 `seatNames` 中，不写入 `seats` 行。

| 字段 | 类型 | 说明 |
|---|---|---|
| `seat` | number | 席位索引（0..席位总数-1） |
| `human` | boolean | 开局是否为真人席位（AI 补位为 `false`；真人被 AI 接管后仍为 `true`） |
| `score` | number | 记录时刻的最终分数（`finished` 即结算分；`abandoned`/`shutdown` 为当时分数） |
| `rank` | number \| null | 仅 `finished` 时为结算名次（并列同名次，`1 + 分数更高席位数`）；未结束为 `null` |
| `kills` | number | 吞掉其他洞的次数（对应 `kills` 行数/`opponentsEaten`） |
| `deaths` | number | 被吞次数（对应 `kills` 中作为 victim 的次数） |
| `capTick` | number \| null | 首次达到最大半径 `maxRadius`（容差 1e-6）的帧号；未达到为 `null` |
| `towerEats` | number | 吞掉 **`kind='tall'` 建筑**的数量：包含普通 tall 建筑与重建塔（`renewal_tower`）；**不含**普通楼（`house`/`building`）与地标 |
| `buildingEats` | number | 吞掉**普通楼**（`kind='house'|'building'`，含重建楼 terrace）的数量 |
| `landmarkEats` | number | 吞掉地标（`kind='landmark'`）的数量（扩展字段，地标单列，不混入 `towerEats`） |
| `smallEats` | number | 吞掉非楼非金箱小件（`ped`/`prop`/`tree`/`car` 等）的数量（扩展） |
| `goldCrates` | number | 吃掉的金箱数量（扩展） |
| `rebuiltEats` | number | 其中属于重建体（重建楼/重建塔）的吞食数量（扩展，为 `buildingEats+towerEats` 的子集） |
| `respawnCount` | number | 复活次数（扩展，对应 `respawns` 行数） |
| `firstTicks` | (number\|null)[] | 首次达到半径门槛的帧数组，顺序 `[1.45, 2.35, 3.30, 4.10, 5.45]`；未达到为 `null`（扩展） |
| `spawnX10` / `spawnZ10` | number | 开局出生坐标 ×10 四舍五入为整数（扩展） |
| `takeoverTick` | number \| null | 首次被 AI 接管的帧号；未接管为 `null`（扩展） |
| `disconnectTick` | number \| null | 首次掉线开始的帧号；未掉线为 `null`（扩展） |
| `aiControlled` / `offline` | boolean | 记录时刻是否处于 AI 控制 / 掉线等待重连状态（扩展） |

恒等式：`buildingEats + towerEats + landmarkEats == MatchSeat.buildingsEaten`（普通楼 + tall 建筑 + 地标）；`rebuiltEats <= buildingEats + towerEats`。

### 3.1 `seatNames`（可选顶层昵称映射）

- 类型为字符串数组，长度恒等于 `seats.length`；下标即 `seat.index`（0 起），值等于开局时服务端对局最终展示昵称（已经过昵称清洗：移除控制/不可见字符、折叠首尾与连续空白，保留中文、全角字符与可见 emoji）。
- 每个席位都收录，包括 AI 补位席位的最终展示昵称（若补位名与真人冲突，按服务端避让后的展示名记录）。
- 在采集器创建（开局）时快照；真人之后掉线、重连或主动离房/超时被 AI 接管，仍保持开局原名；再来一局重新创建采集器并生成独立快照。
- `finished`、`abandoned`、`shutdown` 三种记录都带该字段；旧版 v1 记录没有该字段时分析器照常读取。昵称不写入 `samples`/`kills`/`rules`/`seats` 等其他字段，也不作为分析分组键或 CLI 输出内容。

## 4. `samples`（紧凑采样行）

每完成 40 帧（2 秒）追加每个席位一行，并在记录结束时追加最终状态（若最终帧恰好已有周期采样，则覆盖同帧行，不产生重复 tick）。固定前 8 列后为累计扩展列，所有数值为 JSON number（无 `NaN`/`Infinity`）：

```
[tick, seat, x10, z10, r100, score, flags, edibleBuildings,
 kills, deaths, buildingEats, towerEats, landmarkEats, smallEats, goldCrates, rebuiltEats]
```

| 下标 | 名称 | 单位/含义 |
|---|---|---|
| 0 | `tick` | 采样帧号（0 基） |
| 1 | `seat` | 席位索引 |
| 2 / 3 | `x10` / `z10` | 世界坐标 ×10 四舍五入整数 |
| 4 | `r100` | 洞半径 ×100 四舍五入整数 |
| 5 | `score` | 当前分数 |
| 6 | `flags` | 位掩码：bit0 `alive`，bit1 `aiControlled`，bit2 `offline`，bit3 `boost`（加速生效），bit4 `shield`（护盾生效） |
| 7 | `edibleBuildings` | 当前全图该席**存活时**可吞的活跃楼数量：`kind in {house,building,tall,landmark}`（含重建体）且 `size <= r * eatRatio`；死亡时为 0；不排除临时 P07 惩罚影响 |
| 8 | `kills` | 累计互吞击杀数（= `kills` 事件累计） |
| 9 | `deaths` | 累计被吞次数 |
| 10 | `buildingEats` | 累计普通楼吞食（同 §3） |
| 11 | `towerEats` | 累计 tall 建筑吞食（同 §3，含普通 tall 与重建塔，不含地标） |
| 12 | `landmarkEats` | 累计地标吞食 |
| 13 | `smallEats` | 累计小件吞食 |
| 14 | `goldCrates` | 累计金箱数 |
| 15 | `rebuiltEats` | 累计重建体吞食 |

记录内同一 `tick` 的席位行连续且按 `seat` 升序。正常满局为 60 个采样时刻 × 席位数；中途结束会多一个最终时刻（若与周期重合则替换）。

## 5. `kills`

每个互吞事件一行（按发生顺序）：

```
[tick, killerSeat, victimSeat, killerR100, victimR100]
```

- `tick`：互吞发生的 0 基帧号。
- `killerSeat` / `victimSeat`：局内席位索引（无 playerId）。
- `killerR100` / `victimR100`：本帧判定快照半径（吃楼/成长之前）乘 100 四舍五入；与 `Match` 互吞判定所用的帧初半径一致。被吞者不扣分，吞者固定获得 `rules.score.opponentEat` 分。
- 每行同时计入 `seats[killer].kills` 与 `seats[victim].deaths`；不重复计分（同一事件只来自 `holeEat`，不额外从 `playerDeath` 再记）。

## 6. `respawns`

每次复活一行：

```
[tick, seat, shieldUntil, x10, z10, r100]
```

- `tick`：复活生效帧号（被吞帧 + `respawnDelayFrames`）。
- `shieldUntil`：护盾 exclusive 截止帧（`tick < shieldUntil` 时受保护）。
- `x10`/`z10`/`r100`：复活后位置 ×10、半径 ×100 四舍五入。复活可能使用小游戏暂存的 `pendingPartyRespawnR`。
- 复活后连续吃楼/再次被吞可由 `respawns`、`samples` 与 `kills` 对齐观察（复活连吃）。

## 7. `games`（小游戏结算）

每个小游戏轮次一行：

```
[tick, gameId, deltas, cancelledFlag]
```

- `tick`：该轮开始/暂停时最后一帧已完成帧号（0 基帧号）；暂停跨多个真实时间帧只记一次。
- `gameId`：`'G01'..'G09'|'G11'|'G12'` 等固定编号字符串（不含题目标题、prompt、选项、作答选择或答案文本）。
- `deltas`：长度等于席位数的数字数组，按席位索引顺序记录本轮实际分数变化（由 `applyPartyResults` 结算；转分总和为 0，可为负）；与 `eatPhases` 的 `partyPoints` 对应且只累计一次。
- `cancelledFlag`：`1` 表示观察到轮次因取消（如参与人数不足/掉线）无转分结束（`deltas` 全 0）；`0` 表示正常结算或未观察到取消标记。无论取消还是正常结算，同一 `gameId` 在 `games` 中**恰好出现一次**；结算展示期间的后续暂停帧不会重复记录。未结算即因删房/停服中止的轮次不写入 `games`。

## 8. `spawns`

按席位顺序的开局出生位置（记录创建时快照）：

```
[seat, x10, z10]
```

`x10`/`z10` 为出生坐标 ×10 四舍五入整数，与 `seats[].spawnX10/spawnZ10` 一致。

## 9. `seatEvents`

椅子连接/控制权变化一行（按时间顺序）：

```
[tick, seat, code]
```

| code | 含义 |
|---|---|
| 1 | 掉线开始（进入离线等待重连） |
| 2 | 重连恢复控制（离线窗口内，未交给 AI） |
| 3 | 掉线超过重连窗口，AI 接管（超时） |
| 4 | 主动离房/其他 AI 接管（未经历离线等待） |

`tick` 为触发时最后一帧已完成帧号；该控制变化从下一帧起生效（例如击杀帧 `K` 之后才发生的掉线事件 `tick` 可为 `K`，不属于击杀帧当时的控制状态）。事件可在两次 2 秒采样之间发生。`seats[].takeoverTick` / `disconnectTick` 为对应首次事件帧。分析端判断复活观察窗内控制权时同时参考 `samples` 与这些事件，以覆盖采样间隔内的短时掉线/接管。

## 10. `pickups`

道具拾取一行：

```
[tick, seat, typeCode]
```

`tick` 为拾取发生帧（道具从下一帧起生效，持续帧数见 `rules.score.pickupDuration`）；`typeCode`：`1=magnet`，`2=boost`，`3=double`。加速生效还会体现为采样行 `flags` bit3，双倍/磁铁虽不在 flags 中，可由本数组及 `eatPhases` 倍率反推。

## 11. `penalties`

已受理并实际施加的惩罚道具一行：

```
[tick, targetSeat, ownerSeat, penaltyCode]
```

`tick` 为施加时最后一帧已完成帧号；`targetSeat` 为受影响席位，`ownerSeat` 为持有者席位；`penaltyCode` 固定映射：

| code | 惩罚 |
|---|---|
| 1 | P01 视野变暗 |
| 2 | P02 定身 |
| 3 | P04 糖浆路面 |
| 4 | P07 消化不良 |
| 5 | P08 迷雾导航 |
| 6 | P09 尾巴漏糖 |
| 7 | P10 纸箱伪装 |

取消选择（target 为 null）或非法目标（未产生效果）不记录；持续帧数见 `rules.penalties`。P09 漏糖被其他真人吃掉产生的 +5 分不单独发网络事件，会计入 `eatPhases` 的 `otherPoints` 残差并参与总分核对。

## 12. `eatPhases`（分阶段吞食与得分来源）

每 10 秒一个阶段（`phase = floor(rowTick / 200)`，200 帧 = 10 秒），只输出有非零计数或得分的 `(phase, seat)` 行，按 `phase` 升序再按 `seat` 升序：

```
[phase, seat,
 smallCount, buildingCount, towerCount, landmarkCount, goldCount, rebuiltCount,
 smallPoints, buildingPoints, towerPoints, landmarkPoints, goldPoints, rebuiltPoints,
 opponentPoints, partyPoints, otherPoints]
```

计数（互斥分类，按吞食事件 `eat`）：
- `smallCount`：非楼非金箱小件（`ped`/`prop`/`tree`/`car` 等）。
- `buildingCount`：原始普通楼（`house`/`building`，非重建体）。
- `towerCount`：原始 tall 建筑（`kind='tall'`，含普通 tall，非重建体）。
- `landmarkCount`：原始地标（`kind='landmark'`）。
- `goldCount`：金箱（`kind='gold'`）。
- `rebuiltCount`：重建体（重建楼 terrace 或重建塔 tower，含被吞事件）。

得分（实际计入分数的分值，含连击/双倍倍率；金箱固定分不受倍率）：
- `smallPoints` / `buildingPoints` / `towerPoints` / `landmarkPoints` / `goldPoints` / `rebuiltPoints`：对应吞食事件的 `points`。
- `opponentPoints`：互吞 `holeEat` 获得分。
- `partyPoints`：小游戏实际转分（即 `games[].deltas` 的逐席累计，可为负）。
- `otherPoints`：逐帧分数变化减去本帧已归类来源后的残差（主要为 P09 糖果 +5 分；无残差时该行省略）。

核对恒等式（初始分为 0）：对每个席位，所有阶段行的 `smallPoints+buildingPoints+towerPoints+landmarkPoints+goldPoints+rebuiltPoints+opponentPoints+partyPoints+otherPoints` 之和等于 `seats[].score`。同一来源不会重复计分（事件点与阶段聚合均为单次消费）。

## 13. `rebuildEvents` 与 `rebuildSummary`

`rebuildEvents` 每个重建相关事件一行，带紧凑地块编号以串起“原楼被吞 → 远处重建生成 → 绕回吞食重建体”：

```
[tick, kindCode, actionCode, seat, lot]
```

| 字段 | 取值 |
|---|---|
| `kindCode` | `0` 原楼址/原塔址（普通 `house`/`building`/`tall`）；`1` 重建楼（`renewal_terrace`，kind=`building`）；`2` 重建塔（`renewal_tower`，kind=`tall`） |
| `actionCode` | `1` 原建筑被吞（仅 `house`/`building`/`tall`，地标不重建不记）；`2` 重建体生成激活（`seat=-1`）；`3` 重建体被吞（`seat` 为吞食者） |
| `seat` | 吞食该实体的席位索引；`actionCode=2` 时为 `-1` |
| `lot` | 该局布局中重建地块的紧凑编号（`0..N-1`，按布局重建定义顺序分配；原楼与其重建体共用同一 `lot`）；无对应重建地块（例如自定义地图/地标）为 `-1` |

`rebuildSummary` 为记录结束时 `RebuildingSystem.stats` 的数值摘要快照：`slots`、`terraceSlots`、`towerSlots`、`eatenSources`、`consumedTotal`、`rebuiltTotal`、`activeRebuilt`、`terraceRebuiltTotal`、`towerRebuiltTotal`、`pendingReady`、`maxCyclesPerSlot`、`maxActive`、`maxPerCheck`、`towerActiveCap`；始终为上述 14 个数值键（`getRebuildStats` 只读快照）。

## 14. `worldSamples`

在 `samples` 相同的采样时刻（每 40 帧及最终状态）每个时刻一行，记录全图活跃实体数，用于观察末期缺楼：

```
[tick, buildingsActive, rebuildsActive, towersActive, landmarksActive, smallsActive]
```

- `buildingsActive`：全图活跃城市建筑数（`house`/`building`/`tall`/`landmark`，含重建体）。
- `rebuildsActive`：其中活跃重建体数量。
- `towersActive`：其中活跃 tall 建筑（`kind='tall'`，含普通 tall 与重建塔）。
- `landmarksActive`：其中活跃地标（`landmark`）。
- `smallsActive`：活跃小件（`ped`/`prop`/`tree`/`car`）数量；不含金箱/未激活重建定义。

## 15. 生命周期与服务端接线

- 开局：`GameServer.startMatch` 仅在房间进入 `playing`、`Match` 成功创建后创建采集器（记录 `startedAt = Date.now()`、初始席位/出生点/规则指纹）；关闭记录（`balanceRecordDir = null`）时不创建采集器、不产生逐帧 hook 工作、不调用 `save()`。
- 正常结算：第 2399 帧 `step.ended` 后以 `reason='finished'` 生成不可变记录并异步入队；随后房间的 `balance` 清空，后续 `deleteRoom`/`close()`/`rematch` 不会重记。
- 早退/掉线：`processFrame` 内所有真人主动离开或全员掉线超过重连窗口（AI 接管后无人关注）触发 `deleteRoom`，若仍为 `playing` 则 `reason='abandoned'` 并写出当时已完成的帧与最终状态。
- 优雅停机：`GameServer.close()` 先对所有 `playing` 房间以 `reason='shutdown'` 收尾，再 `await balanceStore.close()` 排空写入队列；重复调用 `close()` 不重记。
- 再来一局：`rematch` 回大厅后下一次 `startMatch` 创建新采集器和独立文件；两局 `.json.gz` 文件互不影响（文件名为持久层生成的时间戳+随机短 ID，不含房间码/昵称/matchId）。
- 观测旁路：采集只在内存做轻量事件消费（每 2 秒才做一次全图采样/可吞楼计数），不修改 `Match` 状态/时钟/RNG。任何采集异常都被服务端捕获隔离，按服务进程最多 3 条固定阶段告警（`[black-hole-multiplayer] balance record failed stage=hook|init|finalize|store-close|penalty-hook`，不含异常消息/堆栈/玩家信息）；关闭记录时无采集器开销。
- 隐私自检：顶层键严格为 §1 白名单；`seatNames` 之外的字符串值只允许 `reason` 枚举与小游戏编号 `Gxx`，`seatNames` 内仅允许每席开局展示昵称字符串，其余均为 number/boolean/null；文件名、日志、`/healthz`、HTTP 响应与离线分析 CLI 文本/JSON 聚合输出均不包含昵称；除 `seatNames` 的局内展示名外无跨局/跨玩家标识，昵称也不用于分组或关联多局。旧 v1 记录可缺失 `seatNames`，分析器按空兼容。

## 16. 快速校验示例

```bash
gzip -dc /path/to/records/YYYY-MM-DD/<startedAt>-<id>.json.gz | jq '{
  v, reason, ticks, hz, seed,
  seatNames,
  seats: [.seats[] | {seat, human, score, rank, kills, deaths, capTick, towerEats, buildingEats, landmarkEats}],
  samples: (.samples | length),
  kills: (.kills | length),
  games: .games
}'
```

一致性建议：`ticks == 2400` 当且仅当 `reason == 'finished'` 且打满全程（正常对局）；`samples` 行数 = `worldSamples` 数 × 席位数（最终帧与周期采样同 tick 时已合并）；每个席位 `eatPhases` 得分列之和 = `seats[].score`；同一重建地块 `sourceEaten`、`spawned`、`rebuiltEaten` 共享 `lot`；同一个 `games[].gameId` 不重复出现。
