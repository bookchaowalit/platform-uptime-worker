/** The agent runs (Claude Code jobs on the owner's machines), as WSL last reported them. Read only: nothing here
 *  starts or changes a run. The body is the hub's run record contract, already cut and cleaned by its publisher
 *  (infra/scripts/agent/agent_runs_publish.py); this Worker checks its shape and keeps the latest one. */

export const AGENT_RUNS_KEY = 'agent-runs';
export const AGENT_RUNS_SCHEMA = 'solo-empire.agent-run-report.v1';
export const AGENT_RUNS_MAX_BYTES = 256 * 1024;
export const AGENT_RUNS_MAX = 100;
/** A machine that stopped reporting must not leave old runs that look current for ever. */
export const AGENT_RUNS_TTL_SECONDS = 14 * 86_400;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const isHost = (h: unknown): boolean =>
  isObject(h) && typeof h.host === 'string' && typeof h.read === 'boolean' && typeof h.note === 'string' && Array.isArray(h.providers);

/** Why the report is refused, or null when it has the contract's shape. */
export function agentRunsProblem(body: unknown): string | null {
  if (!isObject(body) || body.schema !== AGENT_RUNS_SCHEMA) return 'Unknown schema';
  if (typeof body.generated !== 'number' || !Number.isFinite(body.generated)) return 'Invalid generated time';
  const { states, hosts, runs } = body;
  if (!Array.isArray(states) || !states.every((s) => typeof s === 'string')) return 'Invalid states';
  if (!Array.isArray(hosts) || !hosts.every(isHost)) return 'Invalid hosts';
  if (!Array.isArray(runs) || runs.length > AGENT_RUNS_MAX) return 'Invalid runs';
  if (!runs.every((r) => isObject(r) && ['run_id', 'state', 'host'].every((k) => typeof r[k] === 'string'))) return 'Invalid run';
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
