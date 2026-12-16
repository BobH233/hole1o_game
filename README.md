# 黑洞大冒险

在海滨城市操控黑洞，从街边小物一路吞到整栋大楼，长大后还能吞下池塘和喷泉。海岸、道路与 16 个街区是固定骨架，每局按种子重新生成楼群、主题和街边物件（含 9 类新物件与水景）；154×132 的城墙内可自由进入外圈公园。行人会躲避黑洞，行驶的车辆会在路尽头掉头返回。楼间庭院里的树、长椅和花盆也都可以吞掉。

- **争霸赛**　120 秒内和三个 AI 对手争夺第一。连吃小物能提高得分倍率，冲刺、磁力和双倍积分可以配合使用；被吞的普通小物会按街区少量回补。
- **地标挑战**　110 秒内吞下三座地标。
- **好友对战**　2–8 人共用一张地图，房主可开启 AI 补位。服务器统一判定吞噬、复活、分区小物补给、道具归属和最终排名。最高分相同的玩家并列冠军。

用 WASD、方向键或拖动控制黑洞，触屏设备可直接滑动。松手停止。联机时打开菜单只停止自己的操作，比赛计时继续。右下角小地图显示当前可吞资源热区与所有玩家；好友对战中，附近真人对手在屏幕外时会在屏幕边缘显示方向箭头。

## 和朋友一起玩

1. 点击主菜单右上角的「好友对战」，输入昵称后建房，无需注册。
2. 把邀请链接发给朋友。朋友打开链接、填写昵称即可加入，也可从主菜单手动输入六位房间码。
3. 包括房主在内的所有玩家准备后，房主开始比赛。三秒倒计时后进入同一座城市。
4. 对局中掉线可在 15 秒内从原标签页重连。结算后可回原房间再玩一局，新一局更换地图。服务器重启会清空房间。

## 在本机运行

使用 Node.js 22 和 npm，从项目根目录运行以下命令。生产构建、好友房和 WebSocket 共用一个端口。

```sh
npm ci
npm --prefix server ci
npm run build
DIST_DIR=../dist npm --prefix server start
```

在浏览器打开 `http://127.0.0.1:8080/`。本机联调可用两个独立浏览器窗口，分别扮演房主和访客。邀请其他设备时，先用它们能访问的地址打开游戏再复制邀请链接。

使用 Docker 时，在项目根目录执行 `docker compose up -d --build` 即可启动。NAS 和公网反向代理的设置见 [部署指南](docs/deploy.md)。

## 开发与测试

执行 `npm run dev` 启动前端开发服务器，打开终端显示的地址。单机模式可独立运行。联机开发时另开终端运行 `npm --prefix server start`，Vite 会将同源 `/ws` 转发至本机 8080 端口。

- `npm test` 在浏览器里检查单机流程、行人车辆和随机地图。需要先启动开发服务器，或通过 `URL` 指向已启动的生产包。其他环境可用 `CHROME_PATH` 指定 Chrome 可执行文件。
- `npm --prefix server test` 验证服务端规则、房间管理和地图生成。
- `ONLINE_E2E_URL=http://127.0.0.1:8080 node tests/online-e2e.mjs` 在已启动的本机生产服务上，从正式菜单打开两个独立浏览器会话，检查好友对战。请用独立测试实例，脚本会创建房间并检查服务端连接数。省略 `ONLINE_E2E_URL` 可让脚本临时启动服务端和 Vite。
- `node tests/online-controls.e2e.mjs` 快速检查桌面和触屏的联机菜单、移动恢复和退出。`node tests/online-controls.ui.mjs` 检查重生倒计时、结算遮挡与单机暂停。
- `node tests/online-feedback.test.mjs` 和 `node tests/online-feedback.renderer.mjs` 分别检查吞噬反馈规则与实际渲染器的震屏表现。
- `node tests/online-client.live-ui.mjs` 用独立联调页验证双端入房与刷新恢复。`node tests/online-client.weak.test.mjs` 在本机模拟延迟与抖动，跑完一局后检查再开局。
- `DEPLOY_SMOKE_PORT=8080 node server/test/deploy-smoke.mjs` 从本机连接已启动的生产服务。设置 `DEPLOY_SMOKE_CLIENTS=8` 并追加 `--long` 可运行八个客户端的完整对局及换图复测。

详见[玩法与同步规则](docs/multiplayer.md)、[联机验收计划](docs/multiplayer-acceptance.md)和[复核记录](docs/release-checklist.md)。
