// 开局地图准备隔离层：在主线程之外的工作线程中执行地图生成，并限制并发/内存/超时。
// 只负责准备任务的生命周期与结果校验；房间状态迁移由 GameServer 根据回调处理。

import { Worker } from 'node:worker_threads';
import { MAX_MATCH_SEATS, type RoundLayout } from '../../shared/protocol';

const WORKER_URL = new URL('./layoutWorker.mjs', import.meta.url);

export interface LayoutPrepCallbacks {
  onReady(layout: RoundLayout): void;
  onFailed(reason: string): void;
}

export interface LayoutPrepHandle {
  cancel(): void;
}

export interface LayoutPrepPoolOptions {
  /** 同时运行的地图生成线程上限（默认 2，避免多房间同时开局抢占 CPU/内存）。 */
  maxWorkers?: number;
  /** 单次生成超时（毫秒，默认 15000），超时终止线程并按失败处理。 */
  timeoutMs?: number;
  workerUrl?: URL;
}

interface Job {
  id: number;
  seed: number;
  callbacks: LayoutPrepCallbacks;
  state: 'queued' | 'running' | 'settled' | 'cancelled';
  worker: Worker | null;
  timer: ReturnType<typeof setTimeout> | null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/**
 * 对准备结果做结构校验，防止损坏/过时/跨局数据进入 Match 导致主进程异常。
 * 返回 null 表示可用，否则返回失败原因。
 */
export function validatePreparedLayout(layout: unknown, expectedSeed: number): string | null {
  if (!isRecord(layout)) return 'layout is not an object';
  if (layout.seed !== expectedSeed) return 'layout seed mismatch';
  if (typeof layout.version !== 'string') return 'layout version missing';
  const bounds = layout.bounds;
  if (!isRecord(bounds)) return 'layout bounds missing';
  if (
    !isFiniteNum(bounds.minX) ||
    !isFiniteNum(bounds.maxX) ||
    !isFiniteNum(bounds.minZ) ||
    !isFiniteNum(bounds.maxZ) ||
    !(bounds.minX < bounds.maxX) ||
    !(bounds.minZ < bounds.maxZ)
  ) {
    return 'layout bounds invalid';
  }
  const arrayKeys = ['entities', 'pickups', 'routes', 'respawnPoints', 'initialSpawns', 'goldSpawns'] as const;
  for (const key of arrayKeys) {
    if (!Array.isArray(layout[key])) return `layout.${key} is not an array`;
  }
  for (const def of layout.entities as unknown[]) {
    if (!isRecord(def) || typeof def.id !== 'string' || typeof def.kind !== 'string' || !isFiniteNum(def.x) || !isFiniteNum(def.z)) {
      return 'layout entity invalid';
    }
  }
  for (const p of layout.pickups as unknown[]) {
    if (!isRecord(p) || !isFiniteNum(p.x) || !isFiniteNum(p.z)) return 'layout pickup invalid';
  }
  for (const g of layout.goldSpawns as unknown[]) {
    if (!isRecord(g) || !isFiniteNum(g.x) || !isFiniteNum(g.z)) return 'layout gold spawn invalid';
  }
  for (const p of layout.respawnPoints as unknown[]) {
    if (!isRecord(p) || !isFiniteNum(p.x) || !isFiniteNum(p.z)) return 'layout respawn point invalid';
  }
  for (const r of layout.routes as unknown[]) {
    if (!isRecord(r) || !Array.isArray(r.points)) return 'layout route invalid';
    if (r.points.length < 2) return 'layout route invalid';
    for (const pt of r.points as unknown[]) {
      if (!Array.isArray(pt) || pt.length < 2 || !isFiniteNum(pt[0]) || !isFiniteNum(pt[1])) {
        return 'layout route point invalid';
      }
    }
  }
  const spawns = layout.initialSpawns as unknown[];
  if (spawns.length < MAX_MATCH_SEATS) return 'layout initialSpawns too few';
  const seen = new Set<string>();
  for (const p of spawns) {
    if (!isRecord(p) || !isFiniteNum(p.x) || !isFiniteNum(p.z)) return 'layout initial spawn invalid';
    const key = `${p.x.toFixed(3)},${p.z.toFixed(3)}`;
    if (seen.has(key)) return 'layout initial spawn duplicate';
    seen.add(key);
  }
  return null;
}

export class LayoutPrepPool {
  private readonly maxWorkers: number;
  private readonly timeoutMs: number;
  private readonly workerUrl: URL;
  private readonly queue: Job[] = [];
  private readonly running = new Set<Job>();
  private readonly activeWorkers = new Set<Worker>();
  private seq = 0;
  private closed = false;

  constructor(options: LayoutPrepPoolOptions = {}) {
    this.maxWorkers = Math.max(1, Math.floor(options.maxWorkers ?? 2));
    this.timeoutMs = Math.max(100, Math.floor(options.timeoutMs ?? 15000));
    this.workerUrl = options.workerUrl ?? WORKER_URL;
  }

  get activeCount(): number {
    return this.running.size;
  }

  get pendingCount(): number {
    return this.queue.length;
  }

  submit(seed: number, callbacks: LayoutPrepCallbacks): LayoutPrepHandle {
    const job: Job = {
      id: ++this.seq,
      seed: seed >>> 0,
      callbacks,
      state: 'queued',
      worker: null,
      timer: null,
    };
    if (this.closed) {
      job.state = 'cancelled';
      callbacks.onFailed('layout pool closed');
      return { cancel: () => undefined };
    }
    this.queue.push(job);
    this.pump();
    return { cancel: () => this.cancel(job) };
  }

  private pump(): void {
    while (!this.closed && this.running.size < this.maxWorkers && this.queue.length > 0) {
      const job = this.queue.shift()!;
      this.start(job);
    }
  }

  private start(job: Job): void {
    if (job.state !== 'queued') return;
    let worker: Worker;
    try {
      worker = new Worker(this.workerUrl, {
        workerData: { seed: job.seed },
        execArgv: [],
        resourceLimits: {
          maxOldGenerationSizeMb: 192,
          maxYoungGenerationSizeMb: 32,
          stackSizeMb: 4,
        },
      });
    } catch (err) {
      this.finishFailed(job, `worker spawn failed: ${err instanceof Error ? err.message : String(err)}`);
      this.pump();
      return;
    }
    job.state = 'running';
    job.worker = worker;
    this.running.add(job);
    this.activeWorkers.add(worker);
    job.timer = setTimeout(() => {
      if (job.state === 'running') this.finishFailed(job, 'worker timeout');
    }, this.timeoutMs);
    job.timer.unref?.();

    worker.on('message', (msg: unknown) => {
      if (job.state !== 'running') return;
      try {
        if (!isRecord(msg) || msg.ok !== true) {
          const reason = isRecord(msg) && typeof msg.error === 'string' ? msg.error : 'worker failed';
          this.finishFailed(job, reason);
          return;
        }
        if (msg.seed !== job.seed) {
          this.finishFailed(job, 'worker seed mismatch');
          return;
        }
        const why = validatePreparedLayout(msg.layout, job.seed);
        if (why) {
          this.finishFailed(job, why);
          return;
        }
        this.finishReady(job, msg.layout as RoundLayout);
      } catch (err) {
        this.finishFailed(job, `invalid worker result: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
    worker.on('error', (err) => {
      if (job.state === 'running') this.finishFailed(job, `worker error: ${err.message}`);
    });
    worker.on('exit', (code) => {
      if (job.state === 'running') this.finishFailed(job, `worker exited before result (code ${code})`);
    });
  }

  private cleanup(job: Job): void {
    if (job.timer !== null) {
      clearTimeout(job.timer);
      job.timer = null;
    }
    const worker = job.worker;
    job.worker = null;
    this.running.delete(job);
    if (worker) {
      this.activeWorkers.delete(worker);
      worker.removeAllListeners();
      // 终止后仍监听 error 避免未处理事件；terminate() 是幂等的
      worker.on('error', () => undefined);
      void worker.terminate().catch(() => undefined);
    }
  }

  private settle(job: Job, state: 'settled' | 'cancelled'): void {
    job.state = state;
    this.cleanup(job);
  }

  private finishReady(job: Job, layout: RoundLayout): void {
    if (job.state !== 'running') return;
    this.settle(job, 'settled');
    this.pump();
    try {
      job.callbacks.onReady(layout);
    } catch {
      /* 回调异常不得破坏工作线程事件循环 */
    }
  }

  private finishFailed(job: Job, reason: string): void {
    if (job.state !== 'running' && job.state !== 'queued') return;
    if (job.state === 'queued') {
      const idx = this.queue.indexOf(job);
      if (idx >= 0) this.queue.splice(idx, 1);
    }
    this.settle(job, 'settled');
    this.pump();
    try {
      job.callbacks.onFailed(reason);
    } catch {
      /* 同上 */
    }
  }

  private cancel(job: Job): void {
    if (job.state === 'settled' || job.state === 'cancelled') return;
    if (job.state === 'queued') {
      const idx = this.queue.indexOf(job);
      if (idx >= 0) this.queue.splice(idx, 1);
      job.state = 'cancelled';
      return;
    }
    this.settle(job, 'cancelled');
    this.pump();
  }

  async close(): Promise<void> {
    this.closed = true;
    const jobs = [...this.queue, ...this.running];
    this.queue.length = 0;
    const terminations: Promise<number>[] = [];
    for (const job of jobs) {
      if (job.state === 'settled' || job.state === 'cancelled') continue;
      if (job.state === 'queued') {
        job.state = 'cancelled';
        continue;
      }
      const worker = job.worker;
      this.settle(job, 'cancelled');
      // cleanup 已发起 terminate；再统一收集（重复 terminate 无害）确保关闭可等待
      if (worker) terminations.push(worker.terminate().catch(() => 0));
    }
    // 兜底等待仍在运行/已 detach 的线程退出
    for (const worker of this.activeWorkers) {
      terminations.push(worker.terminate().catch(() => 0));
    }
    this.activeWorkers.clear();
    await Promise.allSettled(terminations);
  }
}
