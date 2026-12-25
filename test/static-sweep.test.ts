import { describe, expect, it } from 'vitest';
import { failedNames, checkSite, runSweep, type SweepEnv } from '../src/static-sweep';
import { NEW_SITES } from '../src/new-sites';
import { STATIC_SITES } from '../src/static-sites';
import { HEARTBEATS } from '../src/targets';

// SPEC-003: daily sweep of the static sites.

type Call = { url: string; method: string; body?: string };

function fakeFetch(answer: (url: string, method: string) => number | Response | 'error' | 'paused', calls: Call[] = [], inflight = { now: 0, max: 0 }) {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method, body: init?.body as string | undefined });
    inflight.now++;
    inflight.max = Math.max(inflight.max, inflight.now);
    await new Promise((r) => setTimeout(r, 1));
    inflight.now--;
    const a = answer(url, method);
    if (a === 'error') throw new TypeError('fetch failed');
    if (a === 'paused') return new Response(null, { status: 503, headers: { 'x-vercel-error': 'DEPLOYMENT_PAUSED' } });
    return a instanceof Response ? a : new Response(null, { status: a });
  }) as typeof fetch;
}

const env: SweepEnv = { HEARTBEAT_TOKEN: 'hb', TELEGRAM_BOT_TOKEN: 'tg', TELEGRAM_CHAT_ID: '1' };
const recorded = () => Response.json({ recorded: true });

describe('SPEC-003 static sweep', () => {
  it('AC-01 HEAD below 400 is up; 405 falls back to GET; 404 is down', async () => {
    expect(await checkSite('https://a/', fakeFetch(() => 200))).toEqual({ url: 'https://a/', status: 200, up: true });
    const calls: Call[] = [];
    const r = await checkSite('https://b/', fakeFetch((_, m) => (m === 'HEAD' ? 405 : 200), calls));
    expect(r.up).toBe(true);
    expect(calls.map((c) => c.method)).toEqual(['HEAD', 'GET']);
    expect((await checkSite('https://c/', fakeFetch(() => 404))).up).toBe(false);
  });

  it('AC-01 a network error is retried once, then reported as down', async () => {
    let n = 0;
    const flaky = fakeFetch(() => (n++ === 0 ? 'error' : 200));
    expect((await checkSite('https://d/', flaky)).up).toBe(true);
    const r = await checkSite('https://e/', fakeFetch(() => 'error'));
    expect(r).toMatchObject({ up: false, status: 0 });
  });

  it('AC-02 all up: heartbeat ok, no Telegram message, exit 0', async () => {
    const calls: Call[] = [];
    const fetch = fakeFetch((u) => u.includes('heartbeat') ? recorded() : 200, calls);
    const code = await runSweep({ sites: ['https://a/', 'https://b/'], env, fetch, log: () => {} });
    expect(code).toBe(0);
    expect(calls.some((c) => c.url.includes('api.telegram.org'))).toBe(false);
    const hb = calls.find((c) => c.url.endsWith('/heartbeat/static-sweep'))!;
    expect(JSON.parse(hb.body!)).toMatchObject({ ok: true, sites: 2 });
  });

  it('AC-03 some down: one Telegram message listing them, heartbeat not ok, exit 1', async () => {
    const calls: Call[] = [];
    const logs: string[] = [];
    const sites = Array.from({ length: 25 }, (_, i) => `https://s${i}/`);
    const fetch = fakeFetch((u) => u.includes('api.telegram.org') ? Response.json({ ok: true }) : u.includes('heartbeat') ? recorded() : 503, calls);
    const code = await runSweep({ sites, env, fetch, log: (line) => logs.push(line) });
    expect(code).toBe(1);
    expect(logs).toContain('telegram: sent');
    const tg = calls.filter((c) => c.url.includes('api.telegram.org'));
    expect(tg).toHaveLength(1);
    const text = JSON.parse(tg[0].body!).text as string;
    expect(text).toContain('[static-sweep]');
    expect(text).toContain('25 of 25');
    expect(text).toContain('+5 more');
    const hb = calls.find((c) => c.url.endsWith('/heartbeat/static-sweep'))!;
    const body = JSON.parse(hb.body!);
    expect(body).toMatchObject({ ok: false, down: 25 });
    expect(body.failed).toHaveLength(25);
    expect(body.failed[0]).toBe('site:s0');
  });

  it('the failed list names each down site, sorted, within the monitor charset, and is cut when long', () => {
    expect(failedNames(['https://B.example.com/', 'https://a.vercel.app/x', 'https://a.vercel.app/'])).toEqual([
      'site:a-vercel-app',
      'site:b-example-com',
    ]);
    for (const n of failedNames(['https://x_y.example.com:8443/'])) expect(n).toMatch(/^[a-z0-9:-]+$/);
    const many = failedNames(Array.from({ length: 50 }, (_, i) => `https://s${String(i).padStart(2, '0')}/`));
    expect(many).toHaveLength(41);
    expect(many[40]).toBe('site:plus-10-more');
  });

  it('AC-04 the generated list is unique https URLs ending in a slash', () => {
    expect(STATIC_SITES.length).toBeGreaterThan(0);
    expect(new Set(STATIC_SITES).size).toBe(STATIC_SITES.length);
    for (const u of STATIC_SITES) expect(u).toMatch(/^https:\/\/[^/]+.*\/$/);
  });

  it('AC-01 a page that answers 404 to HEAD only is up', async () => {
    const f = (async (_u: string, init: RequestInit) => new Response(null, { status: init.method === 'HEAD' ? 404 : 200 })) as unknown as typeof fetch;
    expect(await checkSite('https://a/health', f)).toMatchObject({ up: true, status: 200 });
  });

  it('AC-08 the sites found by the daily comparison are unique plain https URLs', () => {
    expect(new Set(NEW_SITES).size).toBe(NEW_SITES.length);
    for (const u of NEW_SITES) expect(u).toMatch(/^https:\/\/[a-z0-9.-]+\/[\w/-]*$/);
  });

  it('AC-05 never has more than 8 requests in flight', async () => {
    const inflight = { now: 0, max: 0 };
    const sites = Array.from({ length: 30 }, (_, i) => `https://p${i}/`);
    await runSweep({ sites, env: {}, fetch: fakeFetch(() => 200, [], inflight), log: () => {} });
    expect(inflight.max).toBeLessThanOrEqual(8);
  });

  it('AC-06 the Worker watches the sweep heartbeat with a 26 h window', () => {
    expect(HEARTBEATS.find((h) => h.job === 'static-sweep')?.maxAgeHours).toBe(26);
  });

  it('without a heartbeat token the run fails so the gap is visible', async () => {
    expect(await runSweep({ sites: ['https://a/'], env: {}, fetch: fakeFetch(() => 200), log: () => {} })).toBe(1);
  });
  it('a rejected or unreachable heartbeat fails the run', async () => {
    const rejected = fakeFetch((u) => (u.includes('heartbeat') ? 500 : 200));
    expect(await runSweep({ sites: ['https://a/'], env, fetch: rejected, log: () => {} })).toBe(1);
    const unreachable = fakeFetch((u) => (u.includes('heartbeat') ? 'error' : 200));
    expect(await runSweep({ sites: ['https://a/'], env, fetch: unreachable, log: () => {} })).toBe(1);
  });

  it.each([
    ['a negative receipt', () => Response.json({ recorded: false })],
    ['a malformed receipt', () => new Response('<html>unconfirmed</html>')],
  ])('fails a healthy sweep on %s', async (_description, heartbeat) => {
    const lines: string[] = [];
    const fetch = fakeFetch((u) => u.includes('heartbeat') ? heartbeat() : 200);
    expect(await runSweep({ sites: ['https://a/'], env, fetch, log: (line) => lines.push(line) })).toBe(1);
    expect(lines).not.toContain('heartbeat: recorded');
    expect(lines.some((line) => line.includes('not recorded'))).toBe(true);
  });

  it('a failing Telegram call is logged, never thrown', async () => {
    const lines: string[] = [];
    const f = fakeFetch((u) => (u.includes('api.telegram.org') ? 'error' : u.includes('heartbeat') ? recorded() : 500));
    expect(await runSweep({ sites: ['https://a/'], env, fetch: f, log: (l) => lines.push(l) })).toBe(1);
    expect(lines.some((l) => l.includes('NOT sent'))).toBe(true);
    expect(lines.join('\n')).not.toContain('tg');
  });

  it('logs a Telegram rejection from the JSON body even on HTTP 200', async () => {
    const lines: string[] = [];
    const fetch = fakeFetch((u) => u.includes('api.telegram.org') ? Response.json({ ok: false }) : u.includes('heartbeat') ? recorded() : 503);
    const code = await runSweep({ sites: ['https://a/'], env, fetch, log: (line) => lines.push(line) });
    expect(code).toBe(1);
    expect(lines).toContain('telegram: NOT sent (failed or not configured)');
  });
  it('releases every response body before the next site starts (Codex review)', async () => {
    let cancelled = 0;
    const f = (async () => {
      const body = new ReadableStream({ cancel() { cancelled++; } });
      return new Response(body, { status: 200 });
    }) as typeof fetch;
    await checkSite('https://a/', f);
    expect(cancelled).toBe(1);
  });

  it('AC-07 a paused Vercel site is counted as paused, not down: no alert, heartbeat ok', async () => {
    expect(await checkSite('https://p/', fakeFetch(() => 'paused'))).toEqual({ url: 'https://p/', status: 503, up: false, paused: true });
    expect(await checkSite('https://q/', fakeFetch(() => 503))).toEqual({ url: 'https://q/', status: 503, up: false });
    const calls: Call[] = [];
    const lines: string[] = [];
    const answer = (u: string) => (u.includes('heartbeat') ? recorded() : u.includes('paused') ? 'paused' : 200);
    const code = await runSweep({ sites: ['https://a/', 'https://paused-1/', 'https://paused-2/'], env, fetch: fakeFetch(answer, calls), log: (l) => lines.push(l) });
    expect(code).toBe(0);
    expect(calls.some((c) => c.url.includes('api.telegram.org'))).toBe(false);
    const hb = calls.find((c) => c.url.endsWith('/heartbeat/static-sweep'))!;
    expect(JSON.parse(hb.body!)).toEqual({ ok: true, sites: 3, paused: 2 });
    expect(lines[0]).toBe('checked 3 sites, 0 down, 2 paused');
  });
});
