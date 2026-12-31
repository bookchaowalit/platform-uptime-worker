/// <reference types="node" />
// The bundled Worker in Miniflare (real Workers runtime, local KV and cache), with every outbound call answered
// here: probed services and Telegram are stand-ins, so nothing leaves the machine.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { convertV4MiniflareOptions, Miniflare, Response } from 'miniflare';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const ORIGIN = 'https://monitor.test';
const monitor = { authorization: 'Bearer monitor-token' };
const reporter = { authorization: 'Bearer heartbeat-token' };

let mf: Miniflare;
let out: string;
let telegram: string[] = [];
let probed: string[] = [];
let down: string | undefined;

beforeAll(async () => {
  out = mkdtempSync(join(tmpdir(), 'monitor-bundle-'));
  execFileSync('npx', ['wrangler', 'deploy', '--dry-run', '--outdir', out], {
    stdio: 'pipe',
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
  });
  mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: readFileSync(join(out, 'worker.js'), 'utf8'),
    compatibilityDate: '2026-10-01',
    compatibilityFlags: ['nodejs_als', 'global_fetch_strictly_public'],
    kvNamespaces: ['MONITOR_KV'],
    bindings: {
      MONITOR_TOKEN: 'monitor-token',
      HEARTBEAT_TOKEN: 'heartbeat-token',
      TELEGRAM_BOT_TOKEN: '123:test',
      TELEGRAM_CHAT_ID: '42',
    },
    outboundService: async (request) => {
      const url = new URL(request.url);
      if (url.hostname === 'api.telegram.org') {
        telegram.push(((await request.json()) as { text: string }).text);
        return Response.json({ ok: true });
      }
      probed.push(request.url);
      return request.url === down ? new Response('broken', { status: 500 }) : Response.json({ ok: true, status: 'ok' });
    },
  }));
  await mf.ready;
}, 60_000);

afterAll(async () => {
  await mf?.dispose();
  rmSync(out, { recursive: true, force: true });
});

beforeEach(() => {
  telegram = [];
  probed = [];
  down = undefined;
});

const post = (path: string, body: unknown, headers: Record<string, string>) =>
  mf.dispatchFetch(`${ORIGIN}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });

async function status(headers: Record<string, string> = {}) {
  const response = await mf.dispatchFetch(`${ORIGIN}/status`, { headers });
  return (await response.json()) as {
    results: { name: string; status: string; url?: string; checkedAt?: string }[];
    heartbeats?: Record<string, { ok: boolean; detail: unknown } | null>;
  };
}

async function tick() {
  const worker = await mf.getWorker();
  for (const cron of ['*/5 * * * *', '2-59/5 * * * *']) {
    await worker.scheduled({ cron, scheduledTime: new Date('2026-12-09T05:00:00Z') });
  }
}

describe('the bundled Worker in the Workers runtime', () => {
  it('keeps a job heartbeat in KV, alerts once for a failing job and says when it recovers', async () => {
    const failed = { ok: false, failed: ['disk'] };
    for (let i = 0; i < 2; i++) {
      expect((await post('/heartbeat/token-rotate', failed, reporter)).status).toBe(200);
    }
    expect(telegram).toHaveLength(1);
    expect(telegram[0]).toContain('token-rotate รันไม่ผ่าน: disk');
    expect((await status(monitor)).heartbeats!['token-rotate']).toMatchObject({ ok: false, detail: failed });

    await post('/heartbeat/token-rotate', { ok: true }, reporter);
    expect(telegram).toHaveLength(2);
    expect(telegram[1]).toContain('token-rotate กลับมาปกติ');
    expect((await status(monitor)).heartbeats!['token-rotate']).toMatchObject({ ok: true });
  });

  it('gives back the agent report it stored, and refuses the next one that comes too soon', async () => {
    const report = {
      schema: 'solo-empire.agent-run-report.v1',
      generated: Math.floor(Date.now() / 1000),
      states: ['running'],
      hosts: [{ host: 'h', read: true, note: '', providers: [] }],
      runs: [{ run_id: 'r1', state: 'running', host: 'h' }],
    };
    expect((await mf.dispatchFetch(`${ORIGIN}/agent-runs`, { headers: monitor })).status).toBe(404);
    expect((await post('/agent-runs', report, reporter)).status).toBe(200);
    const stored = await (await mf.dispatchFetch(`${ORIGIN}/agent-runs`, { headers: monitor })).json();
    expect(stored).toMatchObject(report);
    expect((await post('/agent-runs', report, reporter)).status).toBe(429);
  });

  it('probes on the cron, keeps the result in KV and serves it on /status without addresses to the public', async () => {
    await tick();
    expect(probed.length).toBeGreaterThan(10);
    const full = await status(monitor);
    const up = full.results.filter((r) => r.status === 'up');
    expect(up.length).toBeGreaterThan(10);
    expect(up.every((r) => r.url && r.checkedAt)).toBe(true);

    const shared = await status();
    expect(shared.results.length).toBeGreaterThan(0);
    expect(shared.results.every((r) => r.url === undefined)).toBe(true);
    expect(shared.heartbeats).toBeUndefined();

    // A service that stops answering is reported after repeated checks, not on the first one.
    down = up[0].url!;
    const name = up[0].name;
    telegram = [];
    for (let i = 0; i < 3; i++) await tick();
    expect((await status(monitor)).results.find((r) => r.name === name)!.status).toBe('down');
    expect(telegram.join('\n')).toContain(name);
  });
});
