// 平衡记录持久层测试：目录/文件名/权限/UTC 日期、并发保存与排空、失败告警脱敏、
// 关闭与配置安全校验。只使用系统临时目录，不触碰仓库数据或真实服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { BalanceStore } from '../src/balanceStore';
import { defaultTestConfig, loadConfigFromEnv } from '../src/config';

async function makeTempDir(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), 'bh-balance-store-'));
}

async function listGzFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string): Promise<void> => {
    const entries = await readdir(d, { withFileTypes: true });
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) await walk(full);
      else if (e.isFile() && e.name.endsWith('.json.gz')) out.push(full);
    }
  };
  await walk(dir);
  return out;
}

test('禁用模式：enabled=false，save/close 无副作用', async () => {
  const store = new BalanceStore(null);
  assert.equal(store.enabled, false);
  store.save({ v: 1, startedAt: Date.now() });
  await store.close();
  await store.close();
});

test('写入 gzip JSON、UTC 日期子目录、私有权限，文件名不含房间/昵称/会话标识', async () => {
  const root = await makeTempDir();
  try {
    const dir = path.join(root, 'records');
    const store = new BalanceStore(dir);
    assert.equal(store.enabled, true);
    const startedAt = Date.UTC(2026, 11, 15, 23, 59, 59, 999);
    const record = {
      v: 1,
      startedAt,
      roomCode: 'ABC123',
      players: [{ nickname: '小明', score: 42 }],
      sessionId: 'sess-secret-value',
    };
    store.save(record);
    await store.close();

    const dayDir = path.join(dir, '2026-12-15');
    const names = await readdir(dayDir);
    assert.equal(names.length, 1);
    const name = names[0];
    assert.match(name, new RegExp(`^${startedAt}-[A-Za-z0-9_-]{8}\\.json\\.gz$`));
    assert.ok(!name.includes('ABC123'));
    assert.ok(!name.includes('sess-secret'));
    assert.ok(!name.includes('小明'));

    const filePath = path.join(dayDir, name);
    const parsed = JSON.parse(gunzipSync(await readFile(filePath)).toString('utf8'));
    assert.deepEqual(parsed, record);

    const fileStat = await stat(filePath);
    const dayStat = await stat(dayDir);
    const rootStat = await stat(dir);
    assert.equal(fileStat.mode & 0o777, 0o600);
    assert.equal(dayStat.mode & 0o777, 0o700);
    assert.equal(rootStat.mode & 0o777, 0o700);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('UTC 日期按 startedAt 计算（跨日边界），而非本地时区', async () => {
  const root = await makeTempDir();
  try {
    const dir = path.join(root, 'records');
    const store = new BalanceStore(dir);
    store.save({ v: 1, startedAt: Date.UTC(2026, 0, 2, 0, 0, 0) });
    store.save({ v: 1, startedAt: Date.UTC(2026, 0, 1, 23, 59, 59, 999) });
    await store.close();
    const days = (await readdir(dir)).sort();
    assert.deepEqual(days, ['2026-01-01', '2026-01-02']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('并发保存同毫秒多局不冲突，close 排空全部文件且无临时文件残留', async () => {
  const root = await makeTempDir();
  try {
    const dir = path.join(root, 'records');
    const store = new BalanceStore(dir);
    const startedAt = Date.UTC(2026, 5, 1, 12, 0, 0, 123);
    const total = 30;
    for (let i = 0; i < total; i += 1) {
      store.save({
        v: 1,
        startedAt,
        index: i,
        payload: 'x'.repeat(2048),
      });
    }
    await store.close();
    const files = await listGzFiles(dir);
    assert.equal(files.length, total);
    const ids = new Set<string>();
    const indices = new Set<number>();
    for (const file of files) {
      const base = path.basename(file);
      assert.match(base, new RegExp(`^${startedAt}-[A-Za-z0-9_-]{8}\\.json\\.gz$`));
      ids.add(base);
      const parsed = JSON.parse(gunzipSync(await readFile(file)).toString('utf8'));
      assert.equal(parsed.v, 1);
      assert.equal(parsed.startedAt, startedAt);
      indices.add(parsed.index);
    }
    assert.equal(ids.size, total);
    assert.equal(indices.size, total);
    const allEntries = await readdir(path.join(dir, '2026-06-01'));
    assert.equal(allEntries.filter((n) => n.endsWith('.tmp')).length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('目录不可写：save 不抛出、close 正常完成、错误日志可发现且不含记录敏感内容', async () => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) return;
  const root = await makeTempDir();
  const dir = path.join(root, 'records');
  const errors: string[] = [];
  const originalError = console.error;
  try {
    await mkdir(dir, { mode: 0o700 });
    await chmod(dir, 0o500);
    console.error = (...args: unknown[]) => {
      errors.push(args.map((a) => String(a)).join(' '));
    };
    const store = new BalanceStore(dir);
    store.save({
      v: 1,
      startedAt: Date.UTC(2026, 6, 1),
      roomCode: 'SECRET-ROOM-CODE',
      nickname: 'SecretNick',
      token: 'token-should-not-leak',
    });
    await store.close();
    assert.equal(await listGzFiles(dir).catch(() => []).then((f) => f.length), 0);
    assert.ok(errors.some((line) => line.includes('[balance-store]') && line.includes('failed to write balance record')));
    const joined = errors.join('\n');
    assert.ok(!joined.includes('SECRET-ROOM-CODE'));
    assert.ok(!joined.includes('SecretNick'));
    assert.ok(!joined.includes('token-should-not-leak'));
    assert.ok(!joined.includes(root));
  } finally {
    console.error = originalError;
    await chmod(dir, 0o700).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test('目录路径被普通文件占用（ENOTDIR）：告警可发现且不拖挂对局', async () => {
  const root = await makeTempDir();
  const errors: string[] = [];
  const originalError = console.error;
  try {
    const blocker = path.join(root, 'not-a-dir');
    await writeFile(blocker, 'x');
    console.error = (...args: unknown[]) => {
      errors.push(args.map((a) => String(a)).join(' '));
    };
    const store = new BalanceStore(path.join(blocker, 'records'));
    store.save({ v: 1, startedAt: Date.UTC(2026, 6, 1), secret: 'hidden-value' });
    await store.close();
    assert.ok(
      errors.some((line) => line.includes('[balance-store]') && line.includes('failed to write balance record')),
    );
    assert.ok(!errors.join('\n').includes('hidden-value'));
  } finally {
    console.error = originalError;
    await rm(root, { recursive: true, force: true });
  }
});

async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void> | void): Promise<void> {
  const prev = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(vars)) {
    prev.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    await fn();
  } finally {
    for (const [key, value] of prev) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('配置：默认开启到 home 私有目录；环境变量可覆盖；off 显式关闭', async () => {
  await withEnv({ BALANCE_RECORD_DIR: undefined, DIST_DIR: undefined }, () => {
    const config = loadConfigFromEnv();
    assert.equal(
      config.balanceRecordDir,
      path.join(os.homedir(), '.black-hole-game', 'balance-records'),
    );
  });

  const root = await makeTempDir();
  try {
    const custom = path.join(root, 'custom-records');
    await withEnv({ BALANCE_RECORD_DIR: custom }, () => {
      assert.equal(loadConfigFromEnv().balanceRecordDir, path.resolve(custom));
    });
    await withEnv({ BALANCE_RECORD_DIR: 'off' }, () => {
      assert.equal(loadConfigFromEnv().balanceRecordDir, null);
    });
    await withEnv({ BALANCE_RECORD_DIR: ' OFF ' }, () => {
      assert.equal(loadConfigFromEnv().balanceRecordDir, null);
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('配置安全：拒绝 distDir、公开静态/git 目录与项目根目录', async () => {
  const cwd = process.cwd();
  const unsafe = [
    path.join(cwd, 'dist'),
    path.join(cwd, 'dist', 'records'),
    'dist/records',
    path.join(cwd, 'public', 'records'),
    path.join(cwd, 'client', 'records'),
    path.join(cwd, 'src', 'records'),
    path.join(cwd, 'shared', 'records'),
    path.join(cwd, '.git', 'records'),
    cwd,
  ];
  for (const dir of unsafe) {
    await withEnv({ BALANCE_RECORD_DIR: dir }, () => {
      assert.throws(() => loadConfigFromEnv(), /BALANCE_RECORD_DIR/);
    });
  }

  const root = await makeTempDir();
  try {
    const distDir = path.join(root, 'custom-dist');
    await withEnv(
      { DIST_DIR: distDir, BALANCE_RECORD_DIR: path.join(distDir, 'records') },
      () => {
        assert.throws(() => loadConfigFromEnv(), /BALANCE_RECORD_DIR/);
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('defaultTestConfig 默认关闭记录，可由测试显式指定临时目录覆盖', async () => {
  const root = await makeTempDir();
  try {
    await withEnv({ BALANCE_RECORD_DIR: root }, () => {
      assert.equal(defaultTestConfig().balanceRecordDir, null);
      const overrideDir = path.join(root, 'records');
      assert.equal(defaultTestConfig({ balanceRecordDir: overrideDir }).balanceRecordDir, overrideDir);
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
