// 生产入口：同源 HTTP（静态 dist + /healthz）与 /ws；默认监听 0.0.0.0:8080。

import { loadConfigFromEnv } from './config';
import { GameServer } from './server';

const config = loadConfigFromEnv();
const server = new GameServer({ config });

server
  .listen(config.port, config.host)
  .then(({ port, host }) => {
    // 日志仅输出监听信息，不输出房间令牌/重连凭据。
    console.log(`[black-hole-multiplayer] listening on http://${host}:${port} (ws path /ws, dist ${config.distDir})`);
  })
  .catch((err) => {
    console.error('[black-hole-multiplayer] failed to listen:', err instanceof Error ? err.message : err);
    process.exit(1);
  });

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[black-hole-multiplayer] shutting down (${signal})`);
  await server.close();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
