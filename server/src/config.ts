import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { COUNTDOWN_MS, LOBBY_RECONNECT_HOST_MS, LOBBY_RECONNECT_MEMBER_MS } from '../../shared/protocol';

export interface ServerConfig {
  port: number;
  host: string;
  distDir: string;
  maxRooms: number;
  maxConnections: number;
  maxPayloadBytes: number;
  maxInputsPerSecond: number;
  maxMessagesPerSecond: number;
  /** 单次定时器唤醒最多连续追赶的帧数（有界追帧）；剩余到期帧在随后的 0ms 回调继续。 */
  maxCatchupFrames: number;
  countdownMs: number;
  reconnectGraceMs: number;
  /** 大厅/倒计时掉线保留席位：房主 3 分钟，普通成员短时。 */
  lobbyReconnectHostMs: number;
  lobbyReconnectMemberMs: number;
  endedTtlMs: number;
  lobbyIdleTtlMs: number;
  sweepIntervalMs: number;
  /** 0 表示关闭心跳（测试用）；生产默认 15000ms。 */
  heartbeatIntervalMs: number;
  /** 慢客户端：发送缓冲超过 soft 字节时跳帧并标记待全量；超过 hard 字节断开。 */
  backpressureSoftBytes: number;
  backpressureHardBytes: number;
  maxPendingInputs: number;
  maxNameLength: number;
  /** 平衡记录目录；null 关闭记录。生产默认启用 ~/.black-hole-game/balance-records，测试默认关闭。 */
  balanceRecordDir: string | null;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.floor(n) : fallback;
}

const PUBLIC_DIR_NAMES = ['dist', 'public', 'client', 'src', 'shared', 'docs', 'tests', 'node_modules', '.git'];

function isInsideOrSame(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function realPathIfExists(p: string): string {
  const abs = path.resolve(p);
  let current = abs;
  const suffix: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native(current);
      return suffix.length > 0 ? path.join(real, ...suffix.reverse()) : real;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return abs;
      const parent = path.dirname(current);
      if (parent === current) return abs;
      suffix.push(path.basename(current));
      current = parent;
    }
  }
}

function resolveBalanceRecordDir(raw: string | undefined, distDir: string): string | null {
  if (raw !== undefined && raw.trim().toLowerCase() === 'off') return null;
  const dir = path.resolve(
    process.cwd(),
    raw !== undefined && raw.trim() !== ''
      ? raw.trim()
      : path.join(os.homedir(), '.black-hole-game', 'balance-records'),
  );

  const realDir = realPathIfExists(dir);
  const realDist = realPathIfExists(distDir);
  const forbiddenRoots = [
    distDir,
    realDist,
    ...PUBLIC_DIR_NAMES.map((name) => path.resolve(process.cwd(), name)),
  ];
  // 仓库根目录本身也不允许直接存放记录（避免落在 git 工作树公开/可误提交位置）。
  if (path.resolve(dir) === path.resolve(process.cwd()) || realDir === realPathIfExists(process.cwd())) {
    throw new Error('BALANCE_RECORD_DIR must not be the project root directory');
  }
  for (const root of forbiddenRoots) {
    const realRoot = realPathIfExists(root);
    if (isInsideOrSame(dir, root) || isInsideOrSame(realDir, realRoot)) {
      throw new Error('BALANCE_RECORD_DIR must not point inside distDir or other public/static/git directories');
    }
  }
  return dir;
}

export function loadConfigFromEnv(): ServerConfig {
  const distDir = process.env.DIST_DIR ? path.resolve(process.env.DIST_DIR) : path.resolve(process.cwd(), 'dist');
  return {
    port: envInt('PORT', 8080),
    host: process.env.HOST || '0.0.0.0',
    distDir,
    maxRooms: envInt('MAX_ROOMS', 200),
    maxConnections: envInt('MAX_CONNECTIONS', 1000),
    maxPayloadBytes: envInt('MAX_PAYLOAD_BYTES', 8192),
    maxInputsPerSecond: 20,
    maxMessagesPerSecond: 30,
    maxCatchupFrames: 8,
    countdownMs: COUNTDOWN_MS,
    reconnectGraceMs: 15000,
    lobbyReconnectHostMs: envInt('LOBBY_RECONNECT_HOST_MS', LOBBY_RECONNECT_HOST_MS),
    lobbyReconnectMemberMs: envInt('LOBBY_RECONNECT_MEMBER_MS', LOBBY_RECONNECT_MEMBER_MS),
    endedTtlMs: envInt('ENDED_TTL_MS', 10 * 60 * 1000),
    lobbyIdleTtlMs: envInt('LOBBY_IDLE_TTL_MS', 30 * 60 * 1000),
    sweepIntervalMs: 1000,
    heartbeatIntervalMs: envInt('HEARTBEAT_INTERVAL_MS', 15000),
    backpressureSoftBytes: envInt('BACKPRESSURE_SOFT_BYTES', 256 * 1024),
    backpressureHardBytes: envInt('BACKPRESSURE_HARD_BYTES', 2 * 1024 * 1024),
    maxPendingInputs: 32,
    maxNameLength: 16,
    balanceRecordDir: resolveBalanceRecordDir(process.env.BALANCE_RECORD_DIR, distDir),
  };
}

export function defaultTestConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    ...loadConfigFromEnv(),
    host: '127.0.0.1',
    port: 0,
    heartbeatIntervalMs: 0,
    balanceRecordDir: null,
    ...overrides,
  };
}
