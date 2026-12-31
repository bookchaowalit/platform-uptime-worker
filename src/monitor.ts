// Pure monitoring logic, kept free of Workers APIs so it can be unit tested.

import type { HeartbeatSpec, JsonCheck, Target } from './targets';

export type CheckStatus = 'up' | 'down';

export interface CheckResult {
  name: string;
  ok: boolean;
  latency: number;
  error?: string;
}

export interface TargetState {
  status: CheckStatus;
  consecutiveFailures: number;
  since: string; // when `status` last changed
  lastAlertAt?: string; // last down alert or reminder
  latency: number;
  error?: string;
  checkedAt: string;
}

export interface HeartbeatRecord {
  at: string;
  ok: boolean;
  detail?: unknown;
  // failed runs only: false when the failed-run alert was neither sent nor parked, so the next failure alerts again
  alerted?: boolean;
  // failed runs only: true when that streak's alert went to the parked queue instead of Telegram
  parked?: boolean;
  // failed runs only: failed runs in a row so far, and true while the streak is still below the
  // spec's failuresBeforeAlert (nothing was sent for it)
  streak?: number;
  held?: boolean;
}

/** Per-shard state stored as one KV value: target states plus alerts not yet delivered. */
export interface ShardState {
  targets: Record<string, TargetState>;
  pendingAlerts: string[];
  /** Staleness watch over the next shard's targets (TD-004), and when that watch started. */
  staleWatch: StaleWatch;
  watchSince?: string;
  /** When this state was last written; unchanged states are rewritten only every few runs (KV budget). */
  writtenAt?: string;
  /** When shard 0 last read every heartbeat record (ISO time). */
  heartbeatScanAt?: string;
}

/** Undelivered alert lines kept for retry; the oldest are dropped beyond this. */
export const MAX_PENDING_ALERTS = 200;

/** A target is declared down after this many failed checks in a row (10 minutes at 5-minute cron). */
export const FAILURES_BEFORE_DOWN = 2;
/** While a target stays down, repeat the alert this often. */
export const REMINDER_HOURS = 6;

/**
 * Whether a target is probed in this run. Sleeping services only in the first cron tick of each
 * hour (shard 0 runs at :00, shard 1 at :02), everything else every run.
 */
export function isDue(target: Target, now: Date): boolean {
  return !target.sleeps || now.getUTCMinutes() < 5;
}

/**
 * Shard of a target, from its name only (32-bit FNV-1a). Index-based sharding moved every later
 * target to the other shard whenever one was inserted (TD-004).
 */
export function shardOfName(name: string, shards: number): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) {
    hash ^= name.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % shards;
}

export function targetsForShard(targets: Target[], shard: number, shards: number): Target[] {
  return targets.filter((t) => shardOfName(t.name, shards) === shard);
}

/** The shard whose targets this shard checks for staleness: a stopped cron cannot report itself. */
export function watchedShard(shard: number, shards: number): number {
  return (shard + 1) % shards;
}

/**
 * Copies this shard still holds for targets that moved to another shard, kept until the new owner
 * has an entry at least as recent: otherwise whichever shard runs first after a move would drop the copy
 * the new owner needs for seeding (deploy race, 2026-10-22). Removed targets are dropped.
 */
export function handoverStates(
  previous: Record<string, TargetState>,
  shardStates: Record<string, TargetState>[],
  targets: Target[],
  shard: number,
  shards: number,
): Record<string, TargetState> {
  const known = new Set(targets.map((t) => t.name));
  return Object.fromEntries(
    Object.entries(previous).filter(([name]) => {
      if (!known.has(name)) return false;
      const owner = shardOfName(name, shards);
      const owned = shardStates[owner]?.[name];
      return owner !== shard && (!owned || owned.checkedAt < previous[name].checkedAt);
    }),
  );
}

/** One state per target, read from the shard that owns it, whatever other shards still hold. */
export function mergeShardStates(
  shardStates: Record<string, TargetState>[],
  targets: Target[],
  shards: number,
): Record<string, TargetState> {
  const merged: Record<string, TargetState> = {};
  for (const t of targets) {
    const state = shardStates[shardOfName(t.name, shards)]?.[t.name];
    if (state) merged[t.name] = state;
  }
  return merged;
}

/**
 * Previous state for the targets this shard owns: the newest copy in any shard. A target that
 * changed shard keeps its real state (an ongoing outage stays down, its recovery is still
 * reported), and an old copy left behind by an earlier owner always loses.
 */
export function newestStates(
  shardStates: Record<string, TargetState>[],
  targets: Target[],
  shard: number,
  shards: number,
): Record<string, TargetState> {
  const seeded: Record<string, TargetState> = {};
  for (const t of targetsForShard(targets, shard, shards)) {
    for (const states of shardStates) {
      const candidate = states[t.name];
      if (candidate && (!seeded[t.name] || candidate.checkedAt > seeded[t.name].checkedAt)) seeded[t.name] = candidate;
    }
  }
  return seeded;
}

export interface Transition {
  name: string;
  kind: 'down' | 'reminder' | 'recovered';
  error?: string;
  downSince?: string;
}

/** Apply one round of results to the previous state and report what should be alerted. */
export function applyResults(
  previous: Record<string, TargetState>,
  results: CheckResult[],
  now: Date,
): { state: Record<string, TargetState>; transitions: Transition[] } {
  const state: Record<string, TargetState> = {};
  const transitions: Transition[] = [];
  const nowIso = now.toISOString();

  for (const result of results) {
    const prev = previous[result.name];
    if (result.ok) {
      if (prev?.status === 'down') {
        transitions.push({ name: result.name, kind: 'recovered', downSince: prev.since });
      }
      state[result.name] = {
        status: 'up',
        consecutiveFailures: 0,
        since: prev?.status === 'up' ? prev.since : nowIso,
        latency: result.latency,
        checkedAt: nowIso,
      };
      continue;
    }

    const failures = (prev?.consecutiveFailures ?? 0) + 1;
    const wasDown = prev?.status === 'down';
    const next: TargetState = {
      status: wasDown || failures >= FAILURES_BEFORE_DOWN ? 'down' : 'up',
      consecutiveFailures: failures,
      since: prev?.since ?? nowIso,
      lastAlertAt: prev?.lastAlertAt,
      latency: result.latency,
      error: result.error,
      checkedAt: nowIso,
    };

    if (!wasDown && next.status === 'down') {
      next.since = nowIso;
      next.lastAlertAt = nowIso;
      transitions.push({ name: result.name, kind: 'down', error: result.error });
    } else if (wasDown && hoursBetween(prev?.lastAlertAt ?? prev.since, now) >= REMINDER_HOURS) {
      next.lastAlertAt = nowIso;
      transitions.push({ name: result.name, kind: 'reminder', error: result.error, downSince: prev.since });
    }
    state[result.name] = next;
  }

  return { state, transitions };
}

/**
 * Heartbeats that are overdue. `staleAlertedAt` is kept under its own key so the cron never
 * rewrites a heartbeat record (a POST landing between read and write would otherwise be lost).
 */
/**
 * A good heartbeat younger than this is not rewritten (KV write budget). The stored record can then
 * be up to this much older than the latest report, so staleness adds it back: an alert still means
 * "no report for maxAgeHours", never less (it may come up to this much later).
 */
export function heartbeatGraceHours(spec: HeartbeatSpec): number {
  return spec.refreshHours ?? Math.min(spec.maxAgeHours * 0.5, 1);
}

/** A job watched since `spec.since` that has not reported yet is not overdue before since + maxAgeHours. */
function awaitingFirstReport(spec: HeartbeatSpec, record: HeartbeatRecord | null | undefined, now: Date): boolean {
  return !record && !!spec.since && hoursBetween(spec.since, now) < spec.maxAgeHours;
}

export function staleHeartbeats(
  specs: HeartbeatSpec[],
  records: Record<string, HeartbeatRecord | null>,
  staleAlertedAt: Record<string, string | null>,
  now: Date,
): HeartbeatSpec[] {
  return specs.filter((spec) => {
    const record = records[spec.job];
    if (awaitingFirstReport(spec, record, now)) return false;
    if (record && hoursBetween(record.at, now) < spec.maxAgeHours + (record.ok ? heartbeatGraceHours(spec) : 0)) return false;
    const alerted = staleAlertedAt[spec.job];
    // An alert sent before the latest report belongs to an earlier missed window.
    const alertedThisWindow = alerted && (!record || alerted > record.at);
    // Alert once per missed window, then again every REMINDER_HOURS.
    return !alertedThisWindow || hoursBetween(alerted as string, now) >= REMINDER_HOURS;
  });
}

/** Scheduled-job health for the public status: names only, no detail. */
export interface JobsSummary {
  total: number;
  late: string[];
  failed: string[];
}

/** Jobs overdue (no report within maxAgeHours plus grace) or whose last run failed. */
export function jobsSummary(
  specs: HeartbeatSpec[],
  records: Record<string, HeartbeatRecord | null>,
  now: Date,
): JobsSummary {
  const late: string[] = [];
  const failed: string[] = [];
  for (const spec of specs) {
    const record = records[spec.job];
    if (awaitingFirstReport(spec, record, now)) continue;
    if (!record || hoursBetween(record.at, now) >= spec.maxAgeHours + (record.ok ? heartbeatGraceHours(spec) : 0)) {
      late.push(spec.job);
    } else if (!record.ok) {
      failed.push(spec.job);
    }
  }
  return { total: specs.length, late, failed };
}

/** The daily 'still failing' reminder goes out in this Bangkok hour (with the morning report). */
export const FAILED_REMINDER_HOUR = 8;

/** Bangkok calendar date (YYYY-MM-DD) and hour of a moment; Bangkok has no daylight saving. */
export function bangkokDay(now: Date): { date: string; hour: number } {
  const t = new Date(now.getTime() + 7 * 3_600_000);
  return { date: t.toISOString().slice(0, 10), hour: t.getUTCHours() };
}

/**
 * A failed run alerts once per streak (handleHeartbeat), so a job that stays red would be forgotten.
 * Once a day, in FAILED_REMINDER_HOUR, list every job whose last run failed and that already alerted
 * (held streaks have said nothing yet). Null outside that hour, when it was sent today, or when all is well.
 */
export function failedReminder(
  specs: HeartbeatSpec[],
  records: Record<string, HeartbeatRecord | null>,
  now: Date,
  lastSentDate: string | null,
): { date: string; line: string } | null {
  const { date, hour } = bangkokDay(now);
  if (hour !== FAILED_REMINDER_HOUR || lastSentDate === date) return null;
  const jobs = jobsSummary(specs, records, now).failed.filter((job) => records[job]?.held !== true);
  if (!jobs.length) return null;
  const parts = jobs.map((job) => {
    const streak = records[job]?.streak ?? 1;
    return streak > 1 ? `${job} (ล้ม ${streak} รอบติด)` : job;
  });
  return { date, line: `🔴 ยังไม่ผ่าน: ${parts.join(', ')}` };
}

/** The public form of the summary: counts, no job names. */
export function publicJobs(summary: JobsSummary): { total: number; late: number; failed: number } {
  return { total: summary.total, late: summary.late.length, failed: summary.failed.length };
}

/** A target counts as not probed after this long (sleeping services are probed hourly). */
export const STALE_AFTER_HOURS = { awake: 0.5, sleeping: 2.5 };

/** Per watched target: when it was first seen without any state, and the last stale alert. */
export type StaleWatch = Record<string, { firstSeen?: string; alertedAt?: string }>;

export function isStale(target: Target, state: TargetState | undefined, now: Date): boolean {
  return Boolean(state) && hoursBetween((state as TargetState).checkedAt, now) > staleLimit(target);
}

function staleLimit(target: Target): number {
  return target.sleeps ? STALE_AFTER_HOURS.sleeping : STALE_AFTER_HOURS.awake;
}

const latest = (...isos: (string | undefined)[]) =>
  isos.filter((x): x is string => Boolean(x)).reduce((a, b) => (a > b ? a : b));

/**
 * Targets whose last probe is too old: a stopped shard cron, or a target that is never due.
 * Each target gets a full window from `watchSince` (when the watcher started) and, without any
 * state, from when it was first seen. Alerts once per stale window, then every REMINDER_HOURS.
 */
export function staleTargets(
  targets: Target[],
  states: Record<string, TargetState>,
  watch: StaleWatch,
  now: Date,
  watchSince?: string,
): { lines: string[]; watch: StaleWatch } {
  const nowIso = now.toISOString();
  const next: StaleWatch = {};
  const lines: string[] = [];
  for (const target of targets) {
    const state = states[target.name];
    const seen = watch[target.name] ?? {};
    const firstSeen = state ? undefined : (seen.firstSeen ?? nowIso);
    const last = latest(state?.checkedAt, firstSeen, watchSince);
    if (hoursBetween(last, now) <= staleLimit(target)) {
      if (seen.alertedAt) lines.push(`✅ ${target.name} is being probed again`);
      if (firstSeen) next[target.name] = { firstSeen };
      continue;
    }
    if (!seen.alertedAt || hoursBetween(seen.alertedAt, now) >= REMINDER_HOURS) {
      const expected = target.sleeps ? '1h' : '5m';
      lines.push(
        `⏰ ${target.name} not probed for ${durationText(last, now)} (last check: ${state?.checkedAt ?? 'never'}; expected every ${expected})`,
      );
      next[target.name] = { ...(firstSeen ? { firstSeen } : {}), alertedAt: nowIso };
    } else {
      next[target.name] = { ...(firstSeen ? { firstSeen } : {}), alertedAt: seen.alertedAt };
    }
  }
  return { lines, watch: next };
}

/** Telegram rejects messages over 4096 characters; stay below it with room for the prefix. */
export const MAX_MESSAGE_CHARS = 3900;

/**
 * Group alert lines into Telegram-sized messages without splitting a line. A single line longer
 * than the limit is shortened with a marker rather than dropped.
 */
export function chunkAlerts(lines: string[], max = MAX_MESSAGE_CHARS): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let size = 0;
  for (const raw of lines) {
    const line = raw.length > max ? `${raw.slice(0, max - 20)} … (truncated)` : raw;
    const added = (current.length ? 1 : 0) + line.length;
    if (current.length && size + added > max) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    size += (current.length ? 1 : 0) + line.length;
    current.push(line);
  }
  if (current.length) chunks.push(current);
  return chunks;
}

/** Queue new alert lines behind undelivered ones, keeping the newest MAX_PENDING_ALERTS. */
export function queueAlerts(pending: string[], fresh: string[]): string[] {
  return [...pending, ...fresh].slice(-MAX_PENDING_ALERTS);
}

/** Run `fn` over `items` with at most `limit` in flight, preserving order. */
export async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

export function formatTransitions(transitions: Transition[], now: Date): string {
  const lines = transitions.map((t) => {
    if (t.kind === 'recovered') return `🟢 ${t.name} กลับมาแล้ว · ล่ม ${durationText(t.downSince, now)}`;
    const error = t.error ? ` (${t.error})` : '';
    if (t.kind === 'down') return `🔴 ${t.name} ล่ม${error}`;
    return `🟡 ${t.name} ยังล่ม ${durationText(t.downSince, now)}${error}`;
  });
  return lines.join('\n');
}

export function hoursBetween(fromIso: string, now: Date): number {
  return (now.getTime() - new Date(fromIso).getTime()) / 3_600_000;
}

function durationText(fromIso: string | undefined, now: Date): string {
  if (!fromIso) return 'ไม่ทราบระยะเวลา';
  const minutes = Math.max(0, Math.round((now.getTime() - new Date(fromIso).getTime()) / 60_000));
  if (minutes < 60) return `${minutes} นาที`;
  const hours = Math.floor(minutes / 60);
  if (hours >= 48) return `${Math.floor(hours / 24)} วัน${hours % 24 ? ` ${hours % 24} ชม.` : ''}`;
  return `${hours} ชม.${minutes % 60 ? ` ${minutes % 60} นาที` : ''}`;
}

export const PROBE_TIMEOUT_MS = 10_000;
/**
 * A sleeping service first has to start its container, which was measured at 18 s (intake-api,
 * 2026-12-31): with the normal limit every hourly probe of it failed. A longer wait, not a second
 * probe, keeps the shard inside its subrequest budget.
 */
export const SLEEPING_PROBE_TIMEOUT_MS = 40_000;
const DEFAULT_RETRY_AFTER_MS = 8_000;

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Probe one target: HTTP 2xx is up, anything else down; with `json`, the named body field decides
 * too (see JsonCheck). `fetchFn` and `sleep` are passed in so the logic is testable without network.
 */
export async function probeTarget(
  target: Target,
  fetchFn: Fetch,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<CheckResult> {
  const start = Date.now();
  const timeoutMs = target.sleeps ? SLEEPING_PROBE_TIMEOUT_MS : PROBE_TIMEOUT_MS;
  const get = () =>
    fetchFn(target.url, {
      method: 'GET',
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'User-Agent': 'SoloEmpireMonitor/2.0' },
    });
  const down = (error: string): CheckResult => ({ name: target.name, ok: false, latency: Date.now() - start, error });
  try {
    let response = await get();
    if (!response.ok || !target.json) {
      // Drain the body so the connection is released.
      await response.arrayBuffer();
      return response.ok ? { name: target.name, ok: true, latency: Date.now() - start } : down(`HTTP ${response.status}`);
    }
    const spec = target.json;
    let value = await jsonField(response, spec);
    if (value !== undefined && spec.retry?.includes(value)) {
      await sleep(spec.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS);
      response = await get();
      if (!response.ok) {
        await response.arrayBuffer();
        return down(`HTTP ${response.status}`);
      }
      value = await jsonField(response, spec);
    }
    if (value === undefined) return down(`no ${spec.field} in response`);
    if (spec.down.includes(value)) return down(`${spec.field} ${value}`);
    return { name: target.name, ok: true, latency: Date.now() - start };
  } catch (error) {
    return down(
      error instanceof Error ? (error.name === 'TimeoutError' ? `timeout after ${timeoutMs / 1000}s` : error.message) : 'unknown error',
    );
  }
}

/** The string value of `spec.field` in a JSON object body; undefined when absent or not JSON. */
async function jsonField(response: Response, spec: JsonCheck): Promise<string | undefined> {
  const text = await response.text();
  try {
    const body: unknown = JSON.parse(text);
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      const value = (body as Record<string, unknown>)[spec.field];
      if (typeof value === 'string') return value;
    }
  } catch {
    // not JSON: reported as a missing field
  }
  return undefined;
}
