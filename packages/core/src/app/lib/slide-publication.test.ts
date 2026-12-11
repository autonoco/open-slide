import { afterEach, describe, expect, it, vi } from 'vitest';
import { offerSlidePublication } from './slide-publication';

const toast = vi.hoisted(() => ({
  warning:
    vi.fn<
      (message: string, options: { action?: { onClick: (event: Event) => Promise<void> } }) => void
    >(),
  dismiss: vi.fn(),
  success: vi.fn(),
}));
vi.mock('sonner', () => ({ toast }));

describe('slide publication notices', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('dismisses an older pending notice when publication succeeds', () => {
    const id = 'confirmed';
    offerSlidePublication(id, 'Saved first', {
      published: false,
      publicationRevision: 'first',
      publicationOrder: 1,
    });
    offerSlidePublication(id, 'Next save', { published: true, publicationOrder: 2 });
    expect(toast.dismiss).toHaveBeenCalledExactlyOnceWith(`slide-publication:${id}`);
  });

  it('ignores older publication results that arrive after a newer warning', () => {
    const id = 'out-of-order';
    offerSlidePublication(id, 'Latest save', {
      published: false,
      publicationRevision: 'latest',
      publicationOrder: 3,
    });
    offerSlidePublication(id, 'Older success', { published: true, publicationOrder: 2 });
    offerSlidePublication(id, 'Oldest failure', {
      published: false,
      publicationRevision: 'oldest',
      publicationOrder: 1,
    });
    expect(toast.dismiss).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledTimes(1);
    expect(toast.warning.mock.lastCall?.[0]).toBe('Latest save');
  });

  it('accepts a retry success that follows a newer failure on the server', async () => {
    let confirm!: (res: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      confirm = resolve;
    });
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(pending));
    const id = 'retry-success';
    offerSlidePublication(id, 'First failure', {
      published: false,
      publicationRevision: 'same',
      publicationOrder: 1,
    });
    const action = toast.warning.mock.lastCall?.[1].action;
    expect(action).toBeDefined();
    const completion = action?.onClick(new Event('click'));
    offerSlidePublication(id, 'Second failure', {
      published: false,
      publicationRevision: 'same',
      publicationOrder: 2,
    });
    confirm(Response.json({ published: true, publicationOrder: 3 }));
    await completion;
    expect(toast.success).toHaveBeenCalledOnce();
  });

  it('keeps a newer retry when an older one succeeds later', async () => {
    let confirm!: (response: Response) => void;
    const oldResponse = new Promise<Response>((resolve) => {
      confirm = resolve;
    });
    const fetch = vi
      .fn()
      .mockReturnValueOnce(oldResponse)
      .mockResolvedValueOnce(Response.json({ published: true, publicationOrder: 4 }));
    vi.stubGlobal('fetch', fetch);
    const id = 'overlapping-retries';
    offerSlidePublication(id, 'First failure', {
      published: false,
      publicationRevision: 'old',
      publicationOrder: 1,
    });
    const event = new Event('click', { cancelable: true });
    const completion = toast.warning.mock.lastCall?.[1].action?.onClick(event);
    expect(event.defaultPrevented).toBe(true);
    offerSlidePublication(id, 'Latest failure', {
      published: false,
      publicationRevision: 'latest',
      publicationOrder: 3,
    });
    confirm(Response.json({ published: true, publicationOrder: 2 }));
    await completion;
    expect(toast.success).not.toHaveBeenCalled();
    await toast.warning.mock.lastCall?.[1].action?.onClick(new Event('click'));
    expect(fetch.mock.lastCall?.[1].body).toBe(JSON.stringify({ revision: 'latest' }));
    expect(toast.success).toHaveBeenCalledOnce();
  });

  it('keeps the current retry when an older retry fails later', async () => {
    let fail!: (reason: Error) => void;
    const pending = new Promise<Response>((_, reject) => {
      fail = reject;
    });
    const fetch = vi.fn().mockReturnValueOnce(pending).mockResolvedValueOnce(new Response());
    vi.stubGlobal('fetch', fetch);
    const id = 'race';
    offerSlidePublication(id, 'Saved first', {
      published: false,
      publicationRevision: 'first',
      publicationOrder: 1,
    });
    const oldRetry = toast.warning.mock.lastCall?.[1].action;
    expect(oldRetry).toBeDefined();
    const completion = oldRetry?.onClick(new Event('click'));
    offerSlidePublication(id, 'Saved next', {
      published: false,
      publicationRevision: 'next',
      publicationOrder: 2,
    });
    const newRetry = toast.warning.mock.lastCall?.[1].action;
    fail(new Error('request failed'));
    await completion;
    expect(toast.warning).toHaveBeenCalledTimes(2);
    expect(toast.warning.mock.lastCall?.[0]).toBe('Saved next');
    await newRetry?.onClick(new Event('click'));
    expect(fetch.mock.lastCall?.[1].body).toBe(JSON.stringify({ revision: 'next' }));
    expect(toast.success).toHaveBeenCalledOnce();
  });
});
