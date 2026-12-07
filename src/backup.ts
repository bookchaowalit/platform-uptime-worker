// Backup alert channel: ntfy push (https://ntfy.sh) when Telegram does not accept an alert.
// The topic name is the only secret (anyone who knows it can read the topic), so it lives in the
// NTFY_TOPIC secret and is never logged. Alert text carries service names and states only.

export interface BackupEnv {
  /** ntfy topic; unset = no backup channel. 16-64 characters of [A-Za-z0-9_-]. */
  NTFY_TOPIC?: string;
  /** ntfy server; default https://ntfy.sh. */
  NTFY_URL?: string;
}

/** The part of KVNamespace the dedup needs: each line is pushed once per day, not on every retry. */
export interface DedupStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

export interface BackupOptions {
  fetch?: typeof fetch;
  store?: DedupStore;
  title?: string;
}

export const BACKUP_TITLE = 'Solo Empire monitor (backup: Telegram did not accept)';
const DEDUP_PREFIX = 'ntfy:';
const DEDUP_TTL_SECONDS = 86_400;
// ntfy turns a body over 4 096 bytes into an attachment; Thai text is 3 bytes per character.
const MAX_BODY_BYTES = 4_000;
const TOPIC = /^[A-Za-z0-9_-]{16,64}$/;

export function ntfyEndpoint(env: BackupEnv): string | null {
  const topic = env.NTFY_TOPIC?.trim();
  if (!topic || !TOPIC.test(topic)) return null;
  const base = (env.NTFY_URL?.trim() || 'https://ntfy.sh').replace(/\/+$/, '');
  if (!base.startsWith('https://')) return null;
  return `${base}/${topic}`;
}

export function boundBytes(text: string, max = MAX_BODY_BYTES): string {
  const encoder = new TextEncoder();
  if (encoder.encode(text).length <= max) return text;
  let out = '';
  let used = 0;
  const tail = '\n…';
  const budget = max - encoder.encode(tail).length;
  for (const ch of text) {
    const size = encoder.encode(ch).length;
    if (used + size > budget) break;
    out += ch;
    used += size;
  }
  return out + tail;
}

async function dedupKey(line: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(line));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return DEDUP_PREFIX + hex.slice(0, 32);
}

/**
 * Push `lines` to ntfy. With a store, lines already pushed in the last 24 h are skipped, so a queue
 * that Telegram keeps refusing reaches the phone once, not every five minutes. Returns true when ntfy
 * accepted the message or there was nothing new to send; false when not configured or not accepted.
 * Never throws.
 */
export async function sendBackup(env: BackupEnv, lines: string[], options: BackupOptions = {}): Promise<boolean> {
  const url = ntfyEndpoint(env);
  if (!url || !lines.length) return false;
  const fetchFn = options.fetch ?? fetch;
  const { store } = options;
  let todo = lines.map((line) => ({ line, key: '' }));
  if (store) {
    const checked = [];
    for (const item of todo) {
      const key = await dedupKey(item.line);
      let seen = false;
      try {
        seen = (await store.get(key)) !== null;
      } catch {
        // a failed read sends again: a duplicate is better than a lost alert
      }
      if (!seen) checked.push({ line: item.line, key });
    }
    todo = checked;
  }
  if (!todo.length) return true;
  try {
    const response = await fetchFn(url, {
      method: 'POST',
      headers: { Title: options.title ?? BACKUP_TITLE, Priority: 'high', Tags: 'warning' },
      body: boundBytes(todo.map((t) => t.line).join('\n')),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      console.error('ntfy send failed', response.status);
      return false;
    }
  } catch (error) {
    // Name only: a fetch error message can carry the URL, which holds the topic.
    console.error('ntfy send failed', error instanceof Error ? error.name : 'unknown error');
    return false;
  }
  if (store) {
    for (const { key } of todo) {
      try {
        await store.put(key, '1', { expirationTtl: DEDUP_TTL_SECONDS });
      } catch {
        // not remembered: at worst the line is pushed once more
      }
    }
  }
  return true;
}
