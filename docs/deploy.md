# 黑洞大冒险 · 好友对战服务部署指南（NAS / 单容器生产）

本文面向在 NAS、虚拟机或单台服务器上部署好友对战服务（`server/`）。协议与联调见 [network.md](network.md)，玩法边界见 [multiplayer.md](multiplayer.md)。

> 部署形态：**单进程、单容器、内存房间**。同一个 Node 进程在 `8080` 上同源提供静态前端 `dist/`、`/healthz` 与 `/ws`；房间状态只在进程内存，多人对局的精简平衡记录默认**持久化到本地磁盘**（每局一个 gzip JSON，历史不自动删除）。不依赖数据库、Redis 或外部服务，不需要登录。公网访问必须由反向代理提供 HTTPS/WSS。

---

## 1. 方案 A：NAS 直接运行 Node（推荐给已装 Node 22 的 NAS）

```sh
# 1) 在构建机/项目目录构建前端（生成 dist/）
npm ci
npm run build

# 2) 只安装服务端依赖并启动（生产不需要根目录 node_modules）
cd server
npm ci --omit=dev
PORT=8080 HOST=0.0.0.0 DIST_DIR=../dist npm start
# 等价于：node --import tsx src/index.ts
curl -fsS http://127.0.0.1:8080/healthz
```

- 需要用 NAS 的进程管理器（systemd、DSM 任务计划、Unraid User Scripts 等）常驻 `node --import tsx src/index.ts`，工作目录为 `server/`（或设置 `DIST_DIR` 为绝对路径）。
- 平衡记录默认写入运行用户 home 下的 `~/.black-hole-game/balance-records`（目录 `700`、文件 `600`，仅服务账号可读写）；可用 `BALANCE_RECORD_DIR=/绝对路径` 改到独立数据盘，`BALANCE_RECORD_DIR=off` 显式关闭。该进程管理账号必须对目标目录/父目录有可写权限，且**不能**配置到 `dist/`、`public/`、`client/`、`src/` 等公开/静态目录或项目根目录（服务启动时会拒绝并报错）。
- 仅需暴露一个端口（默认 8080）。前面可放 NAS 反向代理（Nginx / Caddy / Synology 反向代理 / Nginx Proxy Manager）做 TLS/WSS。
- 升级：拉取新代码 → `npm ci && npm run build` → `cd server && npm ci --omit=dev` → 重启服务。重启会丢失进行中的内存房间（客户端重连会收到 `ROOM_NOT_FOUND`/连接关闭，应提示房间已结束并回大厅重建）。
- 不需要安装 `typescript` 做生产运行（`tsx` 在 `dependencies` 中，负责直接运行 TS 源码）；`npm run typecheck` 才需要 devDependencies。

### 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `8080` | HTTP/WS 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址；仅本机反代可设 `127.0.0.1` |
| `DIST_DIR` | `<cwd>/dist` | 前端静态目录（`server/` 下启动时建议设为 `../dist` 或绝对路径） |
| `MAX_ROOMS` | `200` | 同时存在房间上限；超出返回 `ROOM_LIMIT` |
| `MAX_CONNECTIONS` | `1000` | 同时 WS 连接上限；升级时 503 |
| `MAX_PAYLOAD_BYTES` | `8192` | 单条 WS 消息上限（字节），超限由 ws 关闭 1009 |
| `HEARTBEAT_INTERVAL_MS` | `15000` | WS 原生 ping 间隔；`0` 关闭（仅测试用） |
| `BACKPRESSURE_SOFT_BYTES` | `262144` | 连接发送缓冲超过此值跳过差量并等待全量重同步 |
| `BACKPRESSURE_HARD_BYTES` | `2097152` | 超过此值断开慢客户端（走正常掉线/AI 接管） |
| `ENDED_TTL_MS` | `600000` | 终局房间最长保留（10 分钟，即使有人在线） |
| `LOBBY_IDLE_TTL_MS` | `1800000` | 大厅空闲回收（30 分钟） |
| `LOBBY_RECONNECT_HOST_MS` | `180000` | 开局前房主掉线保留席位与原房主权限（3 分钟） |
| `LOBBY_RECONNECT_MEMBER_MS` | `30000` | 开局前普通成员掉线短时重连窗口（30 秒） |
| `BALANCE_RECORD_DIR` | `~/.black-hole-game/balance-records` | 多人平衡记录目录；容器镜像内默认为 `/data/balance-records`。设为绝对/相对私有路径可修改，`off` 关闭记录；禁止指向 `distDir`/公开静态/git 目录或项目根目录 |

固定规则常量（20Hz、3 秒倒计时、1700/1800 金箱、300 帧重连窗口、道具时长等）在 `shared/protocol.ts` 的 `NET_RULES` 中，客户端与服务端共享，不通过环境变量修改。

---

## 2. 方案 B：Docker / Compose（单容器）

[`Dockerfile`](../Dockerfile) 为多阶段构建：

1. `web` 阶段：复制 `package.json/package-lock.json`、`index.html`、`vite.config.ts`、`tsconfig.json`、`src/`、`client/`（好友大厅/联机会话模块）、`shared/`，执行 `npm ci` + `npm run build` 生成 `dist/`（好友对战前端会 import `shared/protocol.ts` 与 `client/`）。
2. `runtime` 阶段：基于 `node:22-alpine`，只安装 `server/` 生产依赖，复制 `server/src`、`shared/`、`src/game/sim/`（服务端复用的纯数据地图/常量/按种子地图生成器 `mapgen.ts`）与 `dist/`；预创建 `/data/balance-records` 并 `chown node:node`、`chmod 700`，设置 `BALANCE_RECORD_DIR=/data/balance-records`；以 `node` 非 root 用户运行 `node --import tsx src/index.ts`，`EXPOSE 8080`，带 `/healthz` 健康检查。`.dockerignore` 排除了 `node_modules`、`.git`、`tests/`、`docs/`、`.black-hole-game`、`balance-records` 等，镜像只含运行所需文件且不会带入宿主记录。

```sh
# 构建并启动
docker compose up -d --build
curl -fsS http://127.0.0.1:8080/healthz
docker compose ps
docker compose logs -f --tail 50 game
docker compose down          # 停止并移除容器；命名卷 balance-records 保留
# docker compose down -v     # 慎用：会连命名卷一起删除（包括全部历史平衡记录）
```

`compose.yaml` 只含一个 `game` 服务：`ports: ["8080:8080"]`、`restart: unless-stopped`、`init: true`（正确转发 SIGTERM）、`stop_grace_period: 10s`、内置 `wget /healthz` 健康检查；设置 `BALANCE_RECORD_DIR=/data/balance-records`，并把命名卷 `balance-records` 挂载到 `/data/balance-records`。房间状态仍只在内存（重启会丢进行中房间），但普通容器重建/删除/升级不会清掉平衡记录；`docker compose down -v` 或手动删除该卷才会清除历史。镜像内挂载点已归 `node` 用户所有，新命名卷初始化后非 root 进程即可写入；若自行改用宿主机 bind mount 或预建 root 属主的卷，请先 `chown -R 1000:1000 <宿主目录/卷>`（Alpine `node` 用户 uid/gid 为 1000）。

- 若 NAS 无法访问 Docker Hub，可先在有网机器/本机 `docker pull node:22-alpine` 再导入；或直接使用 NAS 已有 `node:22-alpine` 镜像离线构建：`DOCKER_BUILDKIT=1 docker build --pull=false -t black-hole-game:local .`（`Dockerfile` 不依赖 `# syntax` 远程前端指令）。
- 构建阶段会执行 `npm ci`，需要能访问 npm registry；离线环境可在构建前准备 npm 缓存/私有镜像源，或改为在构建机生成 `dist/` 与 `server/node_modules` 后制作镜像。
- 单容器内不需要也不允许多副本共享房间：**不要**直接 `docker compose up --scale game=2` 暴露同一端口；当前无跨实例房间路由/共享状态。

### 平衡记录的目录、读取、备份与容量监控

记录布局（两种部署路径一致）：`<BALANCE_RECORD_DIR>/YYYY-MM-DD/<startedAt毫秒>-<8位随机短ID>.json.gz`，日期按 UTC 划分；文件名不含房间码、昵称或会话标识，内部为 `v:1`、`startedAt` 等字段的 GZip JSON。记录正文含可选顶层 `seatNames` 字符串数组（按 0 起席位索引记录本局开局最终展示昵称，含补位 AI，每局一份，供离线核对），该字段只保存在记录正文中；服务日志、`/healthz`、HTTP 响应及离线分析 CLI 文本/JSON 聚合输出均不暴露昵称，昵称也不作为分组键。备份文件因此包含昵称信息，请按与记录同级的隐私要求保管和限制访问。写入使用临时文件 + 原子重命名，便于读取时忽略以 `.tmp` 结尾的临时文件；**每局保留，不静默丢弃，也不自动清理历史**。

- 直接启动路径：默认 `~/.black-hole-game/balance-records`（或 `BALANCE_RECORD_DIR` 指定路径）。确保运行进程的用户拥有该目录，查看/读取示例：
  ```sh
  du -sh ~/.black-hole-game/balance-records
  find ~/.black-hole-game/balance-records -name '*.json.gz' | wc -l
  find ~/.black-hole-game/balance-records -name '*.json.gz' | sort | tail -n 5
  gzip -dc ~/.black-hole-game/balance-records/2026-12-16/1765900000000-AbCdEf12.json.gz | head -c 2000
  ```
- 容器部署路径：命名卷内的 `/data/balance-records`。查看/读取示例：
  ```sh
  docker compose exec game sh -c 'du -sh /data/balance-records; find /data/balance-records -name "*.json.gz" | wc -l'
  docker compose exec game sh -c 'find /data/balance-records -name "*.json.gz" | sort | tail -n 5'
  docker compose exec game sh -c 'gzip -dc /data/balance-records/2026-12-16/<时间戳>-<ID>.json.gz | head -c 2000'
  ```
- 备份示例（只读挂载卷，避免复制到一半的临时文件；备份归档请保存在容器/卷之外）：
  ```sh
  mkdir -p backups
  docker run --rm -v "$(basename "$PWD")_balance-records:/data:ro" -v "$PWD/backups":/backup alpine \
    sh -c 'tar czf /backup/balance-records-$(date +%Y%m%d-%H%M%S).tar.gz -C /data .'
  # 恢复前先停止服务：docker compose stop game
  # docker run --rm -v "$(basename "$PWD")_balance-records:/data" -v "$PWD/backups":/backup:ro alpine \
  #   sh -c 'tar xzf /backup/<归档文件名>.tar.gz -C /data'
  # 非默认 compose 项目名时，先用 docker volume ls 或 docker compose config 确认实际卷名
  ```
  直接启动路径可直接用 `tar czf backups/balance-records-$(date +%Y%m%d).tar.gz -C ~/.black-hole-game balance-records`，或 `rsync -a` 到备份盘。
- 权限：目录 `700`、文件 `600`；服务进程用户需对根目录及日期子目录有读写/创建权限。容器使用 `node`（uid 1000），不要把记录目录设为 `dist/` 或任何静态公开路径；若告警写失败，先检查属主、磁盘空间与只读挂载。
- 容量与隐私监控：记录不会自动轮转删除，容量随对局数持续增长（新增 `seatNames` 会带来少量每局增量，可参考 `server/test/balance-live.mjs` 的 2/4/8 人真实完赛样本报告）。记录正文含玩家展示昵称，目录权限须保持 `700`/文件 `600`，备份与导出按敏感数据管理；离线分析命令只读且其文本/JSON 输出不含昵称。建议监控 `df -h <记录目录所在挂载点>` 或 `docker system df -v` / `du -sh /data/balance-records`，按阈值告警，并把备份移到其他磁盘或人工归档后再按保留策略处理；不要删除运行中服务正在写入的卷。写失败或内部写队列积压时，服务日志会输出以 `[balance-store]` 开头的告警（仅含错误码/计数，不含记录内容或玩家标识）；对局仍会继续，但相关记录可能缺失，需及时处理磁盘/权限。`close`/SIGTERM 优雅关闭时会等待已入队记录排空尝试落盘（`stop_grace_period: 10s`）。

---

## 3. 反向代理、WSS 与持久连接注意点

浏览器必须连接同源 `wss://<你的域名>/ws`，页面与 API 同源；代理需把 `/ws` 升级到容器/Node 的 8080。

### Nginx 示例

```nginx
server {
  listen 443 ssl http2;
  server_name game.example.com;
  ssl_certificate     /etc/ssl/fullchain.pem;
  ssl_certificate_key /etc/ssl/privkey.pem;

  # 可选：限制请求体（WS 消息本身 ≤ 8KB）
  client_max_body_size 1m;

  location /ws {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 120s;   # 必须大于心跳间隔(15s)*2，建议 120s；否则代理会在空闲时断开 WS
    proxy_send_timeout 120s;
    proxy_buffering off;       # 避免代理缓冲小帧，降低实时差量延迟
  }

  location /healthz {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header Host $host;
    access_log off;
  }

  location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}

# 80 端口跳转与 443 的 server 必须是同级（不能嵌套在 443 的 server 内）
server {
  listen 80;
  server_name game.example.com;
  return 301 https://$host$request_uri;
}
```

### Caddy 示例

```caddy
game.example.com {
  reverse_proxy 127.0.0.1:8080
}
```

Caddy 自动处理 WebSocket 升级与证书；如设置超时，确保读超时大于 2 倍心跳（15s）。

### 持久连接/代理要点

- **必须转发 Upgrade/Connection 头**（Nginx 用 `proxy_http_version 1.1` + 两个 `proxy_set_header`）；漏掉会导致握手 400/426 或连接立刻断开。
- **空闲超时**：生产服务端每 15 秒发 WS ping，浏览器自动回 pong；反代 `proxy_read_timeout` 至少 60–120 秒，不能小于 30 秒，否则看着“没消息”的 WebSocket 会在对局间/大厅被代理静默掐断（触发 15 秒重连窗口与 AI 接管）。
- **不要开启响应压缩/缓冲大块聚合**（Nginx `proxy_buffering off`）；WS 帧本身无需压缩（服务端已禁用 `perMessageDeflate`）。
- **TLS 终止在代理**：容器只提供 HTTP/WS `8080`，不要把 8080 直接暴露公网；公网只开 443（80 跳转）。
- **单实例/会话粘滞**：房间状态只在进程内存；单容器单副本无需粘滞。如未来做多副本，必须做房间级路由/粘滞或外置状态，否则重连会落到没有该房间的实例。
- **DoH/WebSocket 代理**：Cloudflare 等 CDN 代理需开启 WebSocket 支持并注意 100 秒空闲超时（心跳 15s 通常足够）；不要在代理层改写 JSON 或缓冲。
- **请求体/消息大小**：单条消息上限 8KB；反代 `client_max_body_size` 不要小于 16KB，避免误拦截握手（握手本身很小）。
- **时钟**：服务端只用自身单调时钟；不需要 NTP 精确同步（仅日志时间可选）。

---

## 4. 运行时行为与运维

- **启动日志**：仅一行 `[black-hole-multiplayer] listening on http://0.0.0.0:8080 (ws path /ws, dist ...)`；不会打印 token/昵称/重连信息。收到 SIGINT/SIGTERM 时优雅关闭（关闭 WS/HTTP、清理定时器并排空平衡记录写入队列）并退出 0。若 `BALANCE_RECORD_DIR` 指向公开/静态路径等非法位置，进程会在启动时直接拒绝并报错，不会静默降级到公开目录。
- **健康检查**：`GET /healthz` 返回 `{ok:true, service, protocolVersion, rooms, roomsByPhase, connections, uptimeSec}`；只读、无凭据、`Cache-Control: no-store`。Compose 健康检查使用 `wget -q -O /dev/null http://127.0.0.1:8080/healthz`。
- **资源估算**：单房空载可忽略；真实种子城市 + 行人状态同步下，满 8 真人房每局出站约 121 MB/120s（约 8.0 Mbps，每客户端均值 ~1.0 Mbps），详见 [network.md §10.1](network.md)。Node 单进程 0.37ms/帧引擎耗时（50ms 预算）。实际可承载房间数取决于目标机器的 CPU、内存与上行带宽，**尚未在具体 NAS 上做满载实测**；请先用下方 `deploy-smoke.mjs` 在目标机器上跑短测与 8 客户端长测，再按实测结果调整 `MAX_ROOMS/MAX_CONNECTIONS`（默认上限 200 房/1000 连接）。
- **房间回收**：大厅无人立即回收；声明 `lobbyReconnect` 能力的房主掉线保留席位与房主权限 3 分钟、普通成员 30 秒，超时清理后转交房主或回收空房；对局中全员离线保留剩余 15 秒重连窗口，全部过期即回收；终局后全员离线保留 15 秒供重连查看成绩，在线终局房间最长保留 10 分钟；大厅空闲 30 分钟回收。进程重启/容器重建会丢失所有内存房间（预期行为）。
- **时钟与追帧**：单调时钟 20Hz 推进；进程短暂卡顿后每次回调最多补 8 帧，不跳帧；若机器持续过载导致帧积压，房间仍在之后尽快追上到 2399 帧，不会出现帧 2400。
- **慢客户端**：服务端跳过差量等待全量重同步，超过 2MB 发送缓冲直接断开；NAS 上行带宽很小时只会影响该慢客户端，不阻塞同房其他人。
- **安全边界**：无账号体系，房间码即邀请；六位码空间较小，若公网担心被扫描可在外层反代增加连接/创建频率限制或仅在内网/VPN 使用；当前服务端已有限制：每连接消息 30/s、输入 20/s、单连接消息 ≤8KB、每房 8 真人、总连接 1000、总房间 200。重连只凭 128-bit 随机 token，不能按昵称恢复。
- **防火墙**：NAS 仅需对局域网/反代开放 8080（若直接用反代在本机则无需公网暴露 8080）；公网只开放 443。
- **监控建议**：定时探测 `/healthz`；进程退出/重启记录；如需容量数据观察 `rooms/connections` 数值；额外监控平衡记录目录所在磁盘余量与 `[balance-store]` 写失败/队列满告警；无内置 Prometheus 指标端点（避免额外暴露面）。
- **备份**：房间状态在内存，无需备份；**多人平衡记录**位于 `BALANCE_RECORD_DIR`（Compose 为命名卷 `balance-records`），需要按上方命令定期备份，升级/迁移代码与镜像本身不涉及记录卷。

---

## 5. 本地验证与排障

```sh
# 服务端自测（不需要浏览器/前端）
cd server && npm ci && npm test

# 本地回环（容器方式，本机验证用）
docker build -t black-hole-game:local .
docker run --rm -p 127.0.0.1:8080:8080 -v black-hole-game-balance:/data/balance-records black-hole-game:local
curl -fsS http://127.0.0.1:8080/healthz
curl -i http://127.0.0.1:8080/ws        # 应返回 426 Upgrade Required
```

### 部署验收脚本（`server/test/deploy-smoke.mjs`）

用于在目标容器/服务上做只读公开接口验收（Node 22，使用 `server/node_modules` 中已有 `ws`，无需浏览器或容器内改动；目标严格固定为环境变量传入的 `127.0.0.1` 回环端口，不打印/不落盘任何凭据）：

```sh
# 短测（默认，约 5 秒；2 个真实 WS 客户端）
DEPLOY_SMOKE_PORT=8080 node server/test/deploy-smoke.mjs

# 长测（默认 2 客户端，真实约 120 秒）
DEPLOY_SMOKE_PORT=8080 node server/test/deploy-smoke.mjs --long

# 满房长测（8 个真实 WS 客户端，约 120 秒；用于部署前容量验证）
DEPLOY_SMOKE_PORT=8080 DEPLOY_SMOKE_CLIENTS=8 node server/test/deploy-smoke.mjs --long
```

- 短测：`/healthz`（JSON、无凭据）、同源首页及首页引用的打包 JS/CSS 加载、双端中文昵称建房/加入/准备/倒计时开局、双端收到同一张新地图 `full` 与初始 `delta`（tick 0, baseTick -1）、真实移动输入与双方位移、A 吞食静态食物事件及归属/事件流双端一致，最后离开房间并关闭自己的连接。
- 长测：在短测基础上继续跑完整 120 秒；默认 2 个真实 WS 客户端，设置 `DEPLOY_SMOKE_CLIENTS=8`（取值 2..8，仅长测支持 >2）可做满 8 真人房验证。所有客户端按约 20 Hz 持续发送正常移动意图（含中途整段松手发零向量与周期性换向），逐端记录接收到的应用层字节（该局 `full`+2400 条差量+`result`，不含握手/控制消息）、差量条数、输入确认 `acks`、起止时间与终局名次/分数；核对每端 **2400 条连续差量**（tick 0..2399、`baseTick` 连续、事件编号递增）、多端终局结算完全一致、`getResult` 幂等、原房 `rematch` 后再来一局（新 `matchId`/新地图/清零状态）且第二局所有客户端可操作。
- 环境变量：`DEPLOY_SMOKE_PORT`（必填）、`DEPLOY_SMOKE_CLIENTS`（2..8，默认 2）、`DEPLOY_SMOKE_LONG=1`（等价 `--long`）、`DEPLOY_SMOKE_TIMEOUT_MS`（整体看门狗，默认短测 75 秒、长测 240 秒；网络/机器较慢时可调大）。倒计时/`full` 等待上限为 30 秒，覆盖 3 秒倒计时 + 地图工作线程 15 秒超时 + 慢机余量；若倒计时或 `full` 阶段收到本次 `error`（如 `START_FAILED`）会立即脱敏输出错误码并失败，不会等满超时或泄露凭据。
- 退出码：`0` 成功；`1` 断言/网络/超时失败（带总看门狗，失败时清理自己的连接并非零退出）；`2` 参数错误。脚本只管理自己创建的两个/八个 WS 连接，不读取他人进程或服务端文件，日志中的房间码/对局号与重连凭据均脱敏。

常见问题：

| 现象 | 排查 |
| --- | --- |
| 页面 404 / `dist not built` | 先 `npm run build` 生成 `dist/`，或设置正确 `DIST_DIR` |
| 浏览器 WS 连接失败 404 | 客户端是否连了同源 `/ws`；Vite 开发是否配置 `/ws` 代理（见 network.md §1.2）；反代是否转发 Upgrade |
| 连接约 1 分钟后掉线且无操作 | 反代读超时小于心跳或未转发 ping/pong；调到 ≥120s，确认 `proxy_buffering off` |
| 刷新后回不去原席位 | 客户端必须保存 `{roomId, matchId, playerId, reconnectToken}` 并发 `reconnect`（大厅/倒计时 `matchId` 为空，凭据来自 `welcome` 且需声明 `lobbyReconnect`）；对局超过 15 秒或已 AI 接管时只观战；大厅房主席位保留 3 分钟、普通成员 30 秒 |
| 重连提示 `ROOM_NOT_FOUND` | 服务重启/房间已回收；回大厅重新建房 |
| 多副本后频繁“房间已结束” | 房间只在单进程内存；改回单副本或自行实现房间路由 |
| `npm run build` 失败 | 前端依赖/类型问题，检查根 `npm ci` 与最新 `src/`；服务端运行不依赖该构建之外的源码 |

实际本机验证记录（2026-12-16）：

- `docker --context colima-claude-env` 仅用于本项目临时镜像/容器：本轮 `Dockerfile` web 阶段补齐 `client/` 后，`DOCKER_BUILDKIT=1 docker ... build --pull=false -t bh-mp-verify2:local .` 成功；`docker run` 映射 `127.0.0.1:18080:8080` 后 `/healthz` 200、`/` 200 HTML、两个真实 WS 客户端完成建房/同名加入/准备/开始→倒计时→`full`（`version="bh-mapgen-2"`、`mapVersion=2`、16 个 `blockThemes`、3 金箱、8 出生点）→帧 0 `delta` 冒烟；`compose.yaml` 通过 `docker compose config` 校验。验证后已删除临时容器 `bh-mp-verify-2` 与镜像 `bh-mp-verify2:local`。未对任何外部主机部署或修改主机配置。
- `deploy-smoke.mjs` 短测已在本机单独临时回环端口（`127.0.0.1` 非 8080）的本地服务上验证通过：healthz、同源首页/JS/CSS、中文昵称建房/准备/开局、双端同图 `full`、初始 `delta`、真实输入与吞食归属、事件流一致、退出后清理连接均通过，约 4 秒；并用临时故障桩验证开局阶段收到 `START_FAILED` 时立即失败（约 0.1 秒）且仅输出脱敏错误码、不泄露凭据。**正式容器短测与长测（含 8 客户端满房）由用户在目标容器上执行**；本仓库未对具体 NAS 做容量承诺。
