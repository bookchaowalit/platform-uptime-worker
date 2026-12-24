/** The agent runs (Claude Code jobs on the owner's machines), as WSL last reported them. Read only: nothing here
 *  starts or changes a run. The body is the hub's run record contract, already cut and cleaned by its publisher
 *  (infra/scripts/agent/agent_runs_publish.py); this Worker checks its shape and keeps the latest one. */

export const AGENT_RUNS_KEY = 'agent-runs';
export const AGENT_RUNS_SCHEMA = 'solo-empire.agent-run-report.v1';
export const AGENT_RUNS_MAX_BYTES = 256 * 1024;
export const AGENT_RUNS_MAX = 100;
/** Seconds between two kept reports: the store's 1,000 writes a day are shared with the checks and heartbeats, so a
 *  sender that runs wild may use at most 288 of them. (The real one looks every 10 minutes.) */
export const AGENT_RUNS_EVERY_SECONDS = 300;
/** A machine that stopped reporting must not leave old runs that look current for ever. */
export const AGENT_RUNS_TTL_SECONDS = 14 * 86_400;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const isHost = (h: unknown): boolean =>
  isObject(h) && typeof h.host === 'string' && typeof h.read === 'boolean' && typeof h.note === 'string' && Array.isArray(h.providers);

/** What the app reads of a run, by type; each may be missing or null. One wrong type would make the app refuse the
 *  whole report. Fields not named here pass: the contract may add some. */
const STRINGS = ['host_label', 'state_note', 'kind', 'repo', 'branch', 'title', 'provider', 'model', 'mode', 'phase', 'detail',
  'pr', 'output'];
const NUMBERS = ['task_number', 'created', 'started', 'ended', 'last_activity'];
const absent = (v: unknown): boolean => v === undefined || v === null;
const texts = (o: Record<string, unknown>, keys: string[]): boolean => keys.every((k) => absent(o[k]) || typeof o[k] === 'string');

function isRun(r: unknown): boolean {
  if (!isObject(r) || !['run_id', 'state', 'host'].every((k) => typeof r[k] === 'string') || !texts(r, STRINGS)) return false;
  if (!NUMBERS.every((k) => absent(r[k]) || Number.isFinite(r[k]))) return false;
  if (!absent(r.task_number) && !Number.isSafeInteger(r.task_number)) return false;
  if (!absent(r.hidden) && typeof r.hidden !== 'boolean') return false;
  const { remote, pr_now: pr, fallbacks } = r;
  if (!absent(remote) && !(isObject(remote) && texts(remote, ['why', 'session_id', 'url'])
    && (absent(remote.available) || typeof remote.available === 'boolean'))) return false;
  if (!absent(pr) && !(isObject(pr) && texts(pr, ['state', 'ci', 'review']))) return false;
  return absent(fallbacks) || (Array.isArray(fallbacks) && fallbacks.every((f) => isObject(f) && texts(f, ['from', 'to', 'why'])));
}

/** Whether a report comes too early after the stored one, by this worker's own clock (`received_at`), so no sender
 *  can use up the writes; an older report never replaces a newer one. (Two at the very same moment can both pass:
 *  there is one sender, and it sends one at a time.) */
export function agentRunsTooSoon(generated: number, stored: string | null, now: number): boolean {
  if (generated > now + AGENT_RUNS_EVERY_SECONDS) return true;
  if (stored === null) return false;
  const last = JSON.parse(stored) as { generated: number; received_at?: number };
  return generated < last.generated || now < (last.received_at ?? 0) + AGENT_RUNS_EVERY_SECONDS;
}

/** Why the report is refused, or null when it has the contract's shape. */
export function agentRunsProblem(body: unknown): string | null {
  if (!isObject(body) || body.schema !== AGENT_RUNS_SCHEMA) return 'Unknown schema';
  if (typeof body.generated !== 'number' || !Number.isFinite(body.generated)) return 'Invalid generated time';
  const { states, hosts, runs } = body;
  if (!Array.isArray(states) || !states.every((s) => typeof s === 'string')) return 'Invalid states';
  if (!Array.isArray(hosts) || !hosts.every(isHost)) return 'Invalid hosts';
  if (!Array.isArray(runs) || runs.length > AGENT_RUNS_MAX) return 'Invalid runs';
  if (!runs.every(isRun)) return 'Invalid run';
  return null;
}

/** The body as text, or null as soon as it is over the limit (its length header is not trusted). */
export async function readLimited(request: Request, limit: number): Promise<string | null> {
  if (!request.body) return '';
  const reader = (request.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}
