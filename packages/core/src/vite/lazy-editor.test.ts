import { once } from 'node:events';
import fs, { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer, mergeConfig, type ViteDevServer } from 'vite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EditorActionRelay } from '../app/lib/editor-action-protocol.ts';
import { createViteConfig } from './config.ts';
import { editorSourceRevision } from './editor-actions.ts';
import { makeContext } from './routes/context.ts';

const slideId = 'example';
const initial = [
  'const Page = () => (',
  '  <div>',
  '    <h1 data-slide-edit-id="headline" style={{',
  "      color: 'white',",
  "      fontSize: '24px',",
  '    }}>Hello</h1>',
  '    <p>Intended target</p>',
  '    <p>Neighbor A</p>',
  '    <p>Neighbor B</p>',
  '    <p>Neighbor C</p>',
  '  </div>',
  ');',
  'export default [Page];',
  '',
].join('\n');

let root: string;
let compiled: string;
let authoring: string;
let vite: ViteDevServer | undefined;
let http: Server | undefined;
let origin: string;
const relay = vi.fn<EditorActionRelay>();

async function writeFixture(directory: string, id = slideId): Promise<string> {
  const folder = path.join(root, directory, id);
  await mkdir(folder, { recursive: true });
  const file = path.join(folder, 'index.tsx');
  await writeFile(file, initial, 'utf8');
  return file;
}

function jsonRequest(route: string, body: object, method = 'POST'): Promise<Response> {
  return fetch(new URL(route, origin), {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ slideId, ...body }),
  });
}

describe('lazy editor source and revisions', () => {
  beforeEach(async () => {
    relay.mockReset().mockResolvedValue(undefined);
    root = await mkdtemp(path.join(tmpdir(), 'open-slide-lazy-editor-'));
    [compiled, authoring] = await Promise.all([
      writeFixture('compiled'),
      writeFixture('authoring'),
    ]);
    const config = await createViteConfig({
      userCwd: root,
      config: { slidesDir: 'compiled' },
      mode: 'serve',
      editorActionBroadcasts: true,
      editorActionSourceDir: 'authoring',
      editorActionRelay: relay,
    });
    vite = await createServer(
      mergeConfig(config, {
        logLevel: 'silent',
        server: { middlewareMode: true, watch: null, ws: false },
      }),
    );
    http = createHttpServer(vite.middlewares);
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => {
      if (http) http.close(() => resolve());
      else resolve();
    });
    http = undefined;
    await vite?.close();
    vite = undefined;
    await rm(root, { recursive: true, force: true });
  });

  it('rejects equal or nested configured roots, including directory aliases', async () => {
    const config = { userCwd: root, coreVersion: 'test', agentEnabled: false };
    await symlink(path.join(root, 'compiled'), path.join(root, 'alias'), 'dir');
    for (const [slidesDir, editorActionSourceDir] of [
      ['compiled', 'compiled'],
      ['compiled', 'compiled/inner'],
      ['authoring/compiled', 'authoring'],
      ['compiled', 'alias/new'],
    ]) {
      expect(() => makeContext({ ...config, slidesDir, editorActionSourceDir })).toThrow(
        'non-overlapping directories',
      );
    }
    expect(
      makeContext({
        ...config,
        slidesDir: 'compiled',
        editorActionSourceDir: 'compiled-authoring',
      }),
    ).toHaveProperty('editorActionSourceRoot', path.join(root, 'compiled-authoring'));
  });

  it('only publishes on a document open initiated by the user or the editor origin', async () => {
    const saved = await jsonRequest('/__notes', { index: 0, text: 'Pending source' }, 'PUT');
    expect(saved.ok).toBe(true);
    const headers = { accept: 'text/html' };
    for (const site of [undefined, 'cross-site', 'same-site']) {
      const opened = await fetch(new URL('/s/example', origin), {
        headers: site ? { ...headers, 'sec-fetch-site': site } : headers,
      });
      await opened.text();
      expect(await readFile(compiled, 'utf8')).toBe(initial);
    }
    const opened = await fetch(new URL('/s/example', origin), {
      headers: { ...headers, 'sec-fetch-site': 'same-origin' },
    });
    expect(opened.ok).toBe(true);
    await opened.text();
    expect(await readFile(compiled, 'utf8')).toContain('Pending source');
  });

  it('keeps saved speaker notes when the next client opens the deck', async () => {
    const saved = await jsonRequest('/__notes', { index: 0, text: 'Preserve this note.' }, 'PUT');
    expect(saved.status).toBe(200);
    await expect(saved.json()).resolves.toEqual({ ok: true, changed: true });
    const source = await readFile(authoring, 'utf8');
    expect(source).toContain('Preserve this note.');
    expect(await readFile(compiled, 'utf8')).toBe(initial);

    const opened = await fetch(new URL(`/s/${slideId}`, origin), {
      headers: { accept: 'text/html', 'sec-fetch-site': 'none' },
    });
    expect(opened.status).toBe(200);
    await opened.text();
    expect(await readFile(compiled, 'utf8')).toBe(source);
    expect(await readFile(authoring, 'utf8')).toBe(source);
  });

  it('rejects missing and stale revisions after an edit moves the source coordinates', async () => {
    const originalRevision = editorSourceRevision(initial);
    const edit = await jsonRequest('/__edit/batch', {
      baseRevision: originalRevision,
      edits: [
        {
          line: 3,
          column: 4,
          editorTarget: 'headline',
          ops: [{ kind: 'set-style', key: 'color', value: 'gold' }],
        },
      ],
    });
    expect(edit.status).toBe(200);
    await expect(edit.json()).resolves.toMatchObject({ changed: true, results: [{ ok: true }] });
    const latest = await readFile(authoring, 'utf8');
    expect(latest.split('\n')[6]).toContain('Neighbor C');
    expect(await readFile(compiled, 'utf8')).toBe(initial);

    const stale = { line: 7, column: 4, ops: [{ kind: 'set-style', key: 'color', value: 'blue' }] };
    const withoutRevision = await jsonRequest('/__edit', stale);
    expect(withoutRevision.status).toBe(409);
    await withoutRevision.json();
    const dryRun = await jsonRequest('/__edit/batch', {
      dryRun: true,
      baseRevision: originalRevision,
      edits: [{ line: stale.line, column: stale.column, ops: [{ kind: 'copy-element' }] }],
    });
    expect(dryRun.status).toBe(409);
    await dryRun.json();
    expect(await readFile(compiled, 'utf8')).toBe(initial);

    const staleBatch = await jsonRequest('/__edit/batch', {
      baseRevision: originalRevision,
      edits: [stale],
    });
    expect(staleBatch.status).toBe(409);
    await staleBatch.json();
    expect(await readFile(authoring, 'utf8')).toBe(latest);

    const safe = await jsonRequest('/__edit', {
      ...stale,
      line: 4,
      baseRevision: editorSourceRevision(latest),
    });
    expect(safe.status).toBe(200);
    await expect(safe.json()).resolves.toEqual({ ok: true, changed: true });
    const result = await readFile(authoring, 'utf8');
    expect(result).toContain("color: 'blue' }}>Intended target");
    expect(result).toContain('<p>Neighbor C</p>');
  });

  it('keeps page and comment changes in authoring source across direct opens', async () => {
    const page = await jsonRequest('/__slides/example/pages/0/duplicate', {});
    expect(page.status).toBe(200);
    await page.json();
    const withPage = await readFile(authoring, 'utf8');
    expect(withPage).not.toBe(initial);
    const comment = await jsonRequest('/__comments/add', {
      line: 3,
      column: 4,
      text: 'A saved comment',
      baseRevision: editorSourceRevision(withPage),
    });
    expect(comment.status).toBe(200);
    const { id } = await comment.json();
    await expect(
      (await jsonRequest(`/__comments/${id}`, { text: 'Updated comment' }, 'PUT')).json(),
    ).resolves.toEqual({ ok: true });
    const saved = await readFile(authoring, 'utf8');
    expect(saved).not.toBe(withPage);
    const opened = await fetch(new URL('/s/example', origin), {
      headers: { accept: 'text/html', 'sec-fetch-site': 'none' },
    });
    await opened.text();
    expect(await readFile(compiled, 'utf8')).toBe(saved);
    const listed = await fetch(new URL('/__comments?slideId=example', origin));
    await expect(listed.json()).resolves.toMatchObject({
      comments: [{ id, note: 'Updated comment' }],
    });
  });

  it('returns compiled pin coordinates with the latest notes while the sources differ', async () => {
    const add = await jsonRequest('/__comments/add', {
      line: 7,
      column: 4,
      text: 'Pin this target',
      baseRevision: editorSourceRevision(initial),
    });
    expect(add.ok).toBe(true);
    const { id } = await add.json();
    const published = await readFile(compiled, 'utf8');
    await writeFile(authoring, `\n\n${published.replace('Intended target', 'Updated target')}`);
    const getComments = async () =>
      (await fetch(new URL('/__comments?slideId=example', origin))).json();
    const beforeOpen = await getComments();
    expect(beforeOpen).toMatchObject({
      comments: [
        {
          id,
          targetRevision: editorSourceRevision(published),
          target: { line: expect.any(Number), column: 4 },
        },
      ],
    });
    const opened = await fetch(new URL('/s/example', origin), {
      headers: { accept: 'text/html', 'sec-fetch-site': 'none' },
    });
    await opened.text();
    const afterOpen = await getComments();
    expect(afterOpen.comments[0].target.line).toBe(beforeOpen.comments[0].target.line + 2);
  });

  it('preserves the authoring directory when removal of the compiled copy fails', async () => {
    const remove = fs.rm;
    const spy = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
      if (file === path.dirname(compiled)) throw new Error('compiled directory unavailable');
      return remove(file, options);
    });
    try {
      const failed = await jsonRequest('/__slides/example', {}, 'DELETE');
      expect(failed.ok).toBe(false);
      await failed.json();
      expect(await readFile(authoring, 'utf8')).toBe(initial);
    } finally {
      spy.mockRestore();
    }
    const retried = await jsonRequest('/__slides/example', {}, 'DELETE');
    expect(retried.ok).toBe(true);
    await expect(readFile(authoring, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(compiled, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps a new slide available when only temporary source cleanup fails', async () => {
    const remove = fs.rm;
    const spy = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
      if (String(file).startsWith(path.join(root, 'authoring')) && String(file).endsWith('.tmp')) {
        throw new Error('cleanup unavailable');
      }
      return remove(file, options);
    });
    try {
      const response = await jsonRequest('/__slides', {});
      expect(response.ok).toBe(true);
      const { slideId: newId } = await response.json();
      const stored = await readFile(path.join(root, 'authoring', newId, 'index.tsx'), 'utf8');
      expect(stored).toContain('export default');
      expect(await readFile(path.join(root, 'compiled', newId, 'index.tsx'), 'utf8')).toBe(stored);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    ['@global', '@assets', (root: string) => path.join(root, 'assets')],
    [slideId, './assets', () => path.join(path.dirname(compiled), 'assets')],
  ] as const)(
    'protects asset usage in unpublished source for %s',
    async (scope, imports, assetDir) => {
      const directory = assetDir(root);
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, 'saved.png'), 'image');
      await writeFile(
        authoring,
        `import saved from '${imports}/saved.png';\nexport default [() => <img src={saved} />];`,
      );
      const assetRoute = `/__assets/${scope}`;
      const listing = await fetch(new URL(assetRoute, origin));
      await expect(listing.json()).resolves.toMatchObject({
        assets: [{ name: 'saved.png', unused: false }],
      });
      const usages = await fetch(new URL(`${assetRoute}/saved.png/usages`, origin));
      await expect(usages.json()).resolves.toEqual({
        usages: [{ slideId, count: 1 }],
        totalCount: 1,
      });
      const deletion = await fetch(new URL(`${assetRoute}/saved.png`, origin), {
        method: 'DELETE',
      });
      expect(deletion.status).toBe(409);
      expect(await readFile(path.join(directory, 'saved.png'), 'utf8')).toBe('image');
      expect(await readFile(compiled, 'utf8')).toBe(initial);
    },
  );

  it('retires deleted authoring content before another slide uses the same ID', async () => {
    const other = await Promise.all([
      writeFixture('compiled', 'other'),
      writeFixture('authoring', 'other'),
    ]);
    await writeFile(other[1], initial.replace('>Hello<', '>Replacement<'));
    const deleted = await jsonRequest('/__slides/example', {}, 'DELETE');
    expect(deleted.status).toBe(200);
    await deleted.json();
    await expect(readFile(authoring, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

    const duplicated = await jsonRequest('/__slides/other/duplicate', { newId: 'example' });
    expect(duplicated.status).toBe(200);
    await duplicated.json();
    const opened = await fetch(new URL('/s/example', origin), {
      headers: { accept: 'text/html', 'sec-fetch-site': 'none' },
    });
    await opened.text();
    expect(await readFile(authoring, 'utf8')).toContain('>Replacement<');
    expect(await readFile(compiled, 'utf8')).toContain('>Replacement<');
  });

  it('keeps the agent from writing into the disposable tree in split-source mode', async () => {
    const status = await fetch(new URL('/__agent/status', origin));
    await expect(status.json()).resolves.toMatchObject({ enabled: false });
    const turn = await jsonRequest('/__agent/turn', { text: 'Edit this slide' });
    expect(turn.status).toBe(404);
    await expect(turn.json()).resolves.toMatchObject({ error: 'agent panel disabled' });
  });

  it('reports a committed editor save and refreshes the build input when delivery fails', async () => {
    relay.mockRejectedValueOnce(new Error('relay unavailable'));
    const response = await jsonRequest('/__edit', {
      baseRevision: editorSourceRevision(initial),
      line: 3,
      column: 4,
      editorTarget: 'headline',
      editorClientId: 'a'.repeat(32),
      ops: [{ kind: 'set-text', value: 'Still saved' }],
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, changed: true });
    const saved = await readFile(authoring, 'utf8');
    expect(saved).toContain('Still saved');
    expect(await readFile(compiled, 'utf8')).toBe(saved);
  });

  it('bounds a hung notes relay and lets another save acquire the same source lock', async () => {
    let begin!: (signal: AbortSignal) => void;
    const started = new Promise<AbortSignal>((resolve) => {
      begin = resolve;
    });
    relay.mockImplementationOnce((_, signal) => {
      begin(signal);
      return new Promise(() => {});
    });
    const notes = jsonRequest('/__notes', { index: 0, text: 'Saved through timeout' }, 'PUT');
    const signal = await started;
    const next = jsonRequest('/__notes', { index: 1, text: 'Saved behind the first' }, 'PUT');
    for (const response of await Promise.all([notes, next])) {
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ ok: true, changed: true });
    }
    expect(signal.aborted).toBe(true);
    const saved = await readFile(authoring, 'utf8');
    expect(saved).toContain('Saved through timeout');
    expect(saved).toContain('Saved behind the first');
    expect(await readFile(compiled, 'utf8')).toContain('Saved through timeout');
  });

  it('publishes a mixed batch without sending a replay revision for an incomplete view', async () => {
    const response = await jsonRequest('/__edit/batch', {
      baseRevision: editorSourceRevision(initial),
      edits: [
        {
          line: 3,
          column: 4,
          editorTarget: 'headline',
          ops: [
            { kind: 'set-style', key: 'color', value: 'gold' },
            { kind: 'set-style', key: 'lineHeight', value: '2' },
          ],
        },
      ],
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      changed: true,
      results: [{ ok: true }],
    });
    expect(relay).not.toHaveBeenCalled();
    const saved = await readFile(authoring, 'utf8');
    expect(saved).toContain('lineHeight:');
    expect(await readFile(compiled, 'utf8')).toBe(saved);
  });
});
