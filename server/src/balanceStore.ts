// 好友对战平衡记录本地持久层：每局结束写一份 gzip JSON 到 UTC 日期子目录。
// 只依赖 Node 内置模块；写入异步、限并发、原子落盘，失败只告警不向对局抛错。
// 记录文件名只含时间戳与独立随机短 ID，不使用房间码、昵称或会话标识。

import { randomBytes } from 'node:crypto';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

const gzipAsync = promisify(gzip);

/** 同时进行的 gzip + 磁盘写入上限，避免比赛结束高峰耗尽内存/IO。 */
const MAX_CONCURRENT_WRITES = 2;
/** 待写队列上限：超过则明确告警并丢弃，不阻塞对局也不允许内存无界增长。 */
const MAX_QUEUE_ITEMS = 1024;
const MAX_QUEUE_BYTES = 64 * 1024 * 1024;
const MAX_EPOCH_MS = 8.64e15;

interface PendingRecord {
  json: Buffer;
  startedAt: number;
}

function errorSummary(err: unknown): string {
  if (err && typeof err === 'object') {
    const code = (err as NodeJS.ErrnoException).code;
    if (typeof code === 'string' && code.length > 0) return code;
    if (err instanceof Error && err.name) return err.name;
  }
  return 'unknown';
}

export class BalanceStore {
  readonly enabled: boolean;
  private readonly dir: string | null;
  private readonly queue: PendingRecord[] = [];
  private queuedBytes = 0;
  private active = 0;
  private closed = false;
  private failureCount = 0;
  private dropCount = 0;
  private idleWaiters: Array<() => void> = [];

  constructor(dir: string | null) {
    this.dir = dir ? path.resolve(dir) : null;
    this.enabled = this.dir !== null;
  }

  /** 非阻塞入队；序列化与队列超限/编码失败只告警，不抛出到对局主流程。 */
  save(record: object): void {
    if (!this.enabled) return;
    if (this.closed) {
      this.reportProblem('save() called after close(); record ignored');
      return;
    }

    try {
      if (record === null || typeof record !== 'object' || Array.isArray(record)) {
        throw new TypeError('balance record must be a plain object');
      }
      const startedAtRaw = (record as { startedAt?: unknown }).startedAt;
      let startedAt = Date.now();
      if (typeof startedAtRaw === 'number' && Number.isFinite(startedAtRaw) && startedAtRaw >= 0 && startedAtRaw <= MAX_EPOCH_MS) {
        startedAt = Math.floor(startedAtRaw);
      } else {
        this.reportProblem('record has invalid startedAt; using current UTC time');
      }

      const raw = JSON.stringify(record);
      if (typeof raw !== 'string') {
        throw new TypeError('balance record is not JSON-serializable');
      }
      const json = Buffer.from(raw, 'utf8');

      if (this.queue.length >= MAX_QUEUE_ITEMS || this.queuedBytes + json.length > MAX_QUEUE_BYTES) {
        this.dropCount += 1;
        this.reportProblem(
          `write queue full (${this.queue.length} queued, ${this.queuedBytes} bytes); record dropped, total dropped ${this.dropCount}`,
        );
        return;
      }

      this.queue.push({ json, startedAt });
      this.queuedBytes += json.length;
      this.pump();
    } catch (err) {
      this.failureCount += 1;
      this.reportProblem(`failed to encode balance record (${errorSummary(err)}); total failures ${this.failureCount}`);
    }
  }

  /** 等待已入队记录全部尝试落盘（成功或已告警失败）；可重复调用。 */
  async close(): Promise<void> {
    this.closed = true;
    if (this.active === 0 && this.queue.length === 0) return;
    await new Promise<void>((resolve) => this.idleWaiters.push(resolve));
  }

  private pump(): void {
    while (this.active < MAX_CONCURRENT_WRITES && this.queue.length > 0) {
      const job = this.queue.shift()!;
      this.queuedBytes -= job.json.length;
      this.active += 1;
      void this.writeRecord(job)
        .catch((err) => {
          this.failureCount += 1;
          this.reportProblem(
            `failed to write balance record (${errorSummary(err)}); total failures ${this.failureCount}`,
          );
        })
        .finally(() => {
          this.active -= 1;
          this.pump();
          if (this.active === 0 && this.queue.length === 0) {
            const waiters = this.idleWaiters;
            this.idleWaiters = [];
            for (const resolve of waiters) resolve();
          }
        });
    }
  }

  private async writeRecord(job: PendingRecord): Promise<void> {
    if (!this.dir) return;
    const dateDir = new Date(job.startedAt).toISOString().slice(0, 10);
    const targetDir = path.join(this.dir, dateDir);
    await mkdir(targetDir, { recursive: true, mode: 0o700 });

    const shortId = randomBytes(6).toString('base64url');
    const fileName = `${job.startedAt}-${shortId}.json.gz`;
    const tmpName = `.${fileName}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
    const tmpPath = path.join(targetDir, tmpName);
    const finalPath = path.join(targetDir, fileName);

    const gz = await gzipAsync(job.json);
    try {
      await writeFile(tmpPath, gz, { mode: 0o600, flag: 'wx' });
      await rename(tmpPath, finalPath);
    } catch (err) {
      await unlink(tmpPath).catch(() => undefined);
      throw err;
    }
  }

  private reportProblem(message: string): void {
    // 只输出不含记录内容、目录路径或玩家标识的诊断信息，避免泄露隐私/凭据。
    console.error(`[balance-store] ${message}`);
  }
}
