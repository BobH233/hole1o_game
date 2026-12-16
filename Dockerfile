# 单容器生产镜像：同一 Node 进程提供同源 HTTP（静态 dist + /healthz）与 /ws。
# 阶段 1 构建前端 dist；阶段 2 仅保留运行所需文件与 server 生产依赖。

FROM node:22-alpine AS web
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY index.html vite.config.ts tsconfig.json ./
COPY src ./src
# 好友对战客户端（LobbyUI / OnlineSession 等）位于 client/，主流程接入后会 import 它；
# 与 shared/ 一起作为前端构建输入复制进 web 阶段。
COPY client ./client
COPY shared ./shared
# 好友对战前端会 import shared/protocol.ts；Vite 直接打包。
RUN npm run build

FROM node:22-alpine AS runtime
ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0 \
    DIST_DIR=/app/dist \
    BALANCE_RECORD_DIR=/data/balance-records
WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY server/src ./src
COPY shared /app/shared
# 服务端直接复用单机纯数据地图/常量/按种子地图生成器（src/game/sim/mapgen.ts）；
# server/src/layout.ts 会把 MapLayout 适配为每房独立的联机布局。
COPY src/game/sim /app/src/game/sim
# 根 package.json 声明 "type": "module"，同时覆盖 /app/shared 与 /app/src：
# 运行镜像原先只复制 server/package.json（作用域仅 /app/server），导致这两个目录下的
# TS 在工作线程中被按 CJS 解析（mapgen.ts require('./constants') 失败）。
COPY package.json /app/package.json
COPY --from=web /app/dist /app/dist
# 命名卷挂载点预先建在镜像内并归属 node 非 root 用户，全新卷初始化后即可写入。
RUN chown -R node:node /app \
    && mkdir -p /data/balance-records \
    && chown node:node /data/balance-records \
    && chmod 700 /data/balance-records
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1
CMD ["node", "--import", "tsx", "src/index.ts"]
