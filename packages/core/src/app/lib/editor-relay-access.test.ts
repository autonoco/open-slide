import { afterEach, expect, it, vi } from 'vitest';
import { EDITOR_ACTION_ACCESS_PATH } from './editor-action-protocol';
import { requestEditorRelayAccess } from './editor-relay-access';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each([200, 204, 302, 403])(
  'requires an explicit grant and does not retry HTTP %i',
  async (status) => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status }));
    vi.stubGlobal('fetch', fetch);
    const { signal } = new AbortController();
    expect(await requestEditorRelayAccess(signal)).toBe(status === 204);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(EDITOR_ACTION_ACCESS_PATH, {
      cache: 'no-store',
      redirect: 'manual',
      signal,
    });
  },
);

it('retries a failed connection and an unavailable editor session with bounded delays', async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(new TypeError('connection unavailable'))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetch);
  const allowed = requestEditorRelayAccess(new AbortController().signal);
  await vi.runAllTimersAsync();
  await expect(allowed).resolves.toBe(true);
  expect(fetch).toHaveBeenCalledTimes(3);

  fetch.mockReset().mockResolvedValue(new Response(null, { status: 503 }));
  const stillUnavailable = requestEditorRelayAccess(new AbortController().signal);
  await vi.runAllTimersAsync();
  await expect(stillUnavailable).resolves.toBe(false);
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('cancels an outstanding access retry when the browser leaves', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 503 }));
  vi.stubGlobal('fetch', fetch);
  const controller = new AbortController();
  const allowed = requestEditorRelayAccess(controller.signal);
  await vi.advanceTimersByTimeAsync(0);
  controller.abort();
  await expect(allowed).resolves.toBe(false);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});
