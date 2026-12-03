// Node runs this file directly (type stripping), so imports name the .ts file.
import { sendBackup, type BackupEnv } from './backup.ts';
import { responseHasReceipt } from './receipt.ts';

// External watchdog for the uptime monitor (specs/001-monitor-watchdog/spec.md).
//
// The Worker watches every service and job, but nothing on Cloudflare can report that the Worker
// itself stopped. This check runs on a GitHub-hosted runner (scripts/watchdog.ts, hourly workflow),
// reads the public /status and alerts Telegram directly. On a healthy check it posts the heartbeat
// `monitor-watchdog`, so the Worker reports in turn when the watchdog stops.
//
// Not bundled into the Worker. Node runs it straight from TypeScript.

/** 5-minute crons plus the 60 s public edge cache, with a wide margin. */
export const STALE_AFTER_MINUTES = 30;
const STATUS_TIMEOUT_MS = 20_000;
const POST_TIMEOUT_MS = 15_000;
const DEFAULT_BASE = 'https://monitor.bookchaowalit.com';
const WATCHDOG_TITLE = 'Solo Empire watchdog';

export interface WatchdogEnv extends BackupEnv {
  STATUS_URL?: string;
  HEARTBEAT_URL?: string;
  HEARTBEAT_TOKEN?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  /** Set by the workflow (AC-09): read the previous run's result to send one recovery message. */
  GITHUB_TOKEN?: string;
  GITHUB_REPOSITORY?: string;
  GITHUB_RUN_ID?: string;
  GITHUB_RUN_ATTEMPT?: string;
  GITHUB_API_URL?: string;
}

export interface WatchdogDeps {
  env: WatchdogEnv;
  fetch: typeof fetch;
  now: Date;
  log: (line: string) => void;
}

/** Problems with a parsed /status body; empty when the monitor is healthy. */
export function assessStatus(body: unknown, now: Date): string[] {
  const results = (body as { results?: unknown } | null)?.results;
  if (!Array.isArray(results)) return ['unexpected status shape (no results array)'];
  const times = results
    .map((r) => Date.parse(String((r as { checkedAt?: unknown } | null)?.checkedAt ?? '')))
    .filter((t) => Number.isFinite(t));
  if (!times.length) return ['status has no probed targets'];
  const ageMinutes = Math.floor((now.getTime() - Math.max(...times)) / 60_000);
  if (ageMinutes > STALE_AFTER_MINUTES) {
    return [`no target probed for ${ageMinutes} min (both cron shards stopped?)`];
  }
  return [];
}

/** One watchdog run. Returns the process exit code: 0 healthy and recorded, 1 otherwise. */
export async function runWatchdog({ env, fetch, now, log }: WatchdogDeps): Promise<number> {
  const statusUrl = env.STATUS_URL?.trim() || `${DEFAULT_BASE}/status`;
  const heartbeatUrl = env.HEARTBEAT_URL?.trim() || `${DEFAULT_BASE}/heartbeat/monitor-watchdog`;

  let problems: string[];
  try {
    const res = await fetch(statusUrl, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
    });
    if (!res.ok) {
      problems = [`status unreachable: HTTP ${res.status}`];
    } else {
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        body = undefined;
      }
      problems = body === undefined ? ['status unreachable: body is not JSON'] : assessStatus(body, now);
    }
  } catch (err) {
    problems = [`status unreachable: ${errorName(err)}`];
  }

  if (problems.length) {
    const text = `🔴 uptime monitor: ${problems.join('; ')}. Its alerts are not reaching you; check the Worker solo-empire-monitor.`;
    log(`problem: ${problems.join('; ')}`);
    const sent = await sendTelegram(env, text, fetch);
    log(sent ? 'telegram: alert sent' : 'telegram: alert NOT sent (failed or not configured); this failed run is the fallback');
    // The monitor is down, so this is the one alert that must not depend on Telegram alone.
    const pushed = await sendBackup(env, [text], { fetch, title: WATCHDOG_TITLE });
    log(pushed ? 'ntfy: alert sent' : 'ntfy: alert NOT sent (failed or not configured)');
    return 1;
  }

  log('ok: monitor is probing');
  const token = env.HEARTBEAT_TOKEN?.trim();
  if (!token) {
    log('heartbeat: HEARTBEAT_TOKEN missing, not recorded');
    return 1;
  }
  try {
    const res = await fetch(heartbeatUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ok: true, checkedAt: now.toISOString() }),
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    });
    if (!(await responseHasReceipt(res, 'recorded'))) {
      log(`heartbeat: HTTP ${res.status}, not recorded`);
      return 1;
    }
  } catch (err) {
    log(`heartbeat: ${errorName(err)}, not recorded`);
    return 1;
  }
  log('heartbeat: recorded');
  // Only a fully green run sends the recovery, so a heartbeat that keeps failing (exit 1 each run)
  // cannot repeat it every hour.
  if ((await previousRunConclusion(env, fetch, log)) === 'failure') {
    const note = '🟢 uptime monitor: probing again (the previous watchdog run failed).';
    const sent = await sendTelegram(env, note, fetch);
    log(sent ? 'telegram: recovery sent' : 'telegram: recovery NOT sent (failed or not configured)');
    const pushed = await sendBackup(env, [note], { fetch, title: WATCHDOG_TITLE });
    log(pushed ? 'ntfy: recovery sent' : 'ntfy: recovery NOT sent (failed or not configured)');
  }
  return 0;
}

/**
 * Conclusion (for example 'success', 'failure', 'timed_out') of the newest finished earlier run of this workflow, or
 * undefined when it cannot be read. Only runs with a smaller id than this one count (outside Actions, API error). Cancelled and skipped runs are
 * passed over. Never throws and never logs the token.
 */
export async function previousRunConclusion(
  env: WatchdogEnv,
  fetchFn: WatchdogDeps['fetch'],
  log: WatchdogDeps['log'],
): Promise<string | undefined> {
  const token = env.GITHUB_TOKEN?.trim();
  const repo = env.GITHUB_REPOSITORY?.trim();
  if (!token || !repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return undefined;
  // A manual rerun keeps its run id, so it would find the same failed run again and repeat the
  // recovery: reruns never send one (the first attempt already did).
  if (Number(env.GITHUB_RUN_ATTEMPT ?? '1') > 1) return undefined;
  const api = (env.GITHUB_API_URL?.trim() || 'https://api.github.com').replace(/\/+$/, '');
  const current = Number(env.GITHUB_RUN_ID);
  try {
    const res = await fetchFn(`${api}/repos/${repo}/actions/workflows/watchdog.yml/runs?status=completed&per_page=10`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    });
    if (!res.ok) {
      log(`previous run: HTTP ${res.status}, recovery check skipped`);
      return undefined;
    }
    const runs = ((await res.json()) as { workflow_runs?: unknown })?.workflow_runs;
    if (!Array.isArray(runs)) return undefined;
    for (const r of runs as { id?: unknown; conclusion?: unknown }[]) {
      // Run ids only grow: a rerun of an old run must not read a newer run's result.
      if (typeof r?.id !== 'number' || (Number.isFinite(current) && r.id >= current)) continue;
      // Only cancelled and skipped runs are passed over (AC-09); any other result (timed_out included)
      // is the previous run's answer, and only 'failure' sends the recovery.
      if (r?.conclusion === 'cancelled' || r?.conclusion === 'skipped') continue;
      if (typeof r?.conclusion === 'string') return r.conclusion;
    }
    return undefined;
  } catch (err) {
    log(`previous run: ${errorName(err)}, recovery check skipped`);
    return undefined;
  }
}

async function sendTelegram(env: WatchdogEnv, text: string, fetchFn: WatchdogDeps['fetch']): Promise<boolean> {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  const chat = env.TELEGRAM_CHAT_ID?.trim();
  if (!token || !chat) return false;
  try {
    const res = await fetchFn(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text: `[monitor-watchdog] ${text}`, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    });
    return await responseHasReceipt(res, 'ok');
  } catch {
    // The error message can contain the request URL, which holds the bot token: never log it.
    return false;
  }
}

/** Error class name only: messages can carry URLs with secrets in them. */
function errorName(err: unknown): string {
  return err instanceof Error ? err.name : 'unknown error';
}
