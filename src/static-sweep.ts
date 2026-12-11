// SPEC-003: daily sweep of the static sites (src/static-sites.ts, generated from the solo-empire
// coverage registry). Runs on a GitHub-hosted runner (scripts/static-sweep.ts); not bundled into
// the Worker. The explicit extension lets Node run this from TypeScript.

import { responseHasReceipt } from './receipt.ts';

const SITE_TIMEOUT_MS = 15_000;
const POST_TIMEOUT_MS = 15_000;
const CONCURRENCY = 8;
const MAX_LISTED = 20;
const DEFAULT_HEARTBEAT = 'https://monitor.bookchaowalit.com/heartbeat/static-sweep';

export interface SweepEnv {
  HEARTBEAT_URL?: string;
  HEARTBEAT_TOKEN?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
}

export interface SiteResult {
  url: string;
  status: number; // 0 = network error or timeout
  up: boolean;
  /** The owner paused the site on purpose (Vercel 503 with x-vercel-error: DEPLOYMENT_PAUSED). */
  paused?: boolean;
}

interface Answer {
  status: number;
  paused: boolean;
}

async function once(url: string, method: string, fetchFn: typeof fetch): Promise<Answer> {
  const res = await fetchFn(url, {
    method,
    redirect: 'follow',
    headers: { 'user-agent': 'bookchaowalit-static-sweep/1 (+https://monitor.bookchaowalit.com/)' },
    signal: AbortSignal.timeout(SITE_TIMEOUT_MS),
  });
  // Release the body before the pool starts the next site: only the status matters here.
  await res.body?.cancel().catch(() => {});
  const paused = res.status === 503 && res.headers.get('x-vercel-error') === 'DEPLOYMENT_PAUSED';
  return { status: res.status, paused };
}

/** AC-01: HEAD, GET on 403/405/501, one retry on a network error; below 400 is up.
 *  AC-07: a Vercel project paused on purpose is reported as paused, not down. */
export async function checkSite(url: string, fetchFn: typeof fetch): Promise<SiteResult> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      let a = await once(url, 'HEAD', fetchFn);
      if (a.status === 403 || a.status === 405 || a.status === 501) a = await once(url, 'GET', fetchFn);
      if (a.paused) return { url, status: a.status, up: false, paused: true };
      return { url, status: a.status, up: a.status < 400 };
    } catch {
      // network error or timeout: retry once
    }
  }
  return { url, status: 0, up: false };
}

/** AC-05: run `fn` over `items` with at most `limit` in flight, keeping input order. */
async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export interface SweepDeps {
  sites: string[];
  env: SweepEnv;
  fetch: typeof fetch;
  log: (line: string) => void;
}

/** One sweep. Returns the exit code: 0 all up and recorded, 1 otherwise. */
/**
 * The heartbeat's `failed` list: one `site:<host>` per down site, sorted, [a-z0-9:-] only (the monitor's
 * contract). The Worker alerts again whenever this list changes, so a newly down site is not hidden
 * behind a streak that is already red (audit NEW-web-github-cost-01). Long lists are cut to stay short.
 */
export function failedNames(urls: string[], max = 40): string[] {
  const names = [...new Set(urls.map((u) => {
    let host = u;
    try { host = new URL(u).host; } catch { /* keep the raw text */ }
    return `site:${host.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')}`.slice(0, 80);
  }))].sort();
  return names.length > max ? [...names.slice(0, max), `site:plus-${names.length - max}-more`] : names;
}

export async function runSweep({ sites, env, fetch: fetchFn, log }: SweepDeps): Promise<number> {
  const results = await pool(sites, CONCURRENCY, (u) => checkSite(u, fetchFn));
  const paused = results.filter((r) => r.paused);
  const down = results.filter((r) => !r.up && !r.paused);
  log(`checked ${results.length} sites, ${down.length} down, ${paused.length} paused`);
  let code = 0;
  if (down.length) {
    code = 1;
    const lines = down.slice(0, MAX_LISTED).map((r) => `${r.status || 'ERR'} ${r.url}`);
    if (down.length > MAX_LISTED) lines.push(`+${down.length - MAX_LISTED} more`);
    const text = `[static-sweep] 🔴 ${down.length} of ${results.length} sites down:\n${lines.join('\n')}`;
    for (const l of lines) log(`down: ${l}`);
    const sent = await sendTelegram(env, text, fetchFn);
    log(sent ? 'telegram: sent' : 'telegram: NOT sent (failed or not configured)');
  }
  const token = env.HEARTBEAT_TOKEN?.trim();
  if (!token) {
    log('heartbeat: HEARTBEAT_TOKEN missing, not recorded');
    return 1;
  }
  try {
    const res = await fetchFn(env.HEARTBEAT_URL?.trim() || DEFAULT_HEARTBEAT, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(
        down.length
          ? { ok: false, failed: failedNames(down.map((r) => r.url)), down: down.length, sites: results.length, paused: paused.length }
          : { ok: true, sites: results.length, paused: paused.length },
      ),
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    });
    const recorded = await responseHasReceipt(res, 'recorded');
    log(recorded ? 'heartbeat: recorded' : `heartbeat: HTTP ${res.status}, not recorded`);
    if (!recorded) return 1;
  } catch (err) {
    log(`heartbeat: ${err instanceof Error ? err.name : 'unknown error'}, not recorded`);
    return 1;
  }
  return code;
}

async function sendTelegram(env: SweepEnv, text: string, fetchFn: typeof fetch): Promise<boolean> {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  const chat = env.TELEGRAM_CHAT_ID?.trim();
  if (!token || !chat) return false;
  try {
    const res = await fetchFn(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    });
    return await responseHasReceipt(res, 'ok');
  } catch {
    // The error message can contain the request URL, which holds the bot token: never log it.
    return false;
  }
}
