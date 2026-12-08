import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});
async function fixture(href: string, prod: boolean, hosted: boolean) {
  vi.resetModules();
  vi.stubEnv('PROD', prod);
  vi.stubEnv('VITE_BUTTONS_HOSTED', hosted ? 'true' : 'false');
  const assign = vi.fn();
  vi.stubGlobal('window', { location: { href, assign } });
  const { switchHostedEditor } = await import('./hosted-editor');
  return { assign, switchHostedEditor };
}
it('keeps ordinary static deployments and local development unchanged', async () => {
  const f = await fixture('https://example.com/s/invoice', true, false);
  expect(f.switchHostedEditor(true)).toBe(false);
  expect(f.assign).not.toHaveBeenCalled();
});
it('opens the live editor without losing the document, query, or hash', async () => {
  const f = await fixture('https://example.com/s/invoice?view=outline#page2', true, true);
  expect(f.switchHostedEditor(true)).toBe(true);
  expect(f.assign).toHaveBeenCalledWith('https://example.com/s/invoice?view=outline&edit=1#page2');
});
it('returns from live editing to the latest published document', async () => {
  const f = await fixture('https://example.com/s/invoice?edit=1#page2', false, false);
  expect(f.switchHostedEditor(false)).toBe(true);
  expect(f.assign).toHaveBeenCalledWith('https://example.com/s/invoice#page2');
});

async function assetsFixture(href: string, opts: { hosted: boolean; worker?: boolean }) {
  vi.resetModules();
  vi.stubEnv('PROD', true);
  vi.stubEnv('DEV', false);
  vi.stubEnv('BASE_URL', '/');
  vi.stubEnv('VITE_BUTTONS_HOSTED', opts.hosted ? 'true' : 'false');
  vi.stubEnv('VITE_BUTTONS_WORKER_EDITOR', opts.worker ? 'true' : 'false');
  const assign = vi.fn();
  vi.stubGlobal('window', { location: { href, assign } });
  const mod = await import('./hosted-editor');
  return { assign, ...mod };
}
it('opens assets in the live editor from a published hosted build', async () => {
  const f = await assetsFixture('https://example.com/?f=sales#top', { hosted: true });
  expect(f.canOpenAssets).toBe(true);
  expect(f.openHostedAssets()).toBe(true);
  expect(f.assign).toHaveBeenCalledWith('https://example.com/assets?edit=1');
});
it('offers no assets page where no dev server can serve it', async () => {
  for (const opts of [{ hosted: false }, { hosted: true, worker: true }]) {
    const f = await assetsFixture('https://example.com/', opts);
    expect(f.canOpenAssets).toBe(false);
    expect(f.openHostedAssets()).toBe(false);
    expect(f.assign).not.toHaveBeenCalled();
  }
});
it('stays on the page inside the live editor', async () => {
  vi.resetModules();
  vi.stubEnv('DEV', true);
  vi.stubEnv('PROD', false);
  const assign = vi.fn();
  vi.stubGlobal('window', { location: { href: 'https://example.com/assets?edit=1', assign } });
  const { canOpenAssets, openHostedAssets } = await import('./hosted-editor');
  expect(canOpenAssets).toBe(true);
  expect(openHostedAssets()).toBe(false);
  expect(assign).not.toHaveBeenCalled();
});
it('does not reload again when the editor request came back published', async () => {
  const f = await assetsFixture('https://example.com/assets?edit=1', { hosted: true });
  expect(f.openHostedAssets()).toBe(false);
  expect(f.assign).not.toHaveBeenCalled();
});
