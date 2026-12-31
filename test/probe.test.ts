import { describe, expect, it, vi } from 'vitest';
import { probeTarget } from '../src/monitor';
import type { Target } from '../src/targets';

const json = (body: unknown, status = 200) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const storeTarget: Target = {
  name: 'knowledge-api',
  url: 'https://example.test/ready',
  group: 'own',
  json: { field: 'store', down: ['unavailable'], retry: ['checking'], retryAfterMs: 5 },
};

const run = (target: Target, ...responses: Response[]) => {
  const fetchFn = vi.fn(async () => {
    const next = responses.shift();
    if (!next) throw new Error('unexpected fetch');
    return next;
  });
  const sleep = vi.fn(async () => {});
  return { fetchFn, sleep, result: probeTarget(target, fetchFn, sleep) };
};

describe('probeTarget without a JSON check', () => {
  const plain: Target = { name: 'tasks-api', url: 'https://example.test/health', group: 'own' };

  it('is up on 2xx whatever the body says', async () => {
    expect(await run(plain, json({ store: 'unavailable' })).result).toMatchObject({ ok: true });
  });

  it('is down on a non-2xx status', async () => {
    expect(await run(plain, json({}, 503)).result).toMatchObject({ ok: false, error: 'HTTP 503' });
  });

  it('reports a timeout by name', async () => {
    const fetchFn = vi.fn(async () => {
      throw Object.assign(new Error('aborted'), { name: 'TimeoutError' });
    });
    expect(await probeTarget(plain, fetchFn)).toMatchObject({ ok: false, error: 'timeout after 10s' });
  });

  it('gives a sleeping service longer to start, and asks it once', async () => {
    const limit = vi.spyOn(AbortSignal, 'timeout');
    try {
      const awake = run(plain, json({}));
      await awake.result;
      expect(limit).toHaveBeenLastCalledWith(10_000);
      const asleep = run({ ...plain, sleeps: true }, json({}));
      expect(await asleep.result).toMatchObject({ ok: true });
      expect(limit).toHaveBeenLastCalledWith(40_000);
      expect(asleep.fetchFn).toHaveBeenCalledTimes(1);
    } finally {
      limit.mockRestore();
    }
  });

  it('names the longer limit when a sleeping service never answers', async () => {
    const fetchFn = vi.fn(async () => {
      throw Object.assign(new Error('aborted'), { name: 'TimeoutError' });
    });
    expect(await probeTarget({ ...plain, sleeps: true }, fetchFn)).toMatchObject({ ok: false, error: 'timeout after 40s' });
  });
});

describe('probeTarget with a JSON check', () => {
  it('is up when the field holds a good value', async () => {
    const { result, fetchFn } = run(storeTarget, json({ status: 'ready', store: 'available' }));
    expect(await result).toMatchObject({ ok: true });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('is down on HTTP 200 when the field holds a down value', async () => {
    expect(await run(storeTarget, json({ status: 'ready', store: 'unavailable' })).result).toMatchObject({
      ok: false,
      error: 'store unavailable',
    });
  });

  it('reads a retry value once more after the delay and judges the second answer', async () => {
    const { result, fetchFn, sleep } = run(storeTarget, json({ store: 'checking' }), json({ store: 'unavailable' }));
    expect(await result).toMatchObject({ ok: false, error: 'store unavailable' });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(5);
  });

  it('counts a value that is still pending after the retry as up', async () => {
    const { result, fetchFn } = run(storeTarget, json({ store: 'checking' }), json({ store: 'checking' }));
    expect(await result).toMatchObject({ ok: true });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('is down when the retry answers a non-2xx status', async () => {
    expect(await run(storeTarget, json({ store: 'checking' }), json({}, 502)).result).toMatchObject({ ok: false, error: 'HTTP 502' });
  });

  it('is down when the field is missing or the body is not JSON', async () => {
    expect(await run(storeTarget, json({ status: 'ready' })).result).toMatchObject({ ok: false, error: 'no store in response' });
    expect(await run(storeTarget, json('<html>ok</html>')).result).toMatchObject({ ok: false, error: 'no store in response' });
    expect(await run(storeTarget, json(['store'])).result).toMatchObject({ ok: false, error: 'no store in response' });
  });

  it('is down on a non-2xx status without reading the field', async () => {
    expect(await run(storeTarget, json({ store: 'available' }, 500)).result).toMatchObject({ ok: false, error: 'HTTP 500' });
  });
});
