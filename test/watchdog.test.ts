import { describe, expect, it } from 'vitest';
import { assessStatus, runWatchdog, STALE_AFTER_MINUTES, type WatchdogEnv } from '../src/watchdog';

// SPEC-001: external watchdog for the uptime monitor. Each test names its scenario.

const NOW = new Date('2026-11-05T12:00:00Z');
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();

const ENV: WatchdogEnv = {
  STATUS_URL: 'https://monitor.example/status',
  HEARTBEAT_URL: 'https://monitor.example/heartbeat/monitor-watchdog',
  HEARTBEAT_TOKEN: 'hb-secret',
  TELEGRAM_BOT_TOKEN: 'tg-secret',
  TELEGRAM_CHAT_ID: '42',
};

interface Call {
  url: string;
  init?: RequestInit;
}

/** A fake fetch: `status` answers GET /status, `heartbeat` and `telegram` answer the POSTs. */
function fakeFetch(opts: {
  status?: () => Response | Promise<Response>;
  heartbeat?: () => Response | Promise<Response>;
  telegram?: () => Response | Promise<Response>;
  ntfy?: () => Response | Promise<Response>;
  runs?: () => Response | Promise<Response>;
}) {
  const calls: Call[] = [];
  const fn = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    calls.push({ url, init });
    if (url.startsWith('https://api.github.com/')) return (opts.runs ?? (() => new Response('no', { status: 500 })))();
    if (url.startsWith('https://api.telegram.org/')) return (opts.telegram ?? (() => Response.json({ ok: true })))();
    if (url.startsWith('https://ntfy.test/')) return (opts.ntfy ?? (() => new Response('{}')))();
    if (url === ENV.HEARTBEAT_URL) return (opts.heartbeat ?? (() => Response.json({ recorded: true })))();
    if (url === ENV.STATUS_URL) return (opts.status ?? (() => new Response('nope', { status: 500 })))();
    throw new Error(`unexpected url ${url}`);
  };
  return { fn: fn as typeof fetch, calls };
}

const statusBody = (...checked: (string | undefined)[]) =>
  Response.json({ results: checked.map((c, i) => ({ name: `t${i}`, checkedAt: c })), timestamp: NOW.toISOString() });

const logs = () => {
  const lines: string[] = [];
  return { log: (s: string) => lines.push(s), lines };
};

describe('assessStatus', () => {
  it('AC-01 healthy when the newest checkedAt is within the window', () => {
    expect(assessStatus({ results: [{ checkedAt: minutesAgo(90) }, { checkedAt: minutesAgo(3) }] }, NOW)).toEqual([]);
    expect(assessStatus({ results: [{ checkedAt: minutesAgo(STALE_AFTER_MINUTES) }] }, NOW)).toEqual([]);
  });

  it('AC-02 flags stopped crons when every checkedAt is older than the window', () => {
    const problems = assessStatus({ results: [{ checkedAt: minutesAgo(31) }, { checkedAt: minutesAgo(200) }] }, NOW);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/no target probed for 31 min/);
  });

  it('AC-04 flags empty results, missing or invalid checkedAt, and a wrong shape', () => {
    expect(assessStatus({ results: [] }, NOW)[0]).toMatch(/no probed targets/);
    expect(assessStatus({ results: [{ checkedAt: 'not a date' }, {}] }, NOW)[0]).toMatch(/no probed targets/);
    expect(assessStatus({ nope: true }, NOW)[0]).toMatch(/unexpected status shape/);
    expect(assessStatus(null, NOW)[0]).toMatch(/unexpected status shape/);
  });
});

describe('runWatchdog', () => {
  it('AC-01 healthy: no Telegram, heartbeat ok:true with the token, exit 0', async () => {
    const f = fakeFetch({ status: () => statusBody(minutesAgo(2)) });
    const l = logs();
    expect(await runWatchdog({ env: ENV, fetch: f.fn, now: NOW, log: l.log })).toBe(0);
    expect(f.calls.some((c) => c.url.includes('telegram'))).toBe(false);
    const hb = f.calls.find((c) => c.url === ENV.HEARTBEAT_URL)!;
    expect(hb.init?.method).toBe('POST');
    expect(new Headers(hb.init?.headers).get('authorization')).toBe('Bearer hb-secret');
    expect(JSON.parse(String(hb.init?.body))).toMatchObject({ ok: true });
  });

  it('AC-02 stale data: Telegram alert, no heartbeat, exit 1', async () => {
    const f = fakeFetch({ status: () => statusBody(minutesAgo(45)) });
    expect(await runWatchdog({ env: ENV, fetch: f.fn, now: NOW, log: () => {} })).toBe(1);
    const tg = f.calls.find((c) => c.url.includes('telegram'))!;
    expect(tg.url).toBe('https://api.telegram.org/bottg-secret/sendMessage');
    const body = JSON.parse(String(tg.init?.body));
    expect(body.chat_id).toBe('42');
    expect(body.text).toMatch(/^\[monitor-watchdog\] .*no target probed for 45 min/s);
    expect(f.calls.some((c) => c.url === ENV.HEARTBEAT_URL)).toBe(false);
  });

  it('AC-03 unreachable: non-2xx, thrown fetch, timeout and bad JSON all alert', async () => {
    const cases: (() => Response | Promise<Response>)[] = [
      () => new Response('error code: 1042', { status: 404 }),
      () => {
        throw new TypeError('fetch failed');
      },
      () => {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      },
      () => new Response('<html>', { status: 200 }),
    ];
    for (const status of cases) {
      const f = fakeFetch({ status });
      expect(await runWatchdog({ env: ENV, fetch: f.fn, now: NOW, log: () => {} })).toBe(1);
      const tg = f.calls.find((c) => c.url.includes('telegram'))!;
      expect(JSON.parse(String(tg.init?.body)).text).toMatch(/status unreachable/);
    }
  });

  it('AC-03 passes a timeout signal to the status fetch', async () => {
    const f = fakeFetch({ status: () => statusBody(minutesAgo(1)) });
    await runWatchdog({ env: ENV, fetch: f.fn, now: NOW, log: () => {} });
    expect(f.calls[0].init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('AC-05 Telegram failure or missing config still exits 1 and never logs a secret', async () => {
    const variants: { env: WatchdogEnv; telegram?: () => Response }[] = [
      { env: ENV, telegram: () => new Response('{"description":"Unauthorized tg-secret"}', { status: 401 }) },
      { env: ENV, telegram: () => Response.json({ ok: false, description: 'Unauthorized tg-secret' }) },
      {
        env: ENV,
        telegram: () => {
          throw new Error('connect https://api.telegram.org/bottg-secret/sendMessage');
        },
      },
      { env: { ...ENV, TELEGRAM_BOT_TOKEN: '' } },
      { env: { ...ENV, TELEGRAM_CHAT_ID: undefined } },
    ];
    for (const v of variants) {
      const f = fakeFetch({ status: () => statusBody(minutesAgo(99)), telegram: v.telegram });
      const l = logs();
      expect(await runWatchdog({ env: v.env, fetch: f.fn, now: NOW, log: l.log })).toBe(1);
      const out = l.lines.join('\n');
      expect(out).toContain('telegram: alert NOT sent');
      expect(out).not.toContain('tg-secret');
      expect(out).not.toContain('hb-secret');
    }
  });

  it('AC-08 heartbeat failure or missing token: no Telegram, exit 1', async () => {
    for (const v of [
      { env: ENV, heartbeat: () => new Response('no', { status: 401 }) },
      {
        env: ENV,
        heartbeat: () => {
          throw new Error('fetch failed');
        },
      },
      { env: { ...ENV, HEARTBEAT_TOKEN: ' ' } },
    ]) {
      const f = fakeFetch({ status: () => statusBody(minutesAgo(1)), heartbeat: v.heartbeat });
      const l = logs();
      expect(await runWatchdog({ env: v.env, fetch: f.fn, now: NOW, log: l.log })).toBe(1);
      expect(f.calls.some((c) => c.url.includes('telegram'))).toBe(false);
      expect(l.lines.join('\n')).not.toContain('hb-secret');
    }
  });

  it('uses the production URLs when none are configured', async () => {
    const f: Call[] = [];
    const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      f.push({ url: String(input), init });
      return String(input).endsWith('/status') ? statusBody(minutesAgo(1)) : Response.json({ recorded: true });
    }) as typeof fetch;
    await runWatchdog({ env: { HEARTBEAT_TOKEN: 'x' }, fetch: fn, now: NOW, log: () => {} });
    expect(f.map((c) => c.url)).toEqual([
      'https://monitor.bookchaowalit.com/status',
      'https://monitor.bookchaowalit.com/heartbeat/monitor-watchdog',
    ]);
  });

  describe('AC-09 recovery message', () => {
    const GH: WatchdogEnv = { ...ENV, GITHUB_TOKEN: 'gh-secret', GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '9' };
    const runs = (...r: { id: number; conclusion: string | null }[]) => () => Response.json({ workflow_runs: r });

    it('AC-09 sends one 🟢 when the previous finished run failed, skipping the current and cancelled runs', async () => {
      const f = fakeFetch({
        status: () => statusBody(minutesAgo(1)),
        runs: runs({ id: 9, conclusion: null }, { id: 8, conclusion: 'cancelled' }, { id: 7, conclusion: 'failure' }),
      });
      const l = logs();
      expect(await runWatchdog({ env: GH, fetch: f.fn, now: NOW, log: l.log })).toBe(0);
      const gh = f.calls.find((c) => c.url.startsWith('https://api.github.com/'))!;
      expect(gh.url).toBe('https://api.github.com/repos/o/r/actions/workflows/watchdog.yml/runs?status=completed&per_page=10');
      expect(new Headers(gh.init?.headers).get('authorization')).toBe('Bearer gh-secret');
      const tg = f.calls.filter((c) => c.url.includes('telegram'));
      expect(tg).toHaveLength(1);
      expect(JSON.parse(String(tg[0].init?.body)).text).toMatch(/^\[monitor-watchdog\] 🟢 uptime monitor: probing again/);
      expect(f.calls.some((c) => c.url === ENV.HEARTBEAT_URL)).toBe(true);
      expect(l.lines.join('\n')).not.toContain('gh-secret');
    });

    it('AC-09 no message after a successful run, an API error, a throw, or outside Actions', async () => {
      const variants: { env: WatchdogEnv; runs?: () => Response | Promise<Response> }[] = [
        { env: GH, runs: runs({ id: 7, conclusion: 'success' }, { id: 6, conclusion: 'failure' }) },
        { env: GH, runs: () => new Response('rate limited gh-secret', { status: 403 }) },
        {
          env: GH,
          runs: () => {
            throw new Error('fetch failed gh-secret');
          },
        },
        { env: GH, runs: () => Response.json({ nope: true }) },
        { env: ENV },
        { env: { ...GH, GITHUB_REPOSITORY: '../x' } },
        // the newest earlier run timed out: that is the answer, the older failure is not used
        { env: GH, runs: runs({ id: 8, conclusion: 'timed_out' }, { id: 7, conclusion: 'failure' }) },
        // a manual rerun (attempt 2) of a run that already sent the recovery
        { env: { ...GH, GITHUB_RUN_ATTEMPT: '2' }, runs: runs({ id: 7, conclusion: 'failure' }) },
        // a rerun of old run 9 must not read newer run 12
        { env: GH, runs: runs({ id: 12, conclusion: 'failure' }, { id: 5, conclusion: 'success' }) },
      ];
      for (const v of variants) {
        const f = fakeFetch({ status: () => statusBody(minutesAgo(1)), runs: v.runs });
        const l = logs();
        expect(await runWatchdog({ env: v.env, fetch: f.fn, now: NOW, log: l.log })).toBe(0);
        expect(f.calls.some((c) => c.url.includes('telegram'))).toBe(false);
        expect(l.lines.join('\n')).not.toContain('gh-secret');
      }
    });

    it.each([
      ['HTTP refusal', () => Response.json({ recorded: true }, { status: 503 })],
      ['negative receipt', () => Response.json({ recorded: false })],
      ['missing receipt', () => Response.json({ ok: true })],
      ['non-boolean receipt', () => Response.json({ recorded: 'true' })],
      ['non-JSON body', () => new Response('<html>unconfirmed</html>')],
      ['empty success', () => new Response(null, { status: 204 })],
    ])('AC-09 sends no recovery for %s', async (_description, heartbeat) => {
      const f = fakeFetch({ status: () => statusBody(minutesAgo(1)), heartbeat, runs: runs({ id: 7, conclusion: 'failure' }) });
      const l = logs();
      expect(await runWatchdog({ env: GH, fetch: f.fn, now: NOW, log: l.log })).toBe(1);
      expect(f.calls.map((c) => c.url)).toEqual([ENV.STATUS_URL, ENV.HEARTBEAT_URL]);
      expect(l.lines).not.toContain('heartbeat: recorded');
      expect(l.lines.some((line) => line.includes('not recorded'))).toBe(true);
    });

    it('AC-09 a broken monitor never asks GitHub (alert only)', async () => {
      const f = fakeFetch({ status: () => statusBody(minutesAgo(99)), runs: runs({ id: 7, conclusion: 'failure' }) });
      expect(await runWatchdog({ env: GH, fetch: f.fn, now: NOW, log: () => {} })).toBe(1);
      expect(f.calls.some((c) => c.url.startsWith('https://api.github.com/'))).toBe(false);
      expect(f.calls.filter((c) => c.url.includes('telegram'))).toHaveLength(1);
    });
  });
});

describe('ntfy backup (second channel)', () => {
  const NTFY_ENV: WatchdogEnv = { ...ENV, NTFY_TOPIC: 'test-topic-0123456789abcdef', NTFY_URL: 'https://ntfy.test' };

  it('pushes the monitor-down alert to ntfy as well as Telegram', async () => {
    const f = fakeFetch({ status: () => new Response('down', { status: 502 }) });
    const l = logs();
    expect(await runWatchdog({ env: NTFY_ENV, fetch: f.fn, now: NOW, log: l.log })).toBe(1);
    const push = f.calls.filter((c) => c.url.startsWith('https://ntfy.test/'));
    expect(push).toHaveLength(1);
    expect(String(push[0].init?.body)).toMatch(/uptime monitor: status unreachable: HTTP 502/);
    expect(l.lines).toContain('ntfy: alert sent');
  });

  it('still pushes to ntfy when Telegram refuses', async () => {
    const f = fakeFetch({ status: () => new Response('down', { status: 502 }), telegram: () => new Response('no', { status: 401 }) });
    const l = logs();
    await runWatchdog({ env: NTFY_ENV, fetch: f.fn, now: NOW, log: l.log });
    expect(l.lines).toContain('ntfy: alert sent');
  });

  it('a healthy run pushes nothing', async () => {
    const f = fakeFetch({ status: () => statusBody(minutesAgo(2)) });
    expect(await runWatchdog({ env: NTFY_ENV, fetch: f.fn, now: NOW, log: () => {} })).toBe(0);
    expect(f.calls.some((c) => c.url.startsWith('https://ntfy.test/'))).toBe(false);
  });
});
