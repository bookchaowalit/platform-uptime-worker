import { afterEach, describe, expect, it, vi } from 'vitest';
import { boundBytes, ntfyEndpoint, ntfyHeaders, sendBackup, type DedupStore } from '../src/backup';

const TOPIC = 'test-topic-0123456789abcdef';

class Store implements DedupStore {
  map = new Map<string, string>();
  ttl: (number | undefined)[] = [];
  async get(key: string) {
    return this.map.get(key) ?? null;
  }
  async put(key: string, value: string, options?: { expirationTtl?: number }) {
    this.ttl.push(options?.expirationTtl);
    this.map.set(key, value);
  }
}

function fakeFetch(status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response('{}', { status });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

afterEach(() => vi.restoreAllMocks());

describe('ntfyEndpoint', () => {
  it('needs a long enough topic of safe characters and an https server', () => {
    expect(ntfyEndpoint({})).toBeNull();
    expect(ntfyEndpoint({ NTFY_TOPIC: 'short' })).toBeNull();
    expect(ntfyEndpoint({ NTFY_TOPIC: 'has space in the topic name' })).toBeNull();
    expect(ntfyEndpoint({ NTFY_TOPIC: TOPIC })).toBe(`https://ntfy.sh/${TOPIC}`);
    expect(ntfyEndpoint({ NTFY_TOPIC: TOPIC, NTFY_URL: 'https://push.example/' })).toBe(`https://push.example/${TOPIC}`);
    expect(ntfyEndpoint({ NTFY_TOPIC: TOPIC, NTFY_URL: 'http://push.example' })).toBeNull();
  });
});

describe('ntfyHeaders', () => {
  it('adds the bearer token only when one is set and well formed', () => {
    expect(ntfyHeaders({}, 'T').Authorization).toBeUndefined();
    expect(ntfyHeaders({ NTFY_TOKEN: 'tk_abcdefghijklmnopqrstuvwxyz012' }, 'T').Authorization).toBe(
      'Bearer tk_abcdefghijklmnopqrstuvwxyz012',
    );
    expect(ntfyHeaders({ NTFY_TOKEN: 'bad token\nX-Inject: 1' }, 'T').Authorization).toBeUndefined();
    expect(ntfyHeaders({ NTFY_TOKEN: '  ' }, 'T').Authorization).toBeUndefined();
  });

  it('sends the token with the push', async () => {
    const { fn, calls } = fakeFetch();
    await sendBackup({ NTFY_TOPIC: TOPIC, NTFY_TOKEN: 'tk_abcdefghijklmnopqrstuvwxyz012' }, ['🔴 a'], { fetch: fn });
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe('Bearer tk_abcdefghijklmnopqrstuvwxyz012');
  });
});

describe('boundBytes', () => {
  it('keeps the body under the byte limit with Thai text', () => {
    const out = boundBytes('ล่ม'.repeat(2000), 100);
    expect(new TextEncoder().encode(out).length).toBeLessThanOrEqual(100);
    expect(out.endsWith('…')).toBe(true);
    expect(boundBytes('short')).toBe('short');
  });
});

describe('sendBackup', () => {
  it('does nothing without a topic', async () => {
    const { fn, calls } = fakeFetch();
    expect(await sendBackup({}, ['🔴 a'], { fetch: fn })).toBe(false);
    expect(calls).toEqual([]);
  });

  it('posts the lines with a high priority and an ASCII title', async () => {
    const { fn, calls } = fakeFetch();
    expect(await sendBackup({ NTFY_TOPIC: TOPIC }, ['🔴 a ล่ม', '🔴 b ล่ม'], { fetch: fn })).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`https://ntfy.sh/${TOPIC}`);
    expect(calls[0].init.body).toBe('🔴 a ล่ม\n🔴 b ล่ม');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Priority).toBe('high');
    expect(/^[\x20-\x7e]+$/.test(headers.Title)).toBe(true);
  });

  it('pushes each line once per day with a store', async () => {
    const store = new Store();
    const { fn, calls } = fakeFetch();
    await sendBackup({ NTFY_TOPIC: TOPIC }, ['🔴 a'], { fetch: fn, store });
    await sendBackup({ NTFY_TOPIC: TOPIC }, ['🔴 a', '🔴 b'], { fetch: fn, store });
    await sendBackup({ NTFY_TOPIC: TOPIC }, ['🔴 a', '🔴 b'], { fetch: fn, store });
    expect(calls.map((c) => c.init.body)).toEqual(['🔴 a', '🔴 b']);
    expect(store.ttl.every((t) => t === 86_400)).toBe(true);
  });

  it('does not remember lines ntfy refused, and never logs the topic', async () => {
    const store = new Store();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const refused = fakeFetch(500);
    expect(await sendBackup({ NTFY_TOPIC: TOPIC }, ['🔴 a'], { fetch: refused.fn, store })).toBe(false);
    expect(store.map.size).toBe(0);
    const thrower = vi.fn(async () => {
      throw new Error(`connect https://ntfy.sh/${TOPIC}`);
    }) as unknown as typeof fetch;
    expect(await sendBackup({ NTFY_TOPIC: TOPIC }, ['🔴 a'], { fetch: thrower, store })).toBe(false);
    expect(JSON.stringify(error.mock.calls)).not.toContain(TOPIC);
    const ok = fakeFetch();
    expect(await sendBackup({ NTFY_TOPIC: TOPIC }, ['🔴 a'], { fetch: ok.fn, store })).toBe(true);
    expect(ok.calls).toHaveLength(1);
  });
});
