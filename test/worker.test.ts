import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker, { type Env } from '../src/worker';
import { targetsForShard } from '../src/monitor';
import { HEARTBEATS, SHARDS, TARGETS } from '../src/targets';

// The Worker's fetch and scheduled handlers against an in-memory KV, edge cache and a stubbed
// global fetch: nothing here reaches a monitored service or Telegram.

const ORIGIN = 'https://monitor.test';
const MONITOR_TOKEN = 'monitor-secret';
const HEARTBEAT_TOKEN = 'heartbeat-secret';
const APPLE_HEALTH_RECEIPT_TOKEN = 'apple-receipt-secret';

class MemoryKV {
  store = new Map<string, string>();
  puts: string[] = [];
  gets = 0;

  async get(key: string, type?: 'json' | 'text') {
    this.gets++;
    const value = this.store.get(key);
    if (value === undefined) return null;
    return type === 'json' ? JSON.parse(value) : value;
  }

  async put(key: string, value: string) {
    this.puts.push(key);
    this.store.set(key, value);
  }

  async delete(key: string) {
    this.store.delete(key);
  }

  lists = 0;

  // Sorted and paged like Cloudflare KV: the cursor is the offset of the next page.
  async list({ prefix = '', limit = 1000, cursor }: { prefix?: string; limit?: number; cursor?: string } = {}) {
    this.lists++;
    const all = [...this.store.keys()].filter((k) => k.startsWith(prefix)).sort();
    const from = cursor ? Number(cursor) : 0;
    const keys = all.slice(from, from + limit);
    const done = from + limit >= all.length;
    return { keys: keys.map((name) => ({ name })), list_complete: done, cursor: done ? undefined : String(from + limit),
      cacheStatus: null };
  }
}

class MemoryCache {
  entries = new Map<string, Response>();
  async match(request: Request) {
    return this.entries.get(request.url)?.clone();
  }
  async put(request: Request, response: Response) {
    this.entries.set(request.url, response);
  }
}

let kv: MemoryKV;
let cache: MemoryCache;
let telegram: string[];
let telegramUp: boolean;
let ntfy: string[];
const NTFY = { NTFY_TOPIC: 'test-topic-0123456789abcdef', NTFY_URL: 'https://ntfy.test' };
let telegramReply: (() => Response) | undefined;
let probed: string[];
let failing: Set<string>;

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    MONITOR_KV: kv as unknown as KVNamespace,
    MONITOR_TOKEN,
    HEARTBEAT_TOKEN,
    APPLE_HEALTH_RECEIPT_TOKEN,
    TELEGRAM_BOT_TOKEN: '123:test',
    TELEGRAM_CHAT_ID: '42',
    ...overrides,
  };
}

function makeCtx() {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => pending.push(p),
    passThroughOnException: () => {},
    props: {},
  } as unknown as ExecutionContext;
  return { ctx, settle: () => Promise.all(pending) };
}

const request = (path: string, init: RequestInit = {}) => new Request(`${ORIGIN}${path}`, init);
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const call = (req: Request, env: Env = makeEnv()) => worker.fetch(req, env, makeCtx().ctx);

beforeEach(() => {
  kv = new MemoryKV();
  cache = new MemoryCache();
  telegram = [];
  telegramUp = true;
  ntfy = [];
  telegramReply = undefined;
  probed = [];
  failing = new Set();
  vi.stubGlobal('caches', { default: cache });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith('https://api.telegram.org/')) {
        if (!telegramUp) return new Response('down', { status: 502 });
        const text = JSON.parse(String(init?.body)).text as string;
        if (text.length > 4096 || text.includes('REFUSE')) return new Response('bad request', { status: 400 });
        if (telegramReply) return telegramReply();
        telegram.push(text);
        return Response.json({ ok: true });
      }
      if (url.startsWith('https://ntfy.test/')) {
        ntfy.push(String(init?.body));
        return Response.json({});
      }
      probed.push(url);
      return failing.has(url) ? new Response('err', { status: 503 }) : new Response('ok');
    }),
  );
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('routing', () => {
  it('serves the status page at /', async () => {
    const res = await call(request('/'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('public, max-age=60');
    expect(res.headers.get('content-security-policy')).toContain("connect-src 'self'");
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await res.text()).toContain('<html lang="th">');
  });

  it('answers 404 for unknown paths', async () => {
    expect((await call(request('/nope'))).status).toBe(404);
  });
});

describe('/status', () => {
  it('shows only own services publicly, without URLs, errors or heartbeats', async () => {
    const body = (await (await call(request('/status'))).json()) as {
      results: Record<string, unknown>[];
      heartbeats?: unknown;
    };
    expect(body.results.length).toBe(TARGETS.filter((t) => t.group === 'own').length);
    for (const r of body.results) {
      expect(r.group).toBe('own');
      expect(r).not.toHaveProperty('url');
      expect(r).not.toHaveProperty('error');
      expect(r.status).toBe('unknown');
    }
    expect(body.heartbeats).toBeUndefined();
  });

  it('shows public callers job counts only, never job names', async () => {
    kv.store.set('hb-summary', JSON.stringify({ total: 3, late: ['posture-monitor'], failed: [] }));
    const body = (await (await call(request('/status'))).json()) as { jobs: unknown };
    expect(body.jobs).toEqual({ total: 3, late: 1, failed: 0 });
    expect(JSON.stringify(body)).not.toContain('posture-monitor');
  });

  it('shows the job names to an authorized caller', async () => {
    kv.store.set('hb-summary', JSON.stringify({ total: 3, late: ['posture-monitor'], failed: [] }));
    const body = (await (await call(request('/status', { headers: bearer(MONITOR_TOKEN) }))).json()) as { jobs: unknown };
    expect(body.jobs).toEqual({ total: 3, late: ['posture-monitor'], failed: [] });
  });

  it('serves public requests from the edge cache so traffic cannot drain KV reads', async () => {
    const first = await call(request('/status'));
    expect(first.headers.get('cache-control')).toBe('public, max-age=60');
    const readsAfterFirst = kv.gets;
    await call(request('/status'));
    expect(kv.gets).toBe(readsAfterFirst);
  });

  it('returns every target with URLs and heartbeats when given MONITOR_TOKEN', async () => {
    await kv.put('hb:db-backup', JSON.stringify({ at: '2026-10-23T00:00:00Z', ok: true, detail: null }));
    const res = await call(request('/status', { headers: bearer(MONITOR_TOKEN) }));
    expect(res.headers.get('cache-control')).toBeNull();
    const body = (await res.json()) as { results: { url?: string }[]; heartbeats: Record<string, unknown> };
    expect(body.results.length).toBe(TARGETS.length);
    expect(body.results.every((r) => r.url?.startsWith('https://'))).toBe(true);
    expect(Object.keys(body.heartbeats).sort()).toEqual(HEARTBEATS.map((h) => h.job).sort());
    expect(body.heartbeats['db-backup']).toMatchObject({ ok: true });
    expect(cache.entries.size).toBe(0);
  });

  it('treats a wrong token as a public request', async () => {
    const body = (await (await call(request('/status', { headers: bearer('wrong') }))).json()) as {
      results: unknown[];
    };
    expect(body.results.length).toBe(TARGETS.filter((t) => t.group === 'own').length);
  });

  it('reads each target from the shard that owns it and flags old probes as stale', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-23T10:07:00Z'));
    const target = TARGETS.find((t) => t.group === 'own' && !t.sleeps)!;
    const owner = targetsForShard(TARGETS, 0, SHARDS).includes(target) ? 0 : 1;
    const other = 1 - owner;
    const state = (status: string, checkedAt: string) => ({
      targets: { [target.name]: { status, consecutiveFailures: 0, since: checkedAt, checkedAt } },
      pendingAlerts: [],
      staleWatch: {},
    });
    await kv.put(`state:${owner}`, JSON.stringify(state('up', '2026-10-23T09:00:00Z')));
    await kv.put(`state:${other}`, JSON.stringify(state('down', '2026-10-23T10:05:00Z')));
    const body = (await (await call(request('/status', { headers: bearer(MONITOR_TOKEN) }))).json()) as {
      results: { name: string; status: string; stale: boolean }[];
    };
    expect(body.results.find((r) => r.name === target.name)).toMatchObject({ status: 'up', stale: true });
  });
});

describe('/check', () => {
  it('is disabled until MONITOR_TOKEN is configured', async () => {
    const res = await call(request('/check'), makeEnv({ MONITOR_TOKEN: '  ' }));
    expect(res.status).toBe(503);
  });

  it('rejects a missing or wrong token', async () => {
    expect((await call(request('/check'))).status).toBe(401);
    expect((await call(request('/check', { headers: bearer('wrong') }))).status).toBe(401);
  });

  it('rejects an invalid shard', async () => {
    for (const shard of ['2', '-1', '0.5', 'x']) {
      const res = await call(request(`/check?shard=${shard}`, { headers: bearer(MONITOR_TOKEN) }));
      expect(res.status).toBe(400);
    }
  });

  it('probes every target of the shard, sleepers included, and writes or sends nothing', async () => {
    failing = new Set(TARGETS.map((t) => t.url));
    const res = await call(request('/check?shard=1', { headers: bearer(MONITOR_TOKEN) }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      shard: number; checked: number; readOnly: boolean; results: { name: string; ok: boolean; error?: string }[];
    };
    const shardTargets = targetsForShard(TARGETS, 1, SHARDS);
    expect(body).toMatchObject({ shard: 1, checked: shardTargets.length, readOnly: true });
    expect(body.results.map((r) => r.name).sort()).toEqual(shardTargets.map((t) => t.name).sort());
    expect(body.results.every((r) => r.ok === false && r.error === 'HTTP 503')).toBe(true);
    expect(probed.sort()).toEqual(shardTargets.map((t) => t.url).sort());
    expect(kv.puts).toEqual([]);
    expect(telegram).toEqual([]);
  });
});

describe('/heartbeat/<job>', () => {
  const beat = (job: string, body: unknown, token = HEARTBEAT_TOKEN, method = 'POST') =>
    request(`/heartbeat/${job}`, { method, headers: bearer(token), body: method === 'POST' ? JSON.stringify(body) : undefined });

  it('accepts POST only', async () => {
    expect((await call(beat('db-backup', null, HEARTBEAT_TOKEN, 'GET'))).status).toBe(405);
  });

  it('is disabled without HEARTBEAT_TOKEN and rejects a wrong token', async () => {
    expect((await call(beat('db-backup', { ok: true }), makeEnv({ HEARTBEAT_TOKEN: undefined }))).status).toBe(503);
    expect((await call(beat('db-backup', { ok: true }, MONITOR_TOKEN))).status).toBe(401);
    expect(kv.puts).toEqual([]);
  });

  it('rejects unknown jobs', async () => {
    expect((await call(beat('not-a-job', { ok: true }))).status).toBe(404);
  });

  it('records a private date-only receipt with bounded retention and no alert', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-02T17:05:00Z')); // 00:05 on 3 December in Bangkok
    const put = vi.spyOn(kv, 'put');
    try {
      const res = await call(beat('apple-health-ingest', { day: '2026-12-02' }, APPLE_HEALTH_RECEIPT_TOKEN));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ recorded: true });
      const key = 'hb:apple-health-ingest:2026-12-02';
      expect(JSON.parse(kv.store.get(key)!)).toEqual({
        at: '2026-12-02T17:05:00.000Z', day: '2026-12-02', ok: true,
      });
      expect(put).toHaveBeenCalledWith(key, expect.any(String), { expirationTtl: 7 * 86_400 });
      for (const headers of [{}, bearer(MONITOR_TOKEN)]) {
        const status = await call(request('/status', { headers }));
        expect(await status.text()).not.toContain('apple-health-ingest');
      }
      expect(telegram).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects unauthorized, malformed, backfilled and future Apple Health receipts', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T00:00:00Z'));
    try {
      const valid = { day: '2026-12-02' };
      expect((await call(beat('apple-health-ingest', valid))).status).toBe(401);
      expect((await call(beat('apple-health-ingest', valid, MONITOR_TOKEN))).status).toBe(401);
      expect((await call(beat('db-backup', { ok: true }, APPLE_HEALTH_RECEIPT_TOKEN))).status).toBe(401);
      expect((await call(beat('apple-health-ingest', valid, APPLE_HEALTH_RECEIPT_TOKEN),
        makeEnv({ APPLE_HEALTH_RECEIPT_TOKEN: undefined }))).status).toBe(503);
      for (const body of [null, [], {}, { day: '2026-12-01' }, { day: '2026-12-03' },
        { day: '2026-12-02', value: 17 }]) {
        expect((await call(beat('apple-health-ingest', body, APPLE_HEALTH_RECEIPT_TOKEN))).status).toBe(400);
      }
      expect((await call(request('/heartbeat/apple-health-ingest', {
        method: 'POST', headers: bearer(APPLE_HEALTH_RECEIPT_TOKEN), body: 'invalid',
      }))).status).toBe(400);
      expect(kv.puts).toEqual([]);
      expect(telegram).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not acknowledge or alert on an Apple Health receipt that could not be stored', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T00:00:00Z'));
    const put = vi.spyOn(kv, 'put').mockRejectedValue(new Error('test-only KV error'));
    const logger = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await call(beat('apple-health-ingest', { day: '2026-12-02' }, APPLE_HEALTH_RECEIPT_TOKEN));
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ recorded: false });
      expect(put).toHaveBeenCalledTimes(2);
      expect(telegram).toEqual([]);
    } finally {
      logger.mockRestore();
      vi.useRealTimers();
    }
  });

  it('records a successful run without alerting', async () => {
    const res = await call(beat('db-backup', { ok: true, databases: 3 }));
    expect(await res.json()).toEqual({ recorded: true });
    const record = JSON.parse(kv.store.get('hb:db-backup')!);
    expect(record).toMatchObject({ ok: true, detail: { ok: true, databases: 3 } });
    expect(telegram).toEqual([]);
  });

  it('alerts straight away on a failed run, listing what failed', async () => {
    await call(beat('db-backup', { ok: false, failed: ['finance', 'tasks'] }));
    expect(JSON.parse(kv.store.get('hb:db-backup')!).ok).toBe(false);
    expect(telegram).toEqual(['[monitor] 🔴 db-backup รันไม่ผ่าน: finance, tasks']);
  });

  it('alerts once per failure streak and once more when the job recovers', async () => {
    await call(beat('db-backup', { ok: false, failed: ['convert'] }));
    await call(beat('db-backup', { ok: false, failed: ['convert'] }));
    await call(beat('db-backup', { ok: false, failed: ['convert', 'drain'] }));
    await call(beat('db-backup', { ok: true }));
    await call(beat('db-backup', { ok: true }));
    expect(telegram).toEqual([
      '[monitor] 🔴 db-backup รันไม่ผ่าน: convert',
      '[monitor] 🔴 db-backup รันไม่ผ่าน: convert, drain',
      '[monitor] 🟢 db-backup กลับมาปกติ',
    ]);
  });

  it('pushes a failed run to ntfy when Telegram refuses it, once', async () => {
    telegramUp = false;
    const env = makeEnv(NTFY);
    await call(beat('db-backup', { ok: false, failed: ['finance'] }), env);
    await call(beat('db-backup', { ok: true }), env);
    expect(ntfy).toEqual(['🔴 db-backup รันไม่ผ่าน: finance', '🟢 db-backup กลับมาปกติ']);
    expect(telegram).toEqual([]);
  });

  it('sends nothing to ntfy while Telegram works', async () => {
    await call(beat('db-backup', { ok: false, failed: ['finance'] }), makeEnv(NTFY));
    expect(telegram).toEqual(['[monitor] 🔴 db-backup รันไม่ผ่าน: finance']);
    expect(ntfy).toEqual([]);
  });

  it('a job with failuresBeforeAlert 2 stays quiet for one failed run and its recovery', async () => {
    await call(beat('credits-worker', { ok: false, failed: ['relay'] }));
    expect(JSON.parse(kv.store.get('hb:credits-worker')!)).toMatchObject({ ok: false, streak: 1, held: true, alerted: false });
    await call(beat('credits-worker', { ok: true }));
    expect(telegram).toEqual([]);
  });

  it('a job with failuresBeforeAlert 2 alerts on the second failure in a row, then recovers loudly', async () => {
    const first = await call(beat('credits-worker', { ok: false, failed: ['relay'] }));
    expect(first.status).toBe(200); // held, not undelivered: no 503 retry
    await call(beat('credits-worker', { ok: false, failed: ['relay'] }));
    await call(beat('credits-worker', { ok: false, failed: ['relay'] }));
    await call(beat('credits-worker', { ok: true }));
    expect(telegram).toEqual(['[monitor] 🔴 credits-worker รันไม่ผ่าน: relay', '[monitor] 🟢 credits-worker กลับมาปกติ']);
  });

  it('a new streak parks behind an earlier streak still parked, so the last message is the latest state', async () => {
    // review on 88ee076: old failure + old recovery parked, then the job fails again with Telegram back.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-16T03:00:00Z'));
    telegramUp = false;
    await call(beat('db-backup', { ok: false, failed: ['x'] }));
    vi.setSystemTime(new Date('2026-11-16T03:01:00Z'));
    await call(beat('db-backup', { ok: true }));
    telegramUp = true;
    vi.setSystemTime(new Date('2026-11-16T03:02:00Z'));
    await call(beat('db-backup', { ok: false, failed: ['x'] }));
    expect(telegram).toEqual([]);
    const parked = [...kv.store.keys()].filter((k) => k.startsWith('hbalert:db-backup:')).sort();
    expect(parked.map((k) => kv.store.get(k))).toEqual([
      '🔴 db-backup รันไม่ผ่าน: x',
      '🟢 db-backup กลับมาปกติ',
      '🔴 db-backup รันไม่ผ่าน: x',
    ]);
  });

  it('sends the recovery only after the ok record is stored', async () => {
    await call(beat('db-backup', { ok: false, failed: ['x'] }));
    const put = kv.put.bind(kv);
    vi.spyOn(kv, 'put').mockImplementation(async (key: string, value: string) => {
      if (key === 'hb:db-backup') throw new Error('KV PUT failed');
      return put(key, value);
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await call(beat('db-backup', { ok: true }));
    expect(res.status).toBe(503);
    expect(telegram).toEqual(['[monitor] 🔴 db-backup รันไม่ผ่าน: x']);  // no 'recovered' over a failed record
  });

  it('alerts again when the earlier alert of the streak was never delivered', async () => {
    await kv.put('hb:db-backup', JSON.stringify({ at: new Date().toISOString(), ok: false, detail: { ok: false, failed: ['x'] }, alerted: false }));
    await call(beat('db-backup', { ok: false, failed: ['x'] }));
    expect(telegram).toEqual(['[monitor] 🔴 db-backup รันไม่ผ่าน: x']);
    expect(JSON.parse(kv.store.get('hb:db-backup')!).alerted).toBe(true);
  });

  it('still alerts when the previous record cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(kv, 'get').mockRejectedValue(new Error('KV GET failed'));
    await call(beat('db-backup', { ok: false }));
    expect(telegram).toEqual(['[monitor] 🔴 db-backup รันไม่ผ่าน']);
  });

  it('parks the recovery behind a parked failed alert and sends it second', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-16T03:00:00Z'));
    telegramUp = false;
    await call(beat('db-backup', { ok: false, failed: ['x'] }));
    vi.setSystemTime(new Date('2026-11-16T03:01:00Z'));
    await call(beat('db-backup', { ok: true }));
    const parked = [...kv.store.keys()].filter((k) => k.startsWith('hbalert:db-backup:')).sort();
    expect(parked.map((k) => kv.store.get(k))).toEqual(['🔴 db-backup รันไม่ผ่าน: x', '🟢 db-backup กลับมาปกติ']);
    expect(telegram).toEqual([]);
  });

  it('keeps the parked state for the whole streak when a later failure was sent', async () => {
    // Distinct times: parked keys sort by timestamp, and two in the same millisecond would sort by uuid.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-16T03:00:00Z'));
    telegramUp = false;
    await call(beat('db-backup', { ok: false, failed: ['a'] }));
    telegramUp = true;
    vi.setSystemTime(new Date('2026-11-16T03:01:00Z'));
    await call(beat('db-backup', { ok: false, failed: ['a', 'b'] }));
    vi.setSystemTime(new Date('2026-11-16T03:02:00Z'));
    await call(beat('db-backup', { ok: true }));
    // 'a' is still parked, so the later failure and the recovery park behind it: the job's order holds.
    expect(telegram).toEqual([]);
    const parked = [...kv.store.keys()].filter((k) => k.startsWith('hbalert:db-backup:')).sort();
    expect(parked.map((k) => kv.store.get(k))).toEqual([
      '🔴 db-backup รันไม่ผ่าน: a',
      '🔴 db-backup รันไม่ผ่าน: a, b',
      '🟢 db-backup กลับมาปกติ',
    ]);
  });

  it('counts a body that is not JSON as a failed run', async () => {
    await call(request('/heartbeat/restore-drill', { method: 'POST', headers: bearer(HEARTBEAT_TOKEN), body: 'oops' }));
    expect(JSON.parse(kv.store.get('hb:restore-drill')!)).toMatchObject({ ok: false, detail: null });
    expect(telegram).toEqual(['[monitor] 🔴 restore-drill รันไม่ผ่าน']);
  });

  it('skips the KV write for a good run while the last good record is younger than its grace', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-12T12:00:00Z'));
    // job-capture: maxAgeHours 13, grace min(6.5 h, 1 h) = 1 h
    await kv.put('hb:job-capture', JSON.stringify({ at: '2026-11-12T11:20:00Z', ok: true }));
    kv.puts = [];
    expect(await (await call(beat('job-capture', { ok: true }))).json()).toEqual({ recorded: true });
    expect(kv.puts).toEqual([]);
    vi.setSystemTime(new Date('2026-11-12T12:21:00Z')); // 1 h + 1 min after the record
    await call(beat('job-capture', { ok: true }));
    expect(kv.puts).toEqual(['hb:job-capture']);
  });

  it('records a new verified Bronze observation during grace and keeps it over a replay', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-02T19:28:37Z'));
    const previous = { observed_at: '2026-12-02T18:25:59+00:00', datasets: { feed_items: 7, feed_runs: 8 } };
    const current = { observed_at: '2026-12-02T19:26:01Z', datasets: { feed_items: 9, feed_runs: 10 } };
    await kv.put('hb:open-feeds', JSON.stringify({
      at: '2026-12-02T18:32:37Z', ok: true, detail: { bronze_snapshot: previous },
    }));
    kv.puts = [];
    const accepted = await call(beat('open-feeds', { ok: true, bronze_snapshot: current }));
    expect(await accepted.json()).toEqual({ recorded: true });
    expect(kv.puts).toEqual(['hb:open-feeds']);
    expect(JSON.parse(kv.store.get('hb:open-feeds')!).detail.bronze_snapshot).toEqual(current);

    await call(beat('open-feeds', { ok: true, bronze_snapshot: current }));
    vi.setSystemTime(new Date('2026-12-02T21:00:00Z'));
    await call(beat('open-feeds', { ok: true, bronze_snapshot: previous }));
    expect(kv.puts).toEqual(['hb:open-feeds']);
    expect(JSON.parse(kv.store.get('hb:open-feeds')!).detail.bronze_snapshot).toEqual(current);
  });

  it('records the first verified daily Bronze snapshot during grace', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-02T03:25:00Z'));
    await kv.put('hb:github-activity', JSON.stringify({ at: '2026-12-02T03:12:00Z', ok: true }));
    kv.puts = [];
    const snapshot = { snapshot_date: '2026-12-02', datasets: { github_repos: 4, github_events: 0 } };
    await call(beat('github-activity', { ok: true, bronze_snapshot: snapshot }));
    expect(kv.puts).toEqual(['hb:github-activity']);
    expect(JSON.parse(kv.store.get('hb:github-activity')!).detail.bronze_snapshot).toEqual(snapshot);
  });

  it('always writes a failed run and the first good run after it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-12T12:00:00Z'));
    await kv.put('hb:job-capture', JSON.stringify({ at: '2026-11-12T11:59:00Z', ok: true }));
    kv.puts = [];
    await call(beat('job-capture', { ok: false }));
    await call(beat('job-capture', { ok: true }));
    expect(kv.puts).toEqual(['hb:job-capture', 'hb:job-capture']);
  });

  it('bounds the failed-run text so Telegram accepts it', async () => {
    await call(beat('db-backup', { ok: false, failed: ['x'.repeat(5000)] }));
    expect(telegram.length).toBe(1);
    expect(telegram[0].length).toBeLessThanOrEqual(4096);
    expect([...kv.store.keys()].some((k) => k.startsWith('hbalert:'))).toBe(false);
  });

  it('still alerts a failed run when KV refuses the heartbeat write', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(kv, 'put').mockRejectedValue(new Error('KV PUT failed: 429 Too Many Requests'));
    const response = await call(beat('db-backup', { ok: false }));
    expect(response.status).toBe(503);
    expect(telegram).toEqual(['[monitor] 🔴 db-backup รันไม่ผ่าน']);
  }, 10_000);

  it('answers 503 when a failed-run alert could be neither sent nor parked', async () => {  // review on 0f3e222
    vi.spyOn(console, 'error').mockImplementation(() => {});
    telegramUp = false;
    const put = kv.put.bind(kv);
    vi.spyOn(kv, 'put').mockImplementation(async (k: string, v: string) => {
      if (k.startsWith('hbalert:')) throw new Error('KV PUT failed: 429');
      return put(k, v);
    });
    const response = await call(beat('db-backup', { ok: false }));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ recorded: true, alerted: false });
  }, 10_000);

  it('never logs the bot token when the Telegram call throws', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('fetch failed: https://api.telegram.org/bot123:test/sendMessage');
    }));
    await call(beat('db-backup', { ok: false }));
    expect(JSON.stringify(errors.mock.calls)).not.toContain('123:test');
  });

  it('parks the alert under its own key when Telegram is down', async () => {
    telegramUp = false;
    await call(beat('job-capture', { ok: false }));
    const parked = [...kv.store.keys()].filter((k) => k.startsWith('hbalert:job-capture:'));
    expect(parked.length).toBe(1);
    expect(kv.store.get(parked[0])).toBe('🔴 job-capture รันไม่ผ่าน');
  });
});

describe('scheduled', () => {
  const runCron = async (cron: string, env: Env = makeEnv(), scheduledTime = Date.now()) => {
    const { ctx, settle } = makeCtx();
    await worker.scheduled({ cron, scheduledTime, type: 'scheduled' } as ScheduledEvent, env, ctx);
    await settle();
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
  });

  it('runs the second cron as shard 1 and skips sleeping services outside their hourly slot', async () => {
    vi.setSystemTime(new Date('2026-10-23T10:07:00Z'));
    await runCron('2-59/5 * * * *');
    const due = targetsForShard(TARGETS, 1, SHARDS).filter((t) => !t.sleeps);
    expect(probed.sort()).toEqual(due.map((t) => t.url).sort());
    const state = JSON.parse(kv.store.get('state:1')!);
    expect(Object.keys(state.targets).sort()).toEqual(due.map((t) => t.name).sort());
    expect(kv.store.has('state:0')).toBe(false);
    expect(telegram).toEqual([]);
  });

  it('picks the sleepers by the scheduled slot, so a late start still probes them', async () => {
    vi.setSystemTime(new Date('2026-10-23T10:06:00Z')); // the :02 tick started 4 min late
    await runCron('2-59/5 * * * *', makeEnv(), Date.parse('2026-10-23T10:02:00Z'));
    const all = targetsForShard(TARGETS, 1, SHARDS);
    expect(all.some((t) => t.sleeps)).toBe(true);
    expect(probed.sort()).toEqual(all.map((t) => t.url).sort());
  });

  it('alerts after two failures in a row, then on recovery', async () => {
    const target = targetsForShard(TARGETS, 1, SHARDS).find((t) => !t.sleeps)!;
    failing = new Set([target.url]);
    vi.setSystemTime(new Date('2026-10-23T10:07:00Z'));
    await runCron('2-59/5 * * * *');
    expect(telegram).toEqual([]);
    vi.setSystemTime(new Date('2026-10-23T10:12:00Z'));
    await runCron('2-59/5 * * * *');
    expect(telegram).toEqual([`[monitor] 🔴 ${target.name} ล่ม (HTTP 503)`]);
    failing = new Set();
    vi.setSystemTime(new Date('2026-10-23T10:17:00Z'));
    await runCron('2-59/5 * * * *');
    expect(telegram[1]).toBe(`[monitor] 🟢 ${target.name} กลับมาแล้ว · ล่ม 5 นาที`);
  });

  it('keeps an undelivered alert queued until Telegram accepts it', async () => {
    const target = targetsForShard(TARGETS, 1, SHARDS).find((t) => !t.sleeps)!;
    failing = new Set([target.url]);
    telegramUp = false;
    for (const minute of ['07', '12']) {
      vi.setSystemTime(new Date(`2026-10-23T10:${minute}:00Z`));
      await runCron('2-59/5 * * * *');
    }
    expect(JSON.parse(kv.store.get('state:1')!).pendingAlerts).toEqual([`🔴 ${target.name} ล่ม (HTTP 503)`]);
    telegramUp = true;
    vi.setSystemTime(new Date('2026-10-23T10:17:00Z'));
    await runCron('2-59/5 * * * *');
    expect(telegram).toEqual([`[monitor] 🔴 ${target.name} ล่ม (HTTP 503)`]);
    expect(JSON.parse(kv.store.get('state:1')!).pendingAlerts).toEqual([]);
  });

  it('pushes an alert Telegram refuses to ntfy once, and keeps it queued for Telegram', async () => {
    const target = targetsForShard(TARGETS, 1, SHARDS).find((t) => !t.sleeps)!;
    failing = new Set([target.url]);
    telegramUp = false;
    for (const minute of ['07', '12', '17', '22']) {
      vi.setSystemTime(new Date(`2026-10-23T10:${minute}:00Z`));
      await runCron('2-59/5 * * * *', makeEnv(NTFY));
    }
    expect(ntfy).toEqual([`🔴 ${target.name} ล่ม (HTTP 503)`]);
    expect(JSON.parse(kv.store.get('state:1')!).pendingAlerts).toEqual([`🔴 ${target.name} ล่ม (HTTP 503)`]);
  });

  it.each([
    ['a rejected JSON response', () => Response.json({ ok: false, description: 'private provider text' })],
    ['an invalid JSON response', () => new Response('<html>unavailable</html>')],
    ['an empty JSON receipt', () => Response.json(null)],
    ['a non-boolean receipt', () => Response.json({ ok: 'true' })],
  ])('keeps a heartbeat alert through HTTP 200 with %s until Telegram accepts it', async (_name, reply) => {
    vi.setSystemTime(new Date('2026-10-23T10:07:00Z'));
    for (const h of HEARTBEATS) await kv.put(`hb:${h.job}`, JSON.stringify({ at: '2026-10-23T10:00:00Z', ok: true }));
    telegramReply = reply;
    const res = await call(request('/heartbeat/db-backup', {
      method: 'POST', headers: bearer(HEARTBEAT_TOKEN), body: JSON.stringify({ ok: false, failed: ['fixture'] }),
    }));
    expect(await res.json()).toEqual({ recorded: true });
    const keys = [...kv.store.keys()].filter((key) => key.startsWith('hbalert:db-backup:'));
    expect(keys).toHaveLength(1);
    await runCron('*/5 * * * *');
    expect(kv.store.has(keys[0])).toBe(true);
    expect(telegram).toEqual([]);
    telegramReply = undefined;
    await runCron('*/5 * * * *');
    expect(kv.store.has(keys[0])).toBe(false);
    expect(telegram).toEqual(['[monitor] 🔴 db-backup รันไม่ผ่าน: fixture']);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('private provider text');
  });

  it('a parked alert Telegram refuses does not block the next one', async () => {
    vi.setSystemTime(new Date('2026-10-23T10:07:00Z'));
    for (const h of HEARTBEATS) await kv.put(`hb:${h.job}`, JSON.stringify({ at: '2026-10-23T10:00:00Z', ok: true }));
    await kv.put('hbalert:a:1:a', '🔴 REFUSE me');
    await kv.put('hbalert:b:1:b', '🔴 job-b รันไม่ผ่าน');
    await runCron('*/5 * * * *');
    expect(telegram).toContain('[monitor] 🔴 job-b รันไม่ผ่าน');
    expect(kv.store.has('hbalert:b:1:b')).toBe(false);
  });

  it('sends a parked recovery only after the same job\'s older parked failure', async () => {
    vi.setSystemTime(new Date('2026-10-23T10:07:00Z'));
    for (const h of HEARTBEATS) await kv.put(`hb:${h.job}`, JSON.stringify({ at: '2026-10-23T10:00:00Z', ok: true }));
    await kv.put('hbalert:job-b:2:b', '🟢 job-b กลับมาปกติ');
    await kv.put('hbalert:job-b:1:a', '🔴 REFUSE job-b รันไม่ผ่าน');
    await runCron('*/5 * * * *');
    expect(telegram.filter((t) => t.includes('job-b'))).toEqual([]);  // failure refused: recovery waits
    expect(kv.store.has('hbalert:job-b:2:b')).toBe(true);
    await kv.put('hbalert:job-b:1:a', '🔴 job-b รันไม่ผ่าน');
    await runCron('*/5 * * * *');
    expect(telegram.filter((t) => t.includes('job-b'))).toEqual(['[monitor] 🔴 job-b รันไม่ผ่าน', '[monitor] 🟢 job-b กลับมาปกติ']);
  });

  it('refused alerts of one job parked over an hour cannot starve its newer failures', async () => {  // review on 88ee076
    vi.setSystemTime(new Date('2026-10-23T10:07:00Z'));
    for (const h of HEARTBEATS) await kv.put(`hb:${h.job}`, JSON.stringify({ at: '2026-10-23T10:00:00Z', ok: true }));
    const old = Date.parse('2026-10-23T08:00:00Z');
    for (const n of [1, 2, 3]) await kv.put(`hbalert:job-e:${old + n}:x`, `🔴 REFUSE job-e ${n}`);
    await kv.put(`hbalert:job-e:${Date.parse('2026-10-23T10:05:00Z')}:x`, '🔴 job-e new');
    await runCron('*/5 * * * *');
    expect(telegram).toContain('[monitor] 🔴 job-e new');
  });

  it('rotates stuck failures of one job so a fourth behind three refused ones is still tried', async () => {
    // review on be2cda2: all parked over an hour, the first three refused every run.
    const old = Date.parse('2026-10-23T08:00:00Z');
    for (const n of [1, 2, 3]) await kv.put(`hbalert:job-g:${old + n}:f:x`, `🔴 REFUSE job-g ${n}`);
    await kv.put(`hbalert:job-g:${old + 4}:f:x`, '🔴 job-g 4');
    for (const h of HEARTBEATS) await kv.put(`hb:${h.job}`, JSON.stringify({ at: '2026-10-23T10:00:00Z', ok: true }));
    for (const minute of ['07', '12', '17', '22', '27']) {
      vi.setSystemTime(new Date(`2026-10-23T10:${minute}:00Z`));
      await runCron('*/5 * * * *');
    }
    expect(telegram).toContain('[monitor] 🔴 job-g 4');
  });

  it('reads parked values only for the alerts it tries', async () => {
    vi.setSystemTime(new Date('2026-10-23T10:07:00Z'));
    for (const h of HEARTBEATS) await kv.put(`hb:${h.job}`, JSON.stringify({ at: '2026-10-23T10:00:00Z', ok: true }));
    let before = kv.gets;
    await runCron('*/5 * * * *');
    const baseline = kv.gets - before;  // the run's own reads with nothing parked
    const at = Date.parse('2026-10-23T10:06:00Z');
    for (let n = 0; n < 40; n++) await kv.put(`hbalert:job-h:${at + n}:f:x`, '🔴 REFUSE job-h');
    before = kv.gets;
    await runCron('*/5 * * * *');
    expect(kv.gets - before - baseline).toBeLessThanOrEqual(3);  // only the three it tried, not all 40
  });

  it('drains a long parked queue of one job in order', async () => {
    for (const h of HEARTBEATS) await kv.put(`hb:${h.job}`, JSON.stringify({ at: '2026-10-23T10:00:00Z', ok: true }));
    const at = Date.parse('2026-10-23T10:06:00Z');  // parked just now: not yet stuck, so strictly oldest first
    for (const n of [1, 2, 3, 4, 5]) await kv.put(`hbalert:job-c:${at + n}:f:x`, `🔴 job-c ${n}`);
    await kv.put(`hbalert:job-c:${at + 6}:r:x`, '🟢 job-c กลับมาปกติ');
    for (const minute of ['07', '12', '17']) {
      vi.setSystemTime(new Date(`2026-10-23T10:${minute}:00Z`));
      await runCron('*/5 * * * *');
    }
    expect(telegram.filter((t) => t.includes('job-c'))).toEqual(
      [1, 2, 3, 4, 5].map((n) => `[monitor] 🔴 job-c ${n}`).concat('[monitor] 🟢 job-c กลับมาปกติ'));
  });

  it('more refused parked alerts than one run tries cannot starve the ones after them', async () => {  // review on 0f3e222
    for (const h of HEARTBEATS) await kv.put(`hb:${h.job}`, JSON.stringify({ at: '2026-10-23T10:00:00Z', ok: true }));
    for (const k of ['a', 'b', 'c']) await kv.put(`hbalert:${k}:1:${k}`, '🔴 REFUSE me');
    await kv.put('hbalert:d:1:d', '🔴 job-d รันไม่ผ่าน');
    for (const minute of ['07', '12', '17', '22']) {  // four runs, a new offset each
      vi.setSystemTime(new Date(`2026-10-23T10:${minute}:00Z`));
      await runCron('*/5 * * * *');
    }
    expect(telegram).toContain('[monitor] 🔴 job-d รันไม่ผ่าน');
    expect(kv.store.has('hbalert:d:1:d')).toBe(false);
  });

  it('parked alerts past the first list page are reached too', async () => {  // review on 3da5a95
    for (const h of HEARTBEATS) await kv.put(`hb:${h.job}`, JSON.stringify({ at: '2026-10-23T10:00:00Z', ok: true }));
    for (let n = 0; n < 150; n++) await kv.put(`hbalert:a:${String(n).padStart(3, '0')}:a`, '🔴 REFUSE me');
    await kv.put('hbalert:z:1:z', '🔴 job-z รันไม่ผ่าน');  // sorts after every refused key
    let delivered = false;
    for (let run = 0; run < 160 && !delivered; run++) {
      vi.setSystemTime(new Date(Date.parse('2026-10-23T10:07:00Z') + run * 300_000));
      kv.lists = 0;
      await runCron('*/5 * * * *');
      expect(kv.lists).toBeLessThanOrEqual(4);  // 2 parked pages + at most one other list call
      delivered = !kv.store.has('hbalert:z:1:z');
    }
    expect(delivered).toBe(true);
  });

  it('writes an unchanged shard state at most every 10 minutes, and at once on any real change', async () => {
    const target = targetsForShard(TARGETS, 1, SHARDS).find((t) => !t.sleeps)!;
    const writes = () => kv.puts.filter((k) => k === 'state:1').length;
    vi.setSystemTime(new Date('2026-10-23T10:07:00Z'));
    await runCron('2-59/5 * * * *');
    expect(writes()).toBe(1);
    vi.setSystemTime(new Date('2026-10-23T10:12:00Z'));
    await runCron('2-59/5 * * * *'); // only latency/checkedAt moved
    expect(writes()).toBe(1);
    vi.setSystemTime(new Date('2026-10-23T10:17:00Z'));
    await runCron('2-59/5 * * * *'); // 10 min since the last write
    expect(writes()).toBe(2);
    failing = new Set([target.url]);
    vi.setSystemTime(new Date('2026-10-23T10:22:00Z'));
    await runCron('2-59/5 * * * *'); // a failure counter changed: write now
    expect(writes()).toBe(3);
    expect(JSON.parse(kv.store.get('state:1')!).targets[target.name].consecutiveFailures).toBe(1);
  });

  it('a target that stays down does not force a write every run', async () => {
    const target = targetsForShard(TARGETS, 1, SHARDS).find((t) => !t.sleeps)!;
    failing = new Set([target.url]);
    const writes = () => kv.puts.filter((k) => k === 'state:1').length;
    for (const minute of ['07', '12', '17', '22']) {  // down from :12 on
      vi.setSystemTime(new Date(`2026-10-23T10:${minute}:00Z`));
      await runCron('2-59/5 * * * *');
    }
    // :07 first, :12 down, :17 nothing new (skip), :22 10 min since :12
    expect(writes()).toBe(3);
  });

  it('writes the state whenever a sleeping service was probed', async () => {
    const sleeper = targetsForShard(TARGETS, 1, SHARDS).find((t) => t.sleeps);
    if (!sleeper) return;
    vi.setSystemTime(new Date('2026-10-23T09:57:00Z'));
    await runCron('2-59/5 * * * *');
    const writes = () => kv.puts.filter((k) => k === 'state:1').length;
    const before = writes();
    for (const minute of ['02', '07']) {  // the hourly slot of sleepers is in this window
      vi.setSystemTime(new Date(`2026-10-23T10:${minute}:00Z`));
      await runCron('2-59/5 * * * *');
    }
    const state = JSON.parse(kv.store.get('state:1')!);
    expect(state.targets[sleeper.name]?.checkedAt >= '2026-10-23T10:00:00Z').toBe(true);
    expect(writes()).toBeGreaterThan(before);
  });

  it('on shard 0, alerts once for a heartbeat that never reported and delivers parked alerts', async () => {
    vi.setSystemTime(new Date('2026-10-23T10:07:00Z'));
    for (const h of HEARTBEATS) {
      if (h.job !== 'db-backup') await kv.put(`hb:${h.job}`, JSON.stringify({ at: '2026-10-23T10:00:00Z', ok: true }));
    }
    await kv.put('hbalert:tma:1:a', '🔴 db-backup-tma รันไม่ผ่าน');
    await runCron('*/5 * * * *');
    expect(telegram).toEqual([
      '[monitor] 🟡 db-backup ไม่รายงานเกิน 26 ชม. · ยังไม่เคยรายงาน',
      '[monitor] 🔴 db-backup-tma รันไม่ผ่าน',
    ]);
    expect(kv.store.has('hbstale:db-backup')).toBe(true);
    expect(kv.store.has('hbalert:tma:1:a')).toBe(false);

    vi.setSystemTime(new Date('2026-10-23T10:12:00Z'));
    await runCron('*/5 * * * *');
    expect(telegram.length).toBe(2);
  });

  it("reminds once a day, in the 08:00 Bangkok hour, about jobs that are still failing (MON-01)", async () => {
    vi.setSystemTime(new Date("2026-10-23T01:05:00Z"));
    kv.store.set("hb:db-backup", JSON.stringify({ at: "2026-10-23T00:05:00Z", ok: false, detail: { ok: false, failed: ["x"] },
      alerted: true, streak: 4 }));
    await runCron("*/5 * * * *");
    const reminders = () => telegram.filter((t) => t.includes("ยังไม่ผ่าน"));
    expect(reminders()).toHaveLength(1);
    expect(reminders()[0]).toContain("db-backup (ล้ม 4 รอบติด)");
    expect(kv.store.get("hb-failed-reminder")).toBe("2026-10-23");
    vi.setSystemTime(new Date("2026-10-23T01:10:00Z"));
    await runCron("*/5 * * * *");
    expect(reminders()).toHaveLength(1);
  });

  it.each(['record', 'record shape', 'marker', 'marker shape'] as const)('continues shard 0 when one heartbeat %s is unavailable', async (fault) => {
    vi.setSystemTime(new Date('2026-10-23T10:07:00Z'));
    const healthy = JSON.stringify({ at: '2026-10-23T10:00:00Z', ok: true });
    for (const h of HEARTBEATS) if (h.job !== 'db-backup') await kv.put(`hb:${h.job}`, healthy);
    const previousSummary = JSON.stringify({ total: HEARTBEATS.length, late: [], failed: [] });
    await kv.put('hb-summary', previousSummary);
    await kv.put('hbalert:job-capture:1:a', '🔴 parked incident');
    const errors = vi.mocked(console.error);
    if (fault === 'record') await kv.put('hb:job-capture', 'not valid heartbeat JSON');
    if (fault === 'record shape') await kv.put('hb:job-capture', JSON.stringify({ at: 'invalid date', ok: 'true' }));
    if (fault === 'marker shape') await kv.put('hbstale:job-capture', 'invalid date');
    const get = kv.get.bind(kv);
    const reads = vi.spyOn(kv, 'get').mockImplementation((key, type) => {
      if (fault === 'marker' && key === 'hbstale:job-capture') throw new Error('private KV failure');
      return get(key, type);
    });
    await runCron('*/5 * * * *');
    expect(kv.store.get('hb-summary')).toBe(previousSummary);
    expect(kv.store.has('state:0')).toBe(true);
    expect(kv.store.get('hbstale:job-capture')).toBe(fault === 'marker shape' ? 'invalid date' : undefined);
    expect(telegram).toEqual([
      '[monitor] 🟡 db-backup ไม่รายงานเกิน 26 ชม. · ยังไม่เคยรายงาน',
      '[monitor] 🔴 parked incident',
    ]);
    expect(errors).toHaveBeenCalled();
    expect(JSON.stringify(errors.mock.calls)).not.toContain('private KV failure');
    reads.mockRestore();
    await kv.put('hb:job-capture', healthy);
    if (fault === 'marker shape') await kv.delete('hbstale:job-capture');
    // Heartbeat records are read at most every 15 minutes (HEARTBEAT_SCAN_MS).
    vi.setSystemTime(new Date('2026-10-23T10:22:00Z'));
    await runCron('*/5 * * * *');
    expect(JSON.parse(kv.store.get('hb-summary')!).late).toEqual(['db-backup']);
    expect(telegram).toHaveLength(2);
  });

  it('reads heartbeat records at most every 15 minutes (MON-07 KV read budget)', async () => {
    vi.setSystemTime(new Date('2026-10-23T10:07:00Z'));
    for (const h of HEARTBEATS) await kv.put(`hb:${h.job}`, JSON.stringify({ at: '2026-10-23T10:00:00Z', ok: true }));
    const reads = vi.spyOn(kv, 'get');
    const hbReads = () => reads.mock.calls.filter(([key]) => String(key).startsWith('hb:')).length;
    await runCron('*/5 * * * *');
    expect(hbReads()).toBe(HEARTBEATS.length);
    for (const minute of ['12', '17']) {
      vi.setSystemTime(new Date(`2026-10-23T10:${minute}:00Z`));
      await runCron('*/5 * * * *');
    }
    expect(hbReads()).toBe(HEARTBEATS.length);
    vi.setSystemTime(new Date('2026-10-23T10:22:00Z'));
    await runCron('*/5 * * * *');
    expect(hbReads()).toBe(2 * HEARTBEATS.length);
    reads.mockRestore();
  });

  it('drains parked alerts even if a stale marker cannot be written', async () => {
    vi.setSystemTime(new Date('2026-10-23T10:07:00Z'));
    for (const h of HEARTBEATS) if (h.job !== 'db-backup') await kv.put(`hb:${h.job}`, JSON.stringify({ at: '2026-10-23T10:00:00Z', ok: true }));
    await kv.put('hbalert:job-capture:1:a', '🔴 parked incident');
    const put = kv.put.bind(kv);
    vi.spyOn(kv, 'put').mockImplementation((key, value) => {
      if (key === 'hbstale:db-backup') throw new Error('temporary write failure');
      return put(key, value);
    });
    await runCron('*/5 * * * *');
    expect(kv.store.has('state:0')).toBe(true);
    expect(kv.store.has('hbalert:job-capture:1:a')).toBe(false);
    expect(telegram.at(-1)).toBe('[monitor] 🔴 parked incident');
  });
});

describe('with SENTRY_DSN set (real @sentry/cloudflare wrapper)', () => {
  it('still serves /status and the heartbeat route unchanged', async () => {
    const env = makeEnv({ SENTRY_DSN: 'https://public@o0.ingest.sentry.io/1' });
    const status = (await (await call(request('/status'), env)).json()) as { results: unknown[] };
    expect(status.results.length).toBe(TARGETS.filter((t) => t.group === 'own').length);
    const res = await call(
      request('/heartbeat/db-backup', { method: 'POST', headers: bearer(HEARTBEAT_TOKEN), body: '{"ok":true}' }),
      env,
    );
    expect(await res.json()).toEqual({ recorded: true });
    expect(probed.filter((u) => u.includes('sentry.io'))).toEqual([]);
  });
});

describe('/agent-runs', () => {
  const report = {
    schema: 'solo-empire.agent-run-report.v1',
    generated: 1_798_000_000,
    states: ['working'],
    hosts: [{ host: 'wsl', read: true, note: '', providers: [] }],
    runs: [{ run_id: 'wsl-20261224t163213-1-abcd', state: 'working', host: 'wsl', repo: 'o/private' }],
  };
  const as = (who?: string): Record<string, string> => (who ? { Authorization: ['Bearer', who].join(' ') } : {});
  const call = (init: RequestInit, env = makeEnv()) =>
    worker.fetch!(new Request(`${ORIGIN}/agent-runs`, init) as never, env, {} as never) as Promise<Response>;
  const post = (body: unknown, who = HEARTBEAT_TOKEN) =>
    call({ method: 'POST', headers: as(who), body: typeof body === 'string' ? body : JSON.stringify(body) });
  const get = (who?: string, env = makeEnv()) => call({ headers: as(who) }, env);

  it('gives the latest report to the holder of the monitor token only', async () => {
    expect((await get(MONITOR_TOKEN)).status).toBe(404);
    expect((await post(report)).status).toBe(200);
    const read = await get(MONITOR_TOKEN);
    expect(read.status).toBe(200);
    expect(read.headers.get('Cache-Control')).toBe('no-store');
    expect(await read.json()).toEqual({ ...report, received_at: expect.any(Number) });
    for (const who of [undefined, 'wrong', HEARTBEAT_TOKEN]) {
      const refused = await get(who);
      expect(refused.status).toBe(401);
      expect(await refused.text()).not.toContain('private');
    }
    expect((await get(undefined, makeEnv({ MONITOR_TOKEN: undefined }))).status).toBe(503);
    expect((await call({ method: 'DELETE', headers: as(MONITOR_TOKEN) })).status).toBe(405);
  });

  it('takes a report from the reporting machine only', async () => {
    expect((await post(report, MONITOR_TOKEN)).status).toBe(401);
    expect((await post(report, 'wrong')).status).toBe(401);
    expect(kv.puts).toEqual([]);
  });

  it('refuses a body of another shape or size and keeps the last good one', async () => {
    await post(report);
    const bad = ['not json', [], { ...report, schema: 'v2' }, { ...report, generated: 'now' }, { ...report, hosts: [{}] },
      { ...report, hosts: [{ host: 'mac', read: false }] }, { ...report, states: undefined },
      ...[{ task_number: 1.5 }, { task_number: 1e20 }, { title: 1 }, { created: 'now' }, { remote: [] }, { remote: { url: 1 } }, { pr_now: { ci: 1 } },
        { fallbacks: [1] }, { hidden: 'yes' }].map((more) => ({ ...report, runs: [{ ...report.runs[0], ...more }] })),
      { ...report, runs: [{ run_id: 1 }] }, { ...report, runs: Array(101).fill(report.runs[0]) }];
    for (const body of bad) expect((await post(body)).status).toBe(400);
    expect((await post({ ...report, note: 'x'.repeat(300_000) })).status).toBe(413);
    expect(await (await get(MONITOR_TOKEN)).json()).toEqual({ ...report, received_at: expect.any(Number) });
  });

  it('takes missing, null and later added fields of a run', async () => {
    const run = { ...report.runs[0], task_number: null, remote: null, pr_now: null, fallbacks: [], ended: null, added_later: { x: 1 } };
    expect((await post({ ...report, runs: [run] })).status).toBe(200);
  });

  it('leaves the write budget to the checks when reports come too often', async () => {
    const start = Math.floor(Date.now() / 1000);
    const at = async (generated: number) => (await post({ ...report, generated })).status;
    expect(await at(start + 3600)).toBe(429);
    expect(await at(start - 9000)).toBe(200);
    // whatever time the sender writes on it
    for (const again of [start - 8000, start - 600, start]) expect(await at(again)).toBe(429);
    expect(kv.puts.length).toBe(1);
    const clock = vi.spyOn(Date, 'now').mockReturnValue((start + 301) * 1000);
    expect(await at(start - 9001)).toBe(429); // older than the stored one
    expect(await at(start)).toBe(200);
    clock.mockRestore();
  });

  it('says when the report could not be stored', async () => {
    kv.put = async () => {
      throw new Error('429');
    };
    expect((await post(report)).status).toBe(503);
  });
});
