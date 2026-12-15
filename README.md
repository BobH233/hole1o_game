# 黑洞大冒险

在海滨城市操控一个不断长大的黑洞，从街边小物一路吞到整栋大楼。你可以在 120 秒内和三个 AI 对手争夺第一，也可以挑战吞下三座地标。

## 本地运行

安装 Node.js 和 npm 后，在项目根目录运行以下命令。

```sh
npm ci
npm run dev
```

在浏览器打开终端打印的本地地址。用 WASD、方向键或拖动控制黑洞，触屏设备可直接滑动。

## 构建与测试

运行 `npm run build` 生成 `dist/`。开发服务器运行期间，在另一个终端执行 `npm test` 运行浏览器测试。测试默认使用 macOS 上的 Google Chrome，其他环境可用 `CHROME_PATH` 指定浏览器可执行文件，用 `URL` 指定开发服务器地址。

## 多人模式规划

WebSocket 好友房仍在设计阶段。详见[玩法与同步规则](docs/multiplayer.md)和[联机验收计划](docs/multiplayer-acceptance.md)。
