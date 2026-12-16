# 对局记录离线平衡分析

只读 CLI：`server/src/analyzeBalance.ts`。不依赖额外包、不访问服务、不写文件，递归读取指定目录（含日期子目录）下的 `*.json.gz`，一次只解压与分析一局，用于对局后平衡分析。

## 运行与验证

```bash
# 文本报告
cd server && node --import tsx src/analyzeBalance.ts --dir /path/to/recordings

# 机器可读 JSON（完整字段与分母）
cd server && node --import tsx src/analyzeBalance.ts --dir /path/to/recordings --json

# 回归测试与类型检查
cd server && node --import tsx --test test/analyze-balance.test.ts
cd server && npm run typecheck
```

`--dir` 必填；支持 `--dir=路径`、`--json`、`--help`。

## 输入与容错

- 对局契约：每局 1 个 `.json.gz`，内容为 `v: 1` 的 JSON（`seats`、`samples`、`kills`、`respawns`、`games` 等字段；新版还包含 `seatEvents` 和可选顶层 `seatNames`，旧 v1 记录缺失 `seatEvents`、`seatNames` 或新增的 `rules` 字段时仍兼容读取）。新版 `seatNames` 必须是长度等于 `seats.length` 的字符串数组（按席位索引记录开局展示昵称，含补位 AI）；分析器仅校验该字段，不将其保留、输出或用于分组，CLI 文本与 JSON 聚合输出均不含昵称。
- 损坏的 gzip/JSON 或字段不符合契约的记录计入「损坏/无效」并跳过；`v` 为其他整数（例如 `v: 2`）计入「未支持版本」并跳过。
- 空目录、只有空日期目录的目录正常输出零报告。
- `samples`/`kills`/`respawns`/`games` 不要求按 tick 排序；分析时按需排序或按 tick 匹配，不依赖文件名顺序。
- 分组键为：`rules` 稳定序列化后的完整指纹/版本 + 原始 `seats[].human === true` 席位数 + 其余 AI 席位数。新版采集的 `rules` 还包含地图生成数值版本 `mapVersion` 和小游戏投放规则 `party`（`gameSlots`、`maxGameRounds`、`minGameTriggerGapTicks`、`gameTriggerCutoffTick`、`gameMarkerTtlTicks`），因此后续调整地图生成版本或小游戏投放时段/间隔/轮数/停留规则后会自然分到不同组；旧 v1 记录按其原有 `rules` 指纹独立成组并继续分析。这里的「原真人数」按 `seats[].human` 的首发身份计；原真人中途被 AI 接管或离线不改变分组，仍计入原真人数。为避免把中途接管的席位误当全程真人，报告在每组额外输出 `originalHumanTakeover`（完赛局口径）：`originalHumanSeats`、`aiControlledObserved`、`offlineObserved`、`noAiObserved`；观测依据为样本 `flags` bit1（AI 控制）/ bit2（离线），并兼容采集端席位扩展字段 `takeoverTick`/`aiControlled`/`disconnectTick`/`offline`（若存在）。各指标内部仍按自身口径排除 AI 控制/离线样本或复活观察窗。
- 报告中的压缩体积是该局 `.json.gz` 文件的实际字节数（有效记录汇总；分组内按有效记录汇总）。

## 完赛/中断口径

- 每局按 `reason` 计入 `finished` / `abandoned` / `shutdown`；中断数 = `abandoned + shutdown`。
- 以下所有表现指标只统计 `reason === 'finished'` 的对局；`abandoned` 与 `shutdown` 只计入对局数、压缩体积和文件统计，不混入完赛样本。

## 指标定义

### 真人封顶率与时间

- 分母为完赛局中的原始真人席位（`seats[].human === true`）。
- `capTick !== null` 记为封顶；封顶时间 = `capTick / hz` 秒，只统计封顶席位，输出 n、平均、p50、p90、最大。
- 未封顶席位数单独报告（`uncapped`），不把 `null` 当作 0 秒，也不进入封顶时间分布。AI 席位的 `capTick` 不计入真人指标。

### 领先者获胜率

- 检查点：赛程 50% 处（`floor(ticks * 0.5)`）与最后 30 秒起点（`max(0, ticks - 30 * hz)`）。
- 每个席位取该检查点 tick 及之前最近的一条 sample 的分数；任席位缺少可用 sample 时该局不计入（计入 `missingSamples`）。
- 领先者为全场最高分席位；并列最高分时不计入（计入 `ties`）。
- 最终胜者优先取 `rank === 1` 的唯一席位；若 rank 缺失则取唯一最高最终分；并列或无唯一胜者不计入（计入 `noWinner`）。
- 获胜率 = 领先者最终胜出的局数 / 有效局数（`eligible`）。

### 复活保护结束后 5 秒内再次被吞

- `ticks` 是已完成帧总数（有效帧号从 0 到 `ticks - 1`）。遍历完赛局 `respawns` 的每条 `[tick, seat, shieldUntil]`（`shieldUntil` 允许采集端的 0.1 帧精度），保护结束后的 5 秒观察窗为半开区间 `[shieldUntil, shieldUntil + 5 * hz)`。
- 观察窗完整要求 `ticks >= shieldUntil + 5 * hz`；否则计入 `excluded.insufficientWindow`。
- 再次被吞以 `kills` 为准：存在 `victimSeat === seat` 且击杀帧 `t ∈ [shieldUntil, shieldUntil + 5 * hz)` 的击杀即计入（左端包含、右端不包含）；窗口内无击杀且始终存活则不计入。
- 排除：非真人席位；观察窗内该席位 sample 出现 `flags` bit1（AI 控制）或 bit2（离线，按优先级分别计数）；观察窗内 `seatEvents` 出现掉线（code 1，即使随后在采样间已重连）或 AI 接管（code 3/4），按 AI 控制优先于离线计数；无击杀时，`shieldUntil` 之后 sample 显示非存活且无对应 `kills` 记录的异常数据（`anomalous`）。
- 时序：`seatEvents` 的 `tick` 为触发时最后一帧已完成帧号，表示该控制变化从下一帧起生效，可捕获两次采样之间的短时掉线/重连或接管；分析时按 tick 排序并重放控制状态（区间起点前已掉线/已接管的席位在区间内仍计为离线/AI 控制）。旧 v1 记录没有 `seatEvents` 时按空事件表处理，退回仅依据 `samples` 的判定。
- 若窗口内已发生再次被吞（击杀帧 `K`），则只检查到该次击杀为止的控制状态：`samples` 检查 `tick <= K`（含同帧样本），`seatEvents` 检查 `tick < K`（同 tick 事件在击杀帧完成后才生效，属于击杀之后）；击杀之后才出现的离线/AI 接管不会反过来排除已经成立的人类被吞事件。无击杀时 `samples` 检查 `tick < shieldUntil + 5 * hz`，`seatEvents` 检查在观察窗最后一帧前生效的事件（`tick < shieldUntil + 5 * hz - 1`，配合起点前状态重放）。
- 比率 = 再次被吞次数 / 有效真人复活次数（`eligible`）。报告同时保留总复活数、真人复活数、被吞数及各排除原因计数。

### 最后 30 秒无可吃楼活人采样占比

- 完赛局样本 tick 位于 `[max(0, ticks - 30 * hz), ticks]`。
- 仅统计原始真人席位且 `flags` bit0=存活、bit1=非 AI 控制、bit2=非离线的 sample。
- 分子为这些 sample 中 `edibleBuildings === 0` 的数量；占比 = 分子 / 有效 sample 数。

### tall 建筑吞食（`towerEats`）

- 完赛局席位字段 `towerEats` 按原始真人与 AI 分开：总吞食次数、每席平均、有 tall 建筑吞食的席位数及占比。`towerEats` 的真实含义是吞掉 `kind='tall'` 的建筑，包含普通 tall 建筑与重建塔，不含普通楼（`house`/`building`）与地标。

### 小游戏频次与分数流动

- 遍历完赛局 `games` 每条 `[tick, 游戏G编号, 各席分数变更数组]`。
- 频次：事件总数、涉及局数、每完赛局平均次数、每完赛分钟平均次数（完赛时长按 `ticks / hz` 求和）。
- 分数流动：单次事件绝对流动 = `Σ|delta|`；另给总绝对流动、每次平均绝对流动、正向流入总和、净变动总和、单席最大变动、非零参与席次，以及按游戏编号的事件数/平均绝对流动。

## 样本量与展示

- 文本报告在分母小于 20 时标注 `[样本少]`；JSON 始终包含各指标的分母、排除计数与有效局数（如 `eligible`、`samples`、`seats`），便于自行判断数据充分性。
- 采样为每 2 秒一条（及最终状态），因此 AI 接管/离线判定依赖窗口内已记录 sample；`flags` 位定义：bit0 存活、bit1 AI 控制、bit2 离线、bit3 加速、bit4 护盾。文本报告的「席位口径」行会明确提示分组包含中途被 AI 接管的原真人，并给出完赛席位中的接管/离线观测数量。
