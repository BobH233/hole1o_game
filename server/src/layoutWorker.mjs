// 地图生成工作线程入口（纯 JS 启动器）：
// worker_threads 不会自动套用主进程的 `node --import tsx` 钩子，因此在这里用
// tsx 的编程式 register() 让本线程也能解析 TypeScript / 无扩展名导入，再动态加载
// 生产布局实现 ./layout.ts。生产镜像仍以 `node --import tsx src/index.ts` 启动，
// 不需要新增依赖或构建步骤。

import { parentPort, workerData } from 'node:worker_threads';
import { register } from 'tsx/esm/api';
import { register as registerCjs } from 'tsx/cjs/api';

const seed = Number(workerData?.seed);

if (parentPort) {
  try {
    // 同时注册 ESM 与 CJS 钩子：生产镜像已通过 /app/package.json(type=module)
    // 让 /app/shared 与 /app/src 按 ESM 解析；此处保留 CJS 兜底，避免部署副本缺少
    // 祖先 package.json 时 mapgen.ts 被当作 CJS 而无法解析 './constants'。
    registerCjs();
    register();
    const { buildRoundLayout } = await import('./layout.ts');
    const layout = buildRoundLayout(seed);
    parentPort.postMessage({ ok: true, seed, layout });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    parentPort.postMessage({ ok: false, seed, error: message });
  }
}
