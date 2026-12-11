import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs, { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer, mergeConfig, type ViteDevServer } from 'vite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EditorActionRelay } from '../app/lib/editor-action-protocol.ts';
import { EDITOR_ACTION_ACCESS_PATH } from '../app/lib/editor-action-protocol.ts';
import { pageLayoutOfSource } from '../editing/slide-ops.ts';
import { foldersManifestPath, readManifest, writeManifest } from '../files/folders.ts';
import type { EditorRequestAuthorizer } from '../http/request-guard.ts';
import { createViteConfig } from './config.ts';
import * as editorActions from './editor-actions.ts';
import { editorSlideInstance, editorSourceRevision } from './editor-actions.ts';
import * as fileLocks from './file-lock.ts';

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
const authorizeEditor = vi.fn<EditorRequestAuthorizer>();
const editorClientId = 'a'.repeat(32);

async function writeFixture(directory: string, id = slideId): Promise<string> {
  const folder = path.join(root, directory, id);
  await mkdir(folder, { recursive: true });
  const file = path.join(folder, 'index.tsx');
  await writeFile(file, initial, 'utf8');
  return file;
}

function revisionOf(source: string, id = slideId) {
  return editorSourceRevision(source, editorSlideInstance(path.join(root, 'compiled'), id));
}

function pageRevisionOf(source: string) {
  return revisionOf(pageLayoutOfSource(source));
}

function retiredRevision() {
  const retiredRoot = path.join(root, 'compiled', '.open-slide-retired');
  return editorSourceRevision(slideId, editorSlideInstance(retiredRoot, slideId));
}

function jsonRequest(
  route: string,
  body: object,
  method = 'POST',
  layout?: string,
): Promise<Response> {
  return fetch(new URL(route, origin), {
    method,
    headers: {
      'content-type': 'application/json',
      ...(layout ? { 'x-open-slide-page-layout': layout } : {}),
    },
    body: JSON.stringify({ slideId, ...body }),
  });
}

async function startVite(
  editorActionSourceDir?: string,
  {
    base,
    editorActionBroadcasts = true,
    hostRelay = true,
    editorAuthorization = authorizeEditor,
  }: {
    base?: string;
    editorActionBroadcasts?: boolean;
    hostRelay?: boolean;
    editorAuthorization?: EditorRequestAuthorizer | null;
  } = {},
) {
  const config = await createViteConfig({
    userCwd: root,
    config: { slidesDir: 'compiled', base },
    mode: 'serve',
    editorActionBroadcasts,
    editorActionSourceDir,
    editorActionRelay: hostRelay ? relay : undefined,
    authorizeEditorRequest: editorAuthorization ?? undefined,
  });
  const server = await createServer(
    mergeConfig(config, {
      logLevel: 'silent',
      server: { middlewareMode: true, watch: null, ws: false },
    }),
  );
  vite = server;
  http = createHttpServer(server.middlewares);
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  return server;
}

async function stopVite() {
  if (http) {
    const listening = http;
    await new Promise<void>((resolve) => {
      listening.close(() => resolve());
      listening.closeAllConnections();
    });
  }
  http = undefined;
  await vite?.close();
  vite = undefined;
}

describe('lazy editor source and revisions', () => {
  beforeEach(async () => {
    relay.mockReset().mockResolvedValue(undefined);
    authorizeEditor.mockReset().mockResolvedValue(true);
    root = await mkdtemp(path.join(tmpdir(), 'open-slide-lazy-editor-'));
    [compiled, authoring] = await Promise.all([
      writeFixture('compiled'),
      writeFixture('authoring'),
    ]);
    await startVite('authoring');
  });

  afterEach(async () => {
    await stopVite();
    await rm(root, { recursive: true, force: true });
  });

  it('rejects equal or nested configured roots, including directory aliases', async () => {
    await symlink(path.join(root, 'compiled'), path.join(root, 'alias'), 'dir');
    for (const [slidesDir, editorActionSourceDir] of [
      ['compiled', 'compiled'],
      ['compiled', 'compiled/inner'],
      ['authoring/compiled', 'authoring'],
      ['compiled', 'alias/new'],
    ]) {
      await expect(
        createViteConfig({ userCwd: root, config: { slidesDir }, editorActionSourceDir }),
      ).rejects.toThrow('Lazy editor source and Vite output must use non-overlapping directories.');
    }
    await expect(
      createViteConfig({
        userCwd: root,
        config: { slidesDir: 'compiled' },
        editorActionSourceDir: 'compiled-authoring',
      }),
    ).resolves.toHaveProperty('server.fs.deny');
  });

  it.each([
    ['serve', true],
    ['serve', false],
    ['build', false],
  ] as const)(
    'requires separate public assets and themes in %s mode with broadcasts set to %s',
    async (mode, editorActionBroadcasts) => {
      const opts = {
        userCwd: root,
        mode,
        editorActionBroadcasts,
        editorActionSourceDir: 'authoring',
      };
      await symlink(path.dirname(authoring), path.join(root, 'public-alias'), 'dir');
      const assetRoots = ['authoring', 'authoring/example', '.', 'public-alias'];
      if (
        await fs.stat(path.join(root, 'AUTHORING')).then(
          () => true,
          () => false,
        )
      ) {
        assetRoots.push('AUTHORING');
      }
      for (const assetsDir of assetRoots) {
        await expect(
          createViteConfig({ ...opts, config: { slidesDir: 'compiled', assetsDir } }),
        ).rejects.toThrow(
          'Lazy editor source and public assets must use non-overlapping directories.',
        );
      }
      await expect(
        createViteConfig({ ...opts, config: { slidesDir: 'compiled', themesDir: 'public-alias' } }),
      ).rejects.toThrow(
        'Lazy editor source and public themes must use non-overlapping directories.',
      );
      const config = await createViteConfig({ ...opts, config: { slidesDir: 'compiled' } });
      expect(config.publicDir).toBe(false);
      expect(config.server?.fs?.deny).toContainEqual(expect.stringContaining('/authoring/**'));
    },
  );

  it('only publishes on a qualifying document open by an authorized editor', async () => {
    const saved = await jsonRequest(
      '/__notes',
      { index: 0, text: 'Pending source', editorClientId },
      'PUT',
    );
    expect(saved.ok).toBe(true);
    const headers = { accept: 'text/html' };
    for (const site of [undefined, 'cross-site', 'same-site']) {
      const opened = await fetch(new URL('/s/example', origin), {
        headers: site ? { ...headers, 'sec-fetch-site': site } : headers,
      });
      await opened.text();
      expect(await readFile(compiled, 'utf8')).toBe(initial);
    }
    authorizeEditor.mockResolvedValueOnce(false);
    const viewer = await fetch(new URL('/s/example', origin), {
      headers: { ...headers, 'sec-fetch-site': 'same-origin' },
    });
    expect(viewer.ok).toBe(true);
    await viewer.text();
    expect(await readFile(compiled, 'utf8')).toBe(initial);
    const opened = await fetch(new URL('/s/example', origin), {
      headers: { ...headers, 'sec-fetch-site': 'same-origin' },
    });
    expect(opened.ok).toBe(true);
    await opened.text();
    expect(await readFile(compiled, 'utf8')).toContain('Pending source');
  });

  it('requires the host editor session before opening a hosted relay socket', async () => {
    const url = new URL(EDITOR_ACTION_ACCESS_PATH, origin);
    authorizeEditor.mockResolvedValueOnce(false);
    const viewer = await fetch(url);
    expect(viewer.status).toBe(403);
    expect(viewer.headers.get('cache-control')).toBe('private, no-store');
    const editor = await fetch(url);
    expect(editor.status).toBe(204);
    expect(editor.headers.get('cache-control')).toBe('private, no-store');
  });

  it('serves published notes layout and refuses editor mutations without host authorization', async () => {
    const draft = initial.replace(
      'export default [Page];',
      'const Other = () => null;\nexport default [Page, Other];',
    );
    await writeFile(authoring, draft);
    const layout = () => fetch(new URL('/__notes?slideId=example', origin));
    await expect((await layout()).json()).resolves.toEqual({ layout: pageLayoutOfSource(draft) });

    await stopVite();
    await startVite('authoring', { editorAuthorization: null });
    await expect((await layout()).json()).resolves.toEqual({ layout: pageLayoutOfSource(initial) });
    const design = await jsonRequest('/__DESIGN?slideId=example', { patch: {} }, 'PUT');
    const edit = await jsonRequest('/__edit', { baseRevision: revisionOf(draft) });
    const retry = await jsonRequest('/__slides/example/publish', { revision: revisionOf(draft) });
    expect([design.status, edit.status, retry.status]).toEqual([403, 403, 403]);
    const retired = await fetch(new URL('/__slides/retirements', origin));
    expect(retired.status).toBe(403);
    const viewer = await fetch(new URL('/s/example', origin), {
      headers: { accept: 'text/html', 'sec-fetch-site': 'none' },
    });
    expect(viewer.ok).toBe(true);
    await viewer.text();
    expect(await readFile(compiled, 'utf8')).toBe(initial);
    expect(await readFile(authoring, 'utf8')).toBe(draft);
  });

  it('keeps saved speaker notes when the next client opens the deck', async () => {
    const saved = await jsonRequest(
      '/__notes',
      { index: 0, text: 'Preserve this note.', editorClientId },
      'PUT',
    );
    expect(saved.status).toBe(200);
    const source = await readFile(authoring, 'utf8');
    await expect(saved.json()).resolves.toMatchObject({
      ok: true,
      changed: true,
      editorActions: { editorClientId, revision: revisionOf(source), actions: [] },
    });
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
    const originalRevision = revisionOf(initial);
    const edit = await jsonRequest('/__edit/batch', {
      baseRevision: originalRevision,
      editorClientId,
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
      baseRevision: revisionOf(latest),
    });
    expect(safe.status).toBe(200);
    await expect(safe.json()).resolves.toEqual({
      ok: true,
      changed: true,
      published: true,
      publicationOrder: expect.any(Number),
    });
    const result = await readFile(authoring, 'utf8');
    expect(result).toContain("color: 'blue' }}>Intended target");
    expect(result).toContain('<p>Neighbor C</p>');
  });

  it('keeps page and comment changes in authoring source across direct opens', async () => {
    const page = await jsonRequest(
      '/__slides/example/pages/0/duplicate',
      {},
      'POST',
      pageRevisionOf(initial),
    );
    expect(page.status).toBe(200);
    await page.json();
    const withPage = await readFile(authoring, 'utf8');
    expect(withPage).not.toBe(initial);
    const comment = await jsonRequest('/__comments/add', {
      line: 3,
      column: 4,
      text: 'A saved comment',
      baseRevision: revisionOf(withPage),
    });
    expect(comment.status).toBe(200);
    const { id } = await comment.json();
    await expect(
      (await jsonRequest(`/__comments/${id}`, { text: 'Updated comment' }, 'PUT')).json(),
    ).resolves.toEqual({ ok: true, published: true, publicationOrder: expect.any(Number) });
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
      baseRevision: revisionOf(initial),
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
          targetRevision: revisionOf(published),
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
    const rename = fs.rename;
    const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (from === path.dirname(compiled)) throw new Error('compiled directory unavailable');
      return rename(from, to);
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

  it('keeps slide-local asset bytes recoverable until retirement can finish', async () => {
    const assetDir = path.join(path.dirname(compiled), 'assets');
    await mkdir(assetDir, { recursive: true });
    await writeFile(path.join(assetDir, 'keep.png'), 'local asset');
    const retired = path.join(root, 'compiled', '.open-slide-retired', slideId);
    const remove = fs.rm;
    const spy = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
      if (file === path.dirname(authoring)) throw new Error('authoring directory unavailable');
      return remove(file, options);
    });
    try {
      const interrupted = await jsonRequest('/__slides/example', {}, 'DELETE');
      expect(interrupted.ok).toBe(false);
      await expect(interrupted.json()).resolves.toMatchObject({
        retirementPending: true,
        retirementRevision: retiredRevision(),
      });
      expect(await readFile(authoring, 'utf8')).toBe(initial);
      await expect(readFile(compiled, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readFile(path.join(retired, 'assets', 'keep.png'), 'utf8')).toBe('local asset');
      const retiredEntry = await fetch(new URL(`/@fs${path.join(retired, 'index.tsx')}`, origin));
      expect(retiredEntry.status).toBe(403);
      const upload = await fetch(new URL('/__assets/example/new.png', origin), {
        method: 'POST',
        body: 'upload while retired',
      });
      expect(upload.status).toBe(404);
      const update = await jsonRequest('/__design?slideId=example', { patch: {} }, 'PUT');
      const reset = await jsonRequest('/__design/reset?slideId=example', {});
      const note = await jsonRequest('/__notes', { index: 0, text: 'Late note' }, 'PUT');
      expect([update.status, reset.status, note.status]).toEqual([404, 404, 404]);
      expect(await readFile(authoring, 'utf8')).toBe(initial);
      await mkdir(path.dirname(compiled));
      await writeFile(path.join(path.dirname(compiled), 'uncommitted.txt'), 'from an older server');
    } finally {
      spy.mockRestore();
    }
    expect(
      (await jsonRequest(`/__slides/example?retirement=${retiredRevision()}`, {}, 'DELETE')).ok,
    ).toBe(true);
    await expect(readFile(path.join(retired, 'assets', 'keep.png'), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('allocates past authoring-only IDs left by interrupted deletion', async () => {
    const interruptedIds = ['untitled', 'example-copy'];
    for (const id of interruptedIds) {
      await writeFixture('compiled', id);
      await writeFixture('authoring', id);
    }
    const remove = fs.rm;
    const spy = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
      if (interruptedIds.some((id) => file === path.join(root, 'authoring', id))) {
        throw new Error('authoring directory unavailable');
      }
      return remove(file, options);
    });
    try {
      for (const id of interruptedIds) {
        const result = await jsonRequest(`/__slides/${id}`, {}, 'DELETE');
        expect(result.ok).toBe(false);
        await result.json();
        await expect(
          readFile(path.join(root, 'compiled', id, 'index.tsx'), 'utf8'),
        ).rejects.toMatchObject({
          code: 'ENOENT',
        });
      }
    } finally {
      spy.mockRestore();
    }

    const created = await jsonRequest('/__slides', {});
    await expect(created.json()).resolves.toMatchObject({ ok: true, slideId: 'untitled-2' });
    const duplicated = await jsonRequest('/__slides/example/duplicate', {});
    await expect(duplicated.json()).resolves.toMatchObject({ ok: true, slideId: 'example-copy-2' });
    const namedCopy = await jsonRequest('/__slides/example/duplicate', { newId: 'EXAMPLE-COPY' });
    expect(namedCopy.status).toBe(409);

    for (const id of interruptedIds) {
      expect(await readFile(path.join(root, 'authoring', id, 'index.tsx'), 'utf8')).toBe(initial);
      expect((await jsonRequest(`/__slides/${id}`, {}, 'DELETE')).ok).toBe(true);
    }
  });

  it.each([
    ['/__slides', 'untitled'],
    ['/__slides/example/duplicate', 'example-copy'],
  ])('keeps %s out of Vite until authoring is installed', async (route, id) => {
    const destination = path.join(root, 'compiled', id, 'index.tsx');
    const saved = path.join(root, 'authoring', id, 'index.tsx');
    const link = fs.link;
    const atPublication = vi.fn();
    const spy = vi.spyOn(fs, 'link').mockImplementation(async (temp, target) => {
      if (target === saved) {
        try {
          atPublication(await readFile(destination, 'utf8'));
        } catch (error) {
          atPublication((error as NodeJS.ErrnoException).code);
        }
        throw new Error('could not install authoritative source');
      }
      return link(temp, target);
    });
    try {
      const failed = await jsonRequest(route, {});
      expect(failed.status).toBe(500);
      expect(atPublication).toHaveBeenCalledExactlyOnceWith('ENOENT');
      await expect(readFile(destination, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(readFile(saved, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      spy.mockRestore();
    }

    const retried = await jsonRequest(route, {});
    await expect(retried.json()).resolves.toMatchObject({ ok: true, slideId: id });
    expect(await readFile(destination, 'utf8')).toBe(await readFile(saved, 'utf8'));
  });

  it('cleans up its authoring entry if publishing the compiled directory fails', async () => {
    const stage = path.join(root, 'compiled', 'untitled');
    const saved = path.join(root, 'authoring', 'untitled', 'index.tsx');
    const rename = fs.rename;
    const atPublication = vi.fn();
    const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === stage) {
        atPublication(await readFile(saved, 'utf8'));
        throw new Error('could not publish compiled directory');
      }
      return rename(from, to);
    });
    try {
      const failed = await jsonRequest('/__slides', {});
      expect(failed.status).toBe(500);
      expect(atPublication).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('export default'),
      );
      await expect(readFile(saved, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(readFile(path.join(stage, 'index.tsx'), 'utf8')).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      spy.mockRestore();
    }
    await expect((await jsonRequest('/__slides', {})).json()).resolves.toMatchObject({
      ok: true,
      slideId: 'untitled',
    });
  });

  it.each(['interrupted', 'committed', 'modified', 'same process'] as const)(
    'recovers a %s slide installation after the owner exits',
    async (state) => {
      const id = 'interrupted-copy';
      const staging = path.join(root, 'compiled', '.open-slide-stage-interrupted');
      const staged = path.join(staging, id);
      const seed = path.join(root, 'authoring', '.open-slide-stage-interrupted.tmp');
      const savedDir = path.join(root, 'authoring', id);
      const liveDir = path.join(root, 'compiled', id);
      const pid =
        state === 'same process' ? process.pid : spawnSync(process.execPath, ['-e', '']).pid;
      expect(pid).toBeGreaterThan(0);
      await mkdir(staged, { recursive: true });
      await mkdir(savedDir);
      await writeFile(
        path.join(staging, '.install.json'),
        JSON.stringify({
          pid,
          slideId: id,
          seedRevision: editorSourceRevision(initial),
        }),
      );
      await writeFile(path.join(staged, 'index.tsx'), initial);
      await writeFile(seed, initial);
      const saved = path.join(savedDir, 'index.tsx');
      await fs.link(seed, saved);
      if (state === 'committed') await fs.rename(staged, liveDir);
      if (state === 'modified') await writeFile(saved, 'Independently modified saved content');

      await stopVite();
      await startVite('authoring');
      if (state === 'modified') {
        expect(await readFile(saved, 'utf8')).toBe('Independently modified saved content');
        return;
      }
      await expect(fs.stat(staging)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(seed)).rejects.toMatchObject({ code: 'ENOENT' });
      if (state === 'committed') {
        expect(await readFile(saved, 'utf8')).toBe(initial);
        expect(await readFile(path.join(liveDir, 'index.tsx'), 'utf8')).toBe(initial);
        return;
      }

      await expect(fs.stat(savedDir)).rejects.toMatchObject({ code: 'ENOENT' });
      const duplicate = await jsonRequest('/__slides/example/duplicate', { newId: id });
      expect(duplicate.ok).toBe(true);
      expect(await readFile(saved, 'utf8')).toBe(
        await readFile(path.join(liveDir, 'index.tsx'), 'utf8'),
      );
    },
  );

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
    'keeps unpublished asset usage private while protecting the file for %s',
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
        assets: [{ name: 'saved.png', unused: true }],
      });
      authorizeEditor.mockResolvedValueOnce(false);
      const usages = await fetch(new URL(`${assetRoute}/saved.png/usages`, origin));
      await expect(usages.json()).resolves.toEqual({ usages: [], totalCount: 0 });
      const editorUsages = await fetch(new URL(`${assetRoute}/saved.png/usages`, origin));
      await expect(editorUsages.json()).resolves.toEqual({
        usages: [{ slideId, count: 0, manual: true }],
        totalCount: 0,
      });
      const deletion = await fetch(new URL(`${assetRoute}/saved.png`, origin), {
        method: 'DELETE',
      });
      expect(deletion.status).toBe(409);
      await expect(deletion.json()).resolves.toEqual({
        error: 'The asset is still imported by a slide.',
      });
      expect(await readFile(path.join(directory, 'saved.png'), 'utf8')).toBe('image');
      expect(await readFile(compiled, 'utf8')).toBe(initial);
    },
  );

  it('keeps an imported asset until a failed revert reaches Vite', async () => {
    const assetDir = path.join(root, 'assets');
    const assetFile = path.join(assetDir, 'saved.png');
    const assetPath = '@assets/saved.png';
    const withAsset = `import saved from '${assetPath}';\nexport default [() => <img src={saved} />];`;
    await mkdir(assetDir, { recursive: true });
    await writeFile(assetFile, 'image');
    await writeFile(authoring, withAsset);
    await writeFile(compiled, withAsset);
    const deleteAsset = () =>
      fetch(new URL('/__assets/@global/saved.png', origin), { method: 'DELETE' });

    const rename = fs.rename;
    const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === compiled) throw new Error('compiled entry unavailable');
      return rename(from, to);
    });
    try {
      const reverted = await jsonRequest('/__edit/revert-asset', { assetPath });
      expect(reverted.status).toBe(503);
      await expect(reverted.json()).resolves.toMatchObject({ changed: true, published: false });
      expect(await readFile(authoring, 'utf8')).toContain('<ImagePlaceholder');
      expect(await readFile(compiled, 'utf8')).toBe(withAsset);
      const blocked = await deleteAsset();
      expect(blocked.status).toBe(409);
      expect(await readFile(assetFile, 'utf8')).toBe('image');
    } finally {
      spy.mockRestore();
    }

    const servedUsage = await fetch(new URL('/__assets/@global/saved.png/usages', origin));
    await expect(servedUsage.json()).resolves.toEqual({
      usages: [{ slideId, count: 1 }],
      totalCount: 1,
    });
    expect((await deleteAsset()).status).toBe(409);
    const published = await jsonRequest('/__edit/revert-asset', { assetPath });
    await expect(published.json()).resolves.toEqual({ ok: true, changed: false });
    expect((await deleteAsset()).status).toBe(200);
    expect(await readFile(compiled, 'utf8')).toBe(await readFile(authoring, 'utf8'));
    await expect(readFile(assetFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('preserves imported assets stored in a linked public directory', async () => {
    const directory = path.join(root, 'shared-assets');
    await mkdir(directory);
    await symlink(directory, path.join(root, 'assets'), 'dir');
    const file = path.join(directory, 'photo.png');
    await writeFile(file, 'image');
    await writeFile(
      authoring,
      "import photo from '@assets/photo.png';\nexport default [() => <img src={photo} />];",
    );
    const asset = new URL('/__assets/@global/photo.png', origin);
    const blocked = await fetch(asset, { method: 'DELETE' });
    expect(blocked.status).toBe(409);
    expect(await readFile(file, 'utf8')).toBe('image');
    await writeFile(authoring, initial);
    const removed = await fetch(asset, { method: 'DELETE' });
    expect(removed.status).toBe(200);
    await expect(readFile(file, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('checks the confirmed usage set before changing any slide during asset removal', async () => {
    const directory = path.join(root, 'assets');
    await mkdir(directory);
    const file = path.join(directory, 'photo.png');
    await writeFile(file, 'image');
    const imported =
      "import photo from '@assets/photo.png';\nexport default [() => <img src={photo} />];";
    await writeFile(compiled, imported);
    await writeFile(authoring, imported);
    const route = '/__assets/@global/photo.png/removal';
    const confirmation = await fetch(new URL(route, origin));
    expect(confirmation.status).toBe(200);
    const plan = await confirmation.json();
    expect(plan.usages).toEqual([{ slideId, count: 1 }]);
    expect((await jsonRequest('/__slides/example/duplicate', { newId: 'new-use' })).ok).toBe(true);
    const refused = await jsonRequest(route, { revision: plan.revision });
    expect(refused.status).toBe(409);
    const { plan: current } = await refused.json();
    expect(current.usages).toEqual(
      expect.arrayContaining([
        { slideId, count: 1 },
        { slideId: 'new-use', count: 1 },
      ]),
    );
    expect(await readFile(compiled, 'utf8')).toBe(imported);
    expect(await readFile(authoring, 'utf8')).toBe(imported);
    for (const rootName of ['compiled', 'authoring']) {
      expect(await readFile(path.join(root, rootName, 'new-use', 'index.tsx'), 'utf8')).toContain(
        "import photo from '@assets/photo.png'",
      );
    }
    expect(await readFile(file, 'utf8')).toBe('image');
    const removed = await jsonRequest(route, { revision: current.revision });
    expect(removed.status).toBe(200);
    expect(await readFile(compiled, 'utf8')).toContain('ImagePlaceholder');
    expect(await readFile(path.join(root, 'compiled', 'new-use', 'index.tsx'), 'utf8')).toContain(
      'ImagePlaceholder',
    );
    await expect(readFile(file, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reports a saved asset revert whose publication must be retried before deletion', async () => {
    const directory = path.join(root, 'assets');
    await mkdir(directory);
    const file = path.join(directory, 'photo.png');
    await writeFile(file, 'image');
    const imported =
      "import photo from '@assets/photo.png';\nexport default [() => <img src={photo} />];";
    await writeFile(compiled, imported);
    await writeFile(authoring, imported);
    await fs.chmod(compiled, 0o640);
    await fs.chmod(authoring, 0o600);
    const route = '/__assets/@global/photo.png/removal';
    const getPlan = async () => (await fetch(new URL(route, origin))).json();
    const plan = await getPlan();
    const rename = fs.rename;
    const failPublication = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === compiled) throw new Error('published directory unavailable');
      return rename(from, to);
    });
    try {
      const failed = await jsonRequest(route, { revision: plan.revision });
      expect(failed.status).toBe(503);
      await expect(failed.json()).resolves.toMatchObject({
        changedSlides: [slideId],
        pendingPublication: slideId,
      });
      expect(await readFile(authoring, 'utf8')).toContain('ImagePlaceholder');
      expect((await fs.stat(authoring)).mode & 0o777).toBe(0o600);
      expect(await readFile(compiled, 'utf8')).toBe(imported);
      expect(await readFile(file, 'utf8')).toBe('image');
    } finally {
      failPublication.mockRestore();
    }
    const retry = await getPlan();
    expect(retry.revision).not.toBe(plan.revision);
    const removed = await jsonRequest(route, { revision: retry.revision });
    expect(removed.status).toBe(200);
    await expect(removed.json()).resolves.toMatchObject({ changedSlides: [slideId] });
    expect(await readFile(compiled, 'utf8')).toContain('ImagePlaceholder');
    expect((await fs.stat(compiled)).mode & 0o777).toBe(0o640);
    await expect(readFile(file, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps a source write that lands after removal planning and rejects oversized confirmations', async () => {
    const directory = path.join(root, 'assets');
    await mkdir(directory);
    const file = path.join(directory, 'photo.png');
    await writeFile(file, 'image');
    const imported =
      "import photo from '@assets/photo.png';\nexport default [() => <img src={photo} />];";
    await writeFile(compiled, imported);
    await writeFile(authoring, imported);
    const route = '/__assets/@global/photo.png/removal';
    const confirmation = await fetch(new URL(route, origin));
    const plan = await confirmation.json();
    const oversized = await jsonRequest(route, {
      revision: plan.revision,
      extra: ' '.repeat(1024),
    });
    expect(oversized.status).toBe(413);
    const latest = imported.replace(
      '<img src={photo} />',
      '<img src={photo} alt="Saved while confirming" />',
    );
    const read = fs.readFile;
    let injected = false;
    const concurrentSave = vi
      .spyOn(fs, 'readFile')
      .mockImplementation(async (filename, options) => {
        const content = await read(filename, options);
        if (!injected && filename === authoring) {
          injected = true;
          await writeFile(authoring, latest);
        }
        return content;
      });
    try {
      const conflict = await jsonRequest(route, { revision: plan.revision });
      expect(conflict.status).toBe(409);
      const body = await conflict.json();
      expect(body.plan.revision).not.toBe(plan.revision);
      expect(body.changedSlides).toEqual([]);
      expect(await readFile(authoring, 'utf8')).toBe(latest);
      expect(await readFile(compiled, 'utf8')).toBe(imported);
      expect(await readFile(file, 'utf8')).toBe('image');
    } finally {
      concurrentSave.mockRestore();
    }
  });

  it.each(['usage scan', 'source revert'])(
    'keeps a replacement asset installed during the %s',
    async (phase) => {
      const directory = path.join(root, 'assets');
      await mkdir(directory);
      const file = path.join(directory, 'photo.png');
      const replacement = path.join(directory, 'replacement.png');
      await writeFile(file, 'original');
      await writeFile(replacement, 'replacement');
      const imported =
        "import photo from '@assets/photo.png';\nexport default [() => <img src={photo} />];";
      await writeFile(compiled, imported);
      await writeFile(authoring, imported);
      const route = '/__assets/@global/photo.png/removal';
      const confirmation = await fetch(new URL(route, origin));
      const plan = await confirmation.json();
      const read = fs.readFile;
      const rename = fs.rename;
      let replaced = false;
      const reads = vi.spyOn(fs, 'readFile').mockImplementation(async (filename, options) => {
        const content = await read(filename, options);
        if (phase === 'usage scan' && filename === authoring && !replaced) {
          replaced = true;
          await rename(replacement, file);
        }
        return content;
      });
      const writes = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        await rename(from, to);
        if (phase === 'source revert' && to === authoring && !replaced) {
          replaced = true;
          await rename(replacement, file);
        }
      });
      try {
        const conflict = await jsonRequest(route, { revision: plan.revision });
        expect(conflict.status).toBe(409);
        await expect(conflict.json()).resolves.toMatchObject({
          changedSlides: phase === 'usage scan' ? [] : [slideId],
        });
        expect(await readFile(file, 'utf8')).toBe('replacement');
        if (phase === 'usage scan') {
          expect(await readFile(authoring, 'utf8')).toBe(imported);
          expect(await readFile(compiled, 'utf8')).toBe(imported);
        }
      } finally {
        reads.mockRestore();
        writes.mockRestore();
      }
    },
  );

  it('reports draft asset-revert constraints only to an authorized editor', async () => {
    const dir = path.join(root, 'assets');
    await mkdir(dir);
    await writeFile(path.join(dir, 'icon.svg'), '<svg/>');
    await writeFile(
      compiled,
      "import Icon from '@assets/icon.svg';\nexport default [() => <img src={Icon} />];",
    );
    await writeFile(
      authoring,
      "import Icon from '@assets/icon.svg';\nexport default [() => <Icon />];",
    );
    const usages = () => fetch(new URL('/__assets/@global/icon.svg/usages', origin));
    const privateFile = await writeFixture('authoring', 'draft-only');
    await writeFile(
      privateFile,
      "import Icon from '@assets/icon.svg';\nexport default [() => <img src={Icon} />];",
    );
    authorizeEditor.mockResolvedValueOnce(false);
    await expect((await usages()).json()).resolves.toEqual({
      usages: [{ slideId, count: 1 }],
      totalCount: 1,
    });
    await expect((await usages()).json()).resolves.toEqual({
      usages: [
        { slideId, count: 1, manual: true },
        { slideId: 'draft-only', count: 0, manual: true },
      ],
      totalCount: 1,
    });
  });

  it.each(['photo.png?url', 'photo.png#preview'])(
    'counts and safely reverts the asset import %s',
    async (specifier) => {
      const filename = specifier.split(/[?#]/, 1)[0];
      const assetPath = `@assets/${filename}`;
      const source = `import photo from '@assets/${specifier}';\nexport default [() => <img src={photo} />];`;
      const assetDir = path.join(root, 'assets');
      await mkdir(assetDir);
      await writeFile(path.join(assetDir, filename), 'image');
      if (specifier.includes('#'))
        await writeFile(path.join(assetDir, specifier), 'different file');
      await writeFile(authoring, source);
      await writeFile(compiled, source);
      const asset = new URL(`/__assets/@global/${encodeURIComponent(filename)}`, origin);
      expect((await fetch(asset, { method: 'DELETE' })).status).toBe(409);
      const usage = await fetch(new URL(`${asset}/usages`));
      await expect(usage.json()).resolves.toEqual({
        usages: [{ slideId, count: 1 }],
        totalCount: 1,
      });
      const reverted = await jsonRequest('/__edit/revert-asset', { assetPath });
      expect(reverted.ok).toBe(true);
      expect(await readFile(compiled, 'utf8')).toContain('<ImagePlaceholder');
      expect((await fetch(asset, { method: 'DELETE' })).ok).toBe(true);
      if (specifier.includes('#')) {
        expect(await readFile(path.join(assetDir, specifier), 'utf8')).toBe('different file');
      }
    },
  );

  it.each([
    ['Icon', '<Icon />'],
    ['Icon', '<Icon.Small />'],
    ['icons', '<icons.Small />'],
    ['_Icon', '<_Icon />'],
  ])('requires manual removal for %s in %s', async (binding, jsx) => {
    const dir = path.join(root, 'assets');
    await mkdir(dir);
    await writeFile(path.join(dir, 'icon.svg'), '<svg/>');
    const source = `import ${binding} from '@assets/icon.svg';\nexport default [() => ${jsx}];`;
    await writeFile(authoring, source);
    await writeFile(compiled, source);
    const asset = new URL('/__assets/@global/icon.svg', origin);
    const usage = await fetch(new URL(`${asset}/usages`));
    await expect(usage.json()).resolves.toEqual({
      usages: [{ slideId, count: 0, manual: true }],
      totalCount: 0,
    });
    const revert = await jsonRequest('/__edit/revert-asset', { assetPath: '@assets/icon.svg' });
    expect(revert.status).toBe(422);
    expect(await readFile(authoring, 'utf8')).toBe(source);
  });

  it('does not publish pending source when deleting a global asset used by served slides', async () => {
    const other = await writeFixture('compiled', 'other');
    const importing =
      "import photo from '@assets/shared.png';\nexport default [() => <img src={photo} />];";
    const assetDir = path.join(root, 'assets');
    await mkdir(assetDir);
    await writeFile(path.join(assetDir, 'shared.png'), 'image');
    await writeFile(compiled, importing);
    await writeFile(other, importing);
    const entries = await fs.readdir(path.dirname(path.dirname(compiled)), { withFileTypes: true });
    const first = entries.find((entry) => entry.name === 'example' || entry.name === 'other')?.name;
    const pending = initial.replace('Hello', 'Unrelated pending edit');
    if (first === 'example') {
      await writeFile(authoring, pending);
    } else {
      await rm(path.dirname(authoring), { recursive: true });
      const firstSource = await writeFixture('authoring', 'other');
      await writeFile(firstSource, pending);
    }
    const asset = new URL('/__assets/@global/shared.png', origin);
    expect((await fetch(asset, { method: 'DELETE' })).status).toBe(409);
    expect(await readFile(compiled, 'utf8')).toBe(importing);
    expect(await readFile(other, 'utf8')).toBe(importing);
    expect(await readFile(path.join(assetDir, 'shared.png'), 'utf8')).toBe('image');
  });

  it('reverts only the visible asset use while preserving unrelated pending content', async () => {
    const other = await writeFixture('compiled', 'other');
    const importing = [
      "import photo from '@assets/shared.png';",
      "export const notes = ['Published note'];",
      'export default [() => <div><h1>Published title</h1><img src={photo} /></div>];',
    ].join('\n');
    const pending = importing
      .replace('Published note', 'Pending note')
      .replace('Published title', 'Pending title');
    const assetPath = '@assets/shared.png';
    const assetDir = path.join(root, 'assets');
    await mkdir(assetDir);
    await writeFile(path.join(assetDir, 'shared.png'), 'image');
    await writeFile(compiled, importing);
    await writeFile(other, importing);
    await writeFile(authoring, pending);

    expect((await jsonRequest('/__edit/revert-asset', { assetPath })).ok).toBe(true);
    const published = await readFile(compiled, 'utf8');
    expect(published).toContain('<ImagePlaceholder');
    expect(published).toContain('Published note');
    expect(published).toContain('Published title');
    expect(published).not.toContain('Pending');
    const saved = await readFile(authoring, 'utf8');
    expect(saved).toContain('<ImagePlaceholder');
    expect(saved).toContain('Pending note');
    expect(saved).toContain('Pending title');
    const asset = new URL('/__assets/@global/shared.png', origin);
    expect((await fetch(asset, { method: 'DELETE' })).status).toBe(409);
    expect(await readFile(other, 'utf8')).toBe(importing);
    expect(await readFile(path.join(assetDir, 'shared.png'), 'utf8')).toBe('image');
  });

  it.each(['saved', 'served'] as const)(
    'rejects an asset rename while the %s copy imports it',
    async (copy) => {
      const dir = path.join(root, 'assets');
      await mkdir(dir);
      const oldFile = path.join(dir, 'original.png');
      await writeFile(oldFile, 'image');
      await writeFile(
        copy === 'saved' ? authoring : compiled,
        `import photo from '@assets/original.png';\n${initial}`,
      );
      const renamed = await jsonRequest(
        '/__assets/@global/original.png',
        { name: 'renamed.png' },
        'PATCH',
      );
      expect(renamed.status).toBe(409);
      expect(await readFile(oldFile, 'utf8')).toBe('image');
      await expect(fs.stat(path.join(dir, 'renamed.png'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    },
  );

  it('reports a served-only manual asset use without modifying the saved copy', async () => {
    const assetDir = path.join(root, 'assets');
    await mkdir(assetDir);
    await writeFile(path.join(assetDir, 'icon.svg'), '<svg/>');
    const source = "import Icon from '@assets/icon.svg';\nexport default [() => <Icon />];";
    await writeFile(compiled, source);
    const asset = new URL('/__assets/@global/icon.svg/usages', origin);
    const listed = await fetch(asset);
    await expect(listed.json()).resolves.toEqual({
      usages: [{ slideId, count: 0, manual: true }],
      totalCount: 0,
    });
    const revert = await jsonRequest('/__edit/revert-asset', { assetPath: '@assets/icon.svg' });
    expect(revert.status).toBe(422);
    expect(await readFile(authoring, 'utf8')).toBe(initial);
    expect(await readFile(compiled, 'utf8')).toBe(source);
  });

  it('protects an asset imported through an equivalent module path', async () => {
    const dir = path.join(path.dirname(compiled), 'assets');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'photo.png'), 'image');
    const source =
      "import photo from './assets/./photo.png';\nexport default [() => <img src={photo} />];";
    await writeFile(authoring, source);
    await writeFile(compiled, source);
    const asset = new URL('/__assets/example/photo.png', origin);
    expect((await fetch(asset, { method: 'DELETE' })).status).toBe(409);
    const listed = await fetch(new URL(`${asset}/usages`));
    await expect(listed.json()).resolves.toEqual({
      usages: [{ slideId, count: 1 }],
      totalCount: 1,
    });
  });

  it('checks nested asset module paths without broadening the upload filename rules', async () => {
    const folder = path.join(path.dirname(compiled), 'assets', 'icons');
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, 'logo.png'), 'image');
    const response = await jsonRequest('/__edit', {
      line: 3,
      column: 4,
      baseRevision: revisionOf(initial),
      ops: [{ kind: 'set-attr-asset', attr: 'src', assetPath: './assets/icons/logo.png' }],
    });
    expect(response.ok).toBe(true);
    expect(await readFile(authoring, 'utf8')).toContain('./assets/icons/logo.png');
  });

  it('marks asset imports requiring manual cleanup and refuses their deletion', async () => {
    const source = "import '@assets/manual.png';\nexport default [() => <p>Hello</p>];";
    await writeFile(authoring, source);
    await writeFile(compiled, source);
    const asset = new URL('/__assets/@global/manual.png', origin);
    const usage = await fetch(new URL(`${asset}/usages`));
    await expect(usage.json()).resolves.toEqual({
      usages: [{ slideId, count: 0, manual: true }],
      totalCount: 0,
    });
    expect((await fetch(asset, { method: 'DELETE' })).status).toBe(409);
  });

  it('does not publish an unrelated save on a no-op revert and reports a missing served entry', async () => {
    const newer = initial.replace('Hello', 'Saved but unpublished');
    await writeFile(authoring, newer);
    const request = { assetPath: '@assets/absent.png' };
    const unchanged = await jsonRequest('/__edit/revert-asset', request);
    await expect(unchanged.json()).resolves.toEqual({ ok: true, changed: false });
    expect(await readFile(compiled, 'utf8')).toBe(initial);
    await rm(compiled);
    const missing = await jsonRequest('/__edit/revert-asset', request);
    expect(missing.status).toBe(409);
    expect(await readFile(authoring, 'utf8')).toBe(newer);
  });

  it('reads the last published editor page and signals staleness when publication fails', async () => {
    await writeFile(authoring, initial.replace('Hello', 'Saved but unpublished'));
    const rename = fs.rename;
    const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === compiled) throw new Error('compiled entry unavailable');
      return rename(from, to);
    });
    const openEditor = () =>
      fetch(new URL('/s/example', origin), {
        headers: { accept: 'text/html', 'sec-fetch-site': 'none' },
      });
    try {
      const stale = await openEditor();
      expect(stale.ok).toBe(true);
      expect(stale.headers.get('server-timing')).toContain('open-slide-stale');
      await stale.text();
      expect(await readFile(compiled, 'utf8')).toBe(initial);
    } finally {
      spy.mockRestore();
    }
    const fresh = await openEditor();
    expect(fresh.ok).toBe(true);
    expect(fresh.headers.get('server-timing') ?? '').not.toContain('open-slide-stale');
    await fresh.text();
    expect(await readFile(compiled, 'utf8')).toContain('Saved but unpublished');
  });

  it('waits for a note write before checking saved asset imports', async () => {
    const dir = path.join(root, 'assets');
    const assetName = 'notes-race.png';
    const assetPath = path.join(dir, assetName);
    const importing = `import photo from '@assets/${assetName}';\n${initial}`;
    await mkdir(dir);
    await writeFile(assetPath, 'image');
    await writeFile(authoring, importing);
    let markTransient!: () => void;
    let releaseWrite!: () => void;
    let markChecking!: () => void;
    const transient = new Promise<void>((resolve) => {
      markTransient = resolve;
    });
    const released = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const checking = new Promise<void>((resolve) => {
      markChecking = resolve;
    });
    const originalWrite = fs.writeFile;
    const noteWrite = vi.spyOn(fs, 'writeFile').mockImplementation(async (file, data, options) => {
      if (file === authoring) {
        await originalWrite(file, '', options);
        markTransient();
        await released;
      }
      await originalWrite(file, data, options);
    });
    const lock = fileLocks.withFileLock;
    let deleting = false;
    const locks = vi.spyOn(fileLocks, 'withFileLock').mockImplementation((file, task) => {
      if (deleting && file === path.join(root, 'compiled')) markChecking();
      return lock(file, task);
    });
    try {
      const note = jsonRequest('/__notes', { index: 0, text: 'Pending note' }, 'PUT');
      await transient;
      deleting = true;
      const deletion = fetch(new URL(`/__assets/@global/${assetName}`, origin), {
        method: 'DELETE',
      });
      const outcome = await Promise.race([
        deletion.then(() => 'completed'),
        checking.then(() => 'checked with the lock'),
      ]);
      expect(outcome).toBe('checked with the lock');
      releaseWrite();
      expect((await note).ok).toBe(true);
      expect((await deletion).status).toBe(409);
      expect(await readFile(assetPath, 'utf8')).toBe('image');
      expect(await readFile(authoring, 'utf8')).toContain(assetName);
    } finally {
      releaseWrite();
      noteWrite.mockRestore();
      locks.mockRestore();
    }
  });

  it('serializes asset unlink with editor saves and rejects a newly missing import', async () => {
    const assetPath = '@assets/race.png';
    const assetDir = path.join(root, 'assets');
    const file = path.join(assetDir, 'race.png');
    await mkdir(assetDir);
    await writeFile(file, 'image');
    const asset = new URL('/__assets/@global/race.png', origin);
    let reachedUnlink!: () => void;
    let releaseUnlink!: () => void;
    const started = new Promise<void>((resolve) => {
      reachedUnlink = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseUnlink = resolve;
    });
    const unlink = fs.unlink;
    const spy = vi.spyOn(fs, 'unlink').mockImplementation(async (target) => {
      if (target === file) {
        reachedUnlink();
        await release;
      }
      return unlink(target);
    });
    const deleteAsset = () => fetch(asset, { method: 'DELETE' });
    const edit = () =>
      jsonRequest('/__edit', {
        line: 3,
        column: 4,
        baseRevision: revisionOf(initial),
        ops: [{ kind: 'set-attr-asset', attr: 'src', assetPath }],
      });
    const editQueued = vi.fn();
    const withFileLock = fileLocks.withFileLock;
    let observingEdit = false;
    const fileLockSpy = vi.spyOn(fileLocks, 'withFileLock').mockImplementation((target, task) => {
      if (observingEdit && target === path.join(root, 'compiled')) editQueued();
      return withFileLock(target, task);
    });
    try {
      const removal = deleteAsset();
      await started;
      observingEdit = true;
      const adding = edit();
      await vi.waitFor(() => expect(editQueued).toHaveBeenCalledOnce());
      releaseUnlink();
      expect((await removal).ok).toBe(true);
      const refused = await adding;
      expect(refused.status).toBe(409);
      await expect(refused.json()).resolves.toMatchObject({
        error: expect.stringContaining(assetPath),
      });
      expect(await readFile(authoring, 'utf8')).toBe(initial);
    } finally {
      releaseUnlink();
      fileLockSpy.mockRestore();
      spy.mockRestore();
    }
    await writeFile(file, 'image');
    expect((await edit()).ok).toBe(true);
    expect((await deleteAsset()).status).toBe(409);
    expect(await readFile(file, 'utf8')).toBe('image');
  });

  it('keeps the saved page operation when Vite publication fails', async () => {
    const rename = fs.rename;
    const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === compiled) throw new Error('compiled entry unavailable');
      return rename(from, to);
    });
    try {
      const response = await jsonRequest(
        '/__slides/example/pages/0/duplicate',
        {},
        'POST',
        pageRevisionOf(initial),
      );
      expect(response.ok).toBe(true);
      await expect(response.json()).resolves.toMatchObject({ ok: true, published: false });
      expect(await readFile(compiled, 'utf8')).toBe(initial);
      const savedLayout = await readFile(authoring, 'utf8');
      expect(savedLayout).not.toBe(initial);
      const staleDelete = await jsonRequest(
        '/__slides/example/pages/0',
        {},
        'DELETE',
        pageRevisionOf(initial),
      );
      expect(staleDelete.status).toBe(409);
      expect(await readFile(authoring, 'utf8')).toBe(savedLayout);
    } finally {
      spy.mockRestore();
    }
    const saved = await readFile(authoring, 'utf8');
    const recovering = await jsonRequest(
      '/__slides/example/pages/0',
      {},
      'DELETE',
      pageRevisionOf(initial),
    );
    expect(recovering.status).toBe(409);
    expect(await readFile(authoring, 'utf8')).toBe(saved);
    expect(await readFile(compiled, 'utf8')).toBe(saved);
    expect(
      (await jsonRequest('/__slides/example/pages/0', {}, 'DELETE', pageRevisionOf(saved))).ok,
    ).toBe(true);
  });

  it('rejects stale page commands after identical component slots reorder', async () => {
    const repeated =
      "const Page = () => <p>Hello</p>;\nexport const notes = ['First', 'Second'];\nexport default [Page, Page];\n";
    const original = pageRevisionOf(repeated);
    await writeFile(authoring, repeated);
    await writeFile(compiled, repeated);
    const rename = fs.rename;
    const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === compiled) throw new Error('compiled entry unavailable');
      return rename(from, to);
    });
    try {
      const reordered = await jsonRequest(
        '/__slides/example/reorder',
        { order: [1, 0] },
        'PUT',
        original,
      );
      await expect(reordered.json()).resolves.toMatchObject({ published: false });
      const saved = await readFile(authoring, 'utf8');
      expect(pageRevisionOf(saved)).not.toBe(original);
      expect(saved).toMatch(/'Second'[^']+'First'/);
      expect((await jsonRequest('/__slides/example/pages/0', {}, 'DELETE', original)).status).toBe(
        409,
      );
      expect(await readFile(authoring, 'utf8')).toBe(saved);
    } finally {
      spy.mockRestore();
    }
  });

  it('advances the page revision when duplicate and delete restore identical page references', async () => {
    const repeated = [
      "import ImportedPage from './imported';",
      "export const notes = ['First', 'Second'];",
      'export default [ImportedPage, ImportedPage];',
    ].join('\n');
    await writeFile(compiled, repeated);
    await writeFile(authoring, repeated);
    const original = pageRevisionOf(repeated);
    const duplicate = await jsonRequest(
      '/__slides/example/pages/0/duplicate',
      {},
      'POST',
      original,
    );
    expect(duplicate.ok).toBe(true);
    const next = (await duplicate.json()).pageRevision;
    expect(next).not.toBe(original);
    const remove = await jsonRequest('/__slides/example/pages/2', {}, 'DELETE', next);
    expect(remove.ok).toBe(true);
    const final = (await remove.json()).pageRevision;
    expect(final).not.toBe(original);
    expect(final).not.toBe(next);
    const saved = await readFile(authoring, 'utf8');
    expect(saved).toMatch(/export default \[ImportedPage, ImportedPage\]/);
    expect(saved).toMatch(/'First'[^']+'First'/);
    expect((await jsonRequest('/__slides/example/pages/1', {}, 'DELETE', original)).status).toBe(
      409,
    );
    expect(await readFile(authoring, 'utf8')).toBe(saved);
  });

  it('requires a page layout but keeps it valid across single-root notes saves', async () => {
    await stopVite();
    await startVite();
    const layout = pageRevisionOf(initial);
    const route = '/__slides/example/pages/0/add';
    expect((await jsonRequest(route, {})).status).toBe(409);
    expect((await jsonRequest('/__notes', { index: 0, text: 'New note' }, 'PUT')).ok).toBe(true);
    expect(pageRevisionOf(await readFile(compiled, 'utf8'))).toBe(layout);
    expect((await jsonRequest(route, {}, 'POST', layout)).ok).toBe(true);
    expect(await readFile(compiled, 'utf8')).toContain('New note');
  });

  it('serves the saved title and design after retrying publication', async () => {
    const rename = fs.rename;
    const designUrl = new URL('/__design?slideId=example', origin);
    const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === compiled) throw new Error('compiled entry unavailable');
      return rename(from, to);
    });
    try {
      const renamed = await jsonRequest('/__slides/example', { name: 'Saved title' }, 'PATCH');
      await expect(renamed.json()).resolves.toMatchObject({
        name: 'Saved title',
        published: false,
      });
      const design = await jsonRequest('/__design?slideId=example', { patch: {} }, 'PUT');
      await expect(design.json()).resolves.toMatchObject({ created: true, published: false });
      const reader = await fetch(designUrl);
      await expect(reader.json()).resolves.toMatchObject({ exists: false });
      expect(await readFile(compiled, 'utf8')).toBe(initial);
    } finally {
      spy.mockRestore();
    }
    const saved = await readFile(authoring, 'utf8');
    expect(
      (await jsonRequest('/__slides/example/publish', { revision: revisionOf(saved) })).ok,
    ).toBe(true);
    const published = await readFile(compiled, 'utf8');
    expect(published).toContain('Saved title');
    expect(published).toContain('const design: DesignSystem');
    expect(published).toBe(await readFile(authoring, 'utf8'));
    const reader = await fetch(designUrl);
    await expect(reader.json()).resolves.toMatchObject({ exists: true });
  });

  it('uses different editor revisions when a slide ID is reused with identical bytes', async () => {
    const first = revisionOf(initial);
    const editorModule = async () => {
      const response = await fetch(new URL(`/@fs${compiled}?import`, origin));
      expect(response.status).toBe(200);
      return response.text();
    };
    expect(await editorModule()).toContain(first);
    expect((await jsonRequest('/__slides/example', {}, 'DELETE')).ok).toBe(true);
    [compiled, authoring] = await Promise.all([
      writeFixture('compiled'),
      writeFixture('authoring'),
    ]);
    await stopVite();
    await startVite('authoring');
    const second = revisionOf(initial);
    expect(second).not.toBe(first);
    expect(await editorModule()).toContain(second);
    const stale = await jsonRequest('/__edit', {
      line: 3,
      column: 4,
      baseRevision: first,
      ops: [{ kind: 'set-text', value: 'From the previous deck' }],
    });
    expect(stale.status).toBe(409);
    expect(await readFile(authoring, 'utf8')).toBe(initial);
  });

  it('still returns a revision conflict when the served copy cannot be read', async () => {
    const old = revisionOf(initial);
    const saved = initial.replace('Hello', 'Saved change');
    await writeFile(authoring, saved);
    const read = fs.readFile;
    const spy = vi.spyOn(fs, 'readFile').mockImplementation(async (file, options) => {
      if (file === compiled)
        throw Object.assign(new Error('compiled copy inaccessible'), { code: 'EACCES' });
      return read(file, options);
    });
    try {
      const edit = { line: 3, column: 4, ops: [{ kind: 'set-text', value: 'Stale edit' }] };
      for (const result of await Promise.all([
        jsonRequest('/__edit', { ...edit, baseRevision: old }),
        jsonRequest('/__edit/batch', { edits: [edit], baseRevision: old }),
        jsonRequest('/__comments/add', { line: 3, text: 'Stale comment', baseRevision: old }),
      ])) {
        expect(result.status).toBe(409);
        await expect(result.json()).resolves.toMatchObject({
          error: expect.stringContaining('could not be published'),
        });
      }
      expect(await readFile(authoring, 'utf8')).toBe(saved);
    } finally {
      spy.mockRestore();
    }
    expect(await readFile(compiled, 'utf8')).toBe(initial);
  });

  it('leaves the replacement source unpublished when an old tab submits changes', async () => {
    const originalRevision = revisionOf(initial);
    const originalPageRevision = pageRevisionOf(initial);
    expect((await jsonRequest('/__slides/example', {}, 'DELETE')).ok).toBe(true);
    await writeFixture('compiled');
    await writeFixture('authoring');
    const pending = initial
      .replace('Hello', 'Private replacement text')
      .replace('export default [Page]', 'export default [Page, Page]');
    await writeFile(authoring, pending);
    const edit = { line: 3, column: 4, ops: [{ kind: 'set-text', value: 'Stale edit' }] };
    for (const response of await Promise.all([
      jsonRequest('/__edit', { ...edit, baseRevision: originalRevision }),
      jsonRequest('/__edit/batch', { edits: [edit], baseRevision: originalRevision }),
      jsonRequest('/__comments/add', {
        line: 3,
        text: 'Stale comment',
        baseRevision: originalRevision,
      }),
      jsonRequest('/__slides/example/pages/0/add', {}, 'POST', originalPageRevision),
    ])) {
      expect(response.status).toBe(409);
      await response.json();
    }
    expect(await readFile(compiled, 'utf8')).toBe(initial);
    expect(await readFile(authoring, 'utf8')).toBe(pending);
  });

  it('rejects a publication retry from a deck whose ID has been reused', async () => {
    await Promise.all([writeFixture('compiled', 'other'), writeFixture('authoring', 'other')]);
    const old = initial.replace('Hello', 'Old title');
    await writeFile(authoring, old);
    const oldRevision = revisionOf(old);
    expect((await jsonRequest('/__slides/example', {}, 'DELETE')).ok).toBe(true);
    expect((await jsonRequest('/__slides/other/duplicate', { newId: 'example' })).ok).toBe(true);
    const replacement = await readFile(compiled, 'utf8');
    await writeFile(authoring, replacement.replace('Hello', 'Unpublished replacement'));
    const retry = await jsonRequest('/__slides/example/publish', {
      revision: oldRevision,
    });
    expect(retry.status).toBe(409);
    expect(await readFile(compiled, 'utf8')).toBe(replacement);
  });

  it('returns the saved revision when comment changes cannot be published', async () => {
    const rename = fs.rename;
    const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === compiled) throw new Error('compiled entry unavailable');
      return rename(from, to);
    });
    try {
      const assertPending = async (res: Response) => {
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body).toMatchObject({
          published: false,
          publicationRevision: revisionOf(await readFile(authoring, 'utf8')),
        });
        expect(await readFile(compiled, 'utf8')).toBe(initial);
        return body;
      };
      const add = await assertPending(
        await jsonRequest('/__comments/add', {
          line: 3,
          column: 4,
          text: 'Original comment',
          baseRevision: revisionOf(initial),
        }),
      );
      await assertPending(
        await jsonRequest(`/__comments/${add.id}`, { text: 'Updated comment' }, 'PUT'),
      );
      const comments = await fetch(new URL('/__comments?slideId=example', origin));
      await expect(comments.json()).resolves.toMatchObject({
        comments: [{ note: 'Updated comment' }],
      });
      const viewerUrl = new URL('/__comments?slideId=example', origin);
      authorizeEditor.mockResolvedValueOnce(false);
      const viewer = await fetch(viewerUrl);
      expect(viewer.headers.get('cache-control')).toBe('private, no-store');
      await expect(viewer.json()).resolves.toEqual({ comments: [] });
      await assertPending(await jsonRequest(`/__comments/${add.id}?slideId=example`, {}, 'DELETE'));
    } finally {
      spy.mockRestore();
    }
    const saved = await readFile(authoring, 'utf8');
    expect(
      (await jsonRequest('/__slides/example/publish', { revision: revisionOf(saved) })).ok,
    ).toBe(true);
    expect(await readFile(compiled, 'utf8')).toBe(saved);
  });

  it('publishes qualifying direct opens only beneath the configured base path', async () => {
    await stopVite();
    await startVite('authoring', { base: '/slides-preview/' });
    await writeFile(authoring, initial.replace('Hello', 'Saved under subpath'));
    const options = { headers: { accept: 'text/html', 'sec-fetch-site': 'none' } };
    const wrongBase = await fetch(new URL('/s/example', origin), options);
    await wrongBase.text();
    expect(await readFile(compiled, 'utf8')).toBe(initial);
    const properBase = await fetch(new URL('/slides-preview/s/example/', origin), options);
    await properBase.text();
    expect(properBase.ok).toBe(true);
    expect(await readFile(compiled, 'utf8')).toContain('Saved under subpath');
  });

  it('keeps unpublished authoring source private even with broadcasts disabled', async () => {
    await writeFile(authoring, initial.replace('Hello', 'Unpublished private content'));
    const checkPrivate = async () => {
      const response = await fetch(new URL(`/@fs${authoring}`, origin));
      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain('Unpublished private content');
    };
    await checkPrivate();
    await stopVite();
    await startVite('authoring', { editorActionBroadcasts: false });
    await checkPrivate();
  });

  it('reports retired files separately and retries cleanup without deleting a live slide', async () => {
    const retired = path.join(root, 'compiled', '.open-slide-retired', slideId);
    let cleanupRevision = '';
    const remove = fs.rm;
    const spy = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
      if (file === retired) throw new Error('retired files unavailable');
      return remove(file, options);
    });
    try {
      const response = await jsonRequest('/__slides/example', {}, 'DELETE');
      cleanupRevision = retiredRevision();
      await expect(response.json()).resolves.toEqual({
        ok: true,
        cleanupPending: true,
        retirementRevision: cleanupRevision,
      });
      expect(await readFile(path.join(retired, 'index.tsx'), 'utf8')).toBe(initial);
    } finally {
      spy.mockRestore();
    }
    const list = await fetch(new URL('/__slides/retirements', origin));
    await expect(list.json()).resolves.toEqual({
      retirements: [{ slideId, kind: 'cleanup', retirementRevision: cleanupRevision }],
    });
    expect(
      (await jsonRequest(`/__slides/example/retired?revision=${cleanupRevision}`, {}, 'DELETE')).ok,
    ).toBe(true);
    await expect(readFile(path.join(retired, 'index.tsx'), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await writeFixture('compiled');
    await writeFixture('authoring');
    expect(
      (await jsonRequest(`/__slides/example/retired?revision=${cleanupRevision}`, {}, 'DELETE'))
        .status,
    ).toBe(409);
    expect(await readFile(authoring, 'utf8')).toBe(initial);
  });

  it('lists the other retirements when one compiled entry cannot be inspected', async () => {
    const retiredRoot = path.join(root, 'compiled', '.open-slide-retired');
    await writeFixture('compiled/.open-slide-retired');
    await writeFixture('compiled/.open-slide-retired', 'cleanable');
    const lstat = fs.lstat;
    const spy = vi.spyOn(fs, 'lstat').mockImplementation(async (filename, options) => {
      if (filename === compiled) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return lstat(filename, options);
    });
    try {
      const list = await fetch(new URL('/__slides/retirements', origin));
      expect(list.status).toBe(200);
      await expect(list.json()).resolves.toEqual({
        retirements: expect.arrayContaining([
          { slideId, kind: 'unavailable', retirementRevision: retiredRevision() },
          {
            slideId: 'cleanable',
            kind: 'cleanup',
            retirementRevision: editorSourceRevision(
              'cleanable',
              editorSlideInstance(retiredRoot, 'cleanable'),
            ),
          },
        ]),
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('serializes a folder rename with retirement and rejects reassignment after deletion', async () => {
    const slidesRoot = path.join(root, 'compiled');
    const manifestPath = foldersManifestPath(slidesRoot);
    const folder = {
      id: 'f-00000001',
      name: 'Original folder',
      icon: { type: 'emoji', value: '📂' },
    } as const;
    await writeManifest(manifestPath, { folders: [folder], assignments: { [slideId]: folder.id } });
    let signalWrite!: () => void;
    const writing = new Promise<void>((resolve) => {
      signalWrite = resolve;
    });
    let release!: () => void;
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    let signalDelete!: () => void;
    const deleteQueued = new Promise<void>((resolve) => {
      signalDelete = resolve;
    });
    let completedFolderWrite = false;
    const write = fs.writeFile;
    const writes = vi.spyOn(fs, 'writeFile').mockImplementation(async (file, data, options) => {
      if (
        typeof file !== 'string' ||
        !file.startsWith(`${manifestPath}.`) ||
        !String(data).includes('Updated folder') ||
        completedFolderWrite
      ) {
        return write(file, data, options);
      }
      signalWrite();
      await paused;
      await write(file, data, options);
      completedFolderWrite = true;
    });
    let watchingDeletion = false;
    let earlyRetirement = false;
    const lock = fileLocks.withFileLock;
    const locks = vi.spyOn(fileLocks, 'withFileLock').mockImplementation((file, task) => {
      if (!watchingDeletion || file !== slidesRoot) return lock(file, task);
      const result = lock(file, () => {
        earlyRetirement = !completedFolderWrite;
        return task();
      });
      queueMicrotask(signalDelete);
      return result;
    });
    try {
      const rename = jsonRequest(`/__folders/${folder.id}`, { name: 'Updated folder' }, 'PATCH');
      await writing;
      watchingDeletion = true;
      const deletion = jsonRequest('/__slides/example', {}, 'DELETE');
      await deleteQueued;
      release();
      const [renamed, deleted] = await Promise.all([rename, deletion]);
      expect([renamed.status, deleted.status]).toEqual([200, 200]);
      expect(earlyRetirement).toBe(false);
      const assign = await jsonRequest('/__folders/assign', { folderId: folder.id }, 'PUT');
      expect(assign.status).toBe(404);
      expect(await readManifest(manifestPath)).toEqual({
        folders: [{ ...folder, name: 'Updated folder' }],
        assignments: {},
      });
    } finally {
      release();
      locks.mockRestore();
      writes.mockRestore();
    }
  });

  it('uses the actual slide ID for assignments and clears legacy aliases on retirement', async () => {
    const slidesRoot = path.join(root, 'compiled');
    const retiredRoot = path.join(slidesRoot, '.open-slide-retired');
    const manifestPath = foldersManifestPath(slidesRoot);
    const alias = slideId.toUpperCase();
    const folder = {
      id: 'f-00000001',
      name: 'Folder',
      icon: { type: 'color', value: '#aabbcc' },
    } as const;
    await writeManifest(manifestPath, { folders: [folder], assignments: {} });
    const instance = editorSlideInstance;
    const caseInsensitive = vi
      .spyOn(editorActions, 'editorSlideInstance')
      .mockImplementation((directory, id) =>
        instance(
          directory,
          (directory === slidesRoot || directory === retiredRoot) && id === alias ? slideId : id,
        ),
      );
    try {
      const assign = await jsonRequest(
        '/__folders/assign',
        { slideId: alias, folderId: folder.id },
        'PUT',
      );
      expect(assign.ok).toBe(true);
      expect((await readManifest(manifestPath)).assignments).toEqual({ [slideId]: folder.id });
      const copied = await jsonRequest(`/__slides/${alias}/duplicate`, { newId: 'copy' });
      expect(copied.status).toBe(200);
      expect((await readManifest(manifestPath)).assignments.copy).toBe(folder.id);
      await writeManifest(manifestPath, {
        folders: [folder],
        assignments: {
          [slideId]: folder.id,
          [alias]: folder.id,
          copy: folder.id,
          other: folder.id,
        },
      });

      const remove = fs.rm;
      const failedCleanup = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
        if (file === path.join(retiredRoot, slideId)) throw new Error('retired files unavailable');
        return remove(file, options);
      });
      let revision: string;
      try {
        const retired = await jsonRequest(`/__slides/${alias}`, {}, 'DELETE');
        expect(retired.ok).toBe(true);
        const body = await retired.json();
        revision = body.retirementRevision;
        expect(body).toEqual({
          ok: true,
          cleanupPending: true,
          retirementRevision: retiredRevision(),
          retirementSlideId: slideId,
        });
        expect((await readManifest(manifestPath)).assignments).toEqual({
          copy: folder.id,
          other: folder.id,
        });
      } finally {
        failedCleanup.mockRestore();
      }
      const cleanup = await jsonRequest(
        `/__slides/${alias}/retired?revision=${revision}`,
        {},
        'DELETE',
      );
      expect(cleanup.ok).toBe(true);
    } finally {
      caseInsensitive.mockRestore();
    }
  });

  it('clears legacy cased assignments when deleting a single-root slide', async () => {
    await stopVite();
    await startVite();
    const slidesRoot = path.join(root, 'compiled');
    const manifestPath = foldersManifestPath(slidesRoot);
    const alias = slideId.toUpperCase();
    await writeManifest(manifestPath, {
      folders: [],
      assignments: { [slideId]: 'folder-a', [alias]: 'folder-a', other: 'folder-a' },
    });
    const instance = editorSlideInstance;
    const aliasLookup = vi
      .spyOn(editorActions, 'editorSlideInstance')
      .mockImplementation((dir, id) =>
        instance(dir, dir === slidesRoot && id === alias ? slideId : id),
      );
    const rename = fs.rename;
    const manifestWrite = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === manifestPath) throw new Error('manifest unavailable');
      return rename(from, to);
    });
    const remove = fs.rm;
    const slideRemoval = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
      if (file === path.dirname(compiled)) throw new Error('directory unavailable');
      return remove(file, options);
    });
    try {
      const failed = await jsonRequest(`/__slides/${alias}`, {}, 'DELETE');
      expect(failed.status).toBe(500);
      expect(await readFile(compiled, 'utf8')).toBe(initial);
      expect((await readManifest(manifestPath)).assignments).toHaveProperty(slideId, 'folder-a');
      expect(slideRemoval).not.toHaveBeenCalledWith(path.dirname(compiled), expect.anything());
      manifestWrite.mockRestore();
      const removeFailed = await jsonRequest(`/__slides/${alias}`, {}, 'DELETE');
      expect(removeFailed.status).toBe(500);
      await expect(removeFailed.json()).resolves.toEqual({ error: 'directory unavailable' });
      expect((await readManifest(manifestPath)).assignments).toEqual({
        [slideId]: 'folder-a',
        [alias]: 'folder-a',
        other: 'folder-a',
      });
      slideRemoval.mockRestore();
      const deleted = await jsonRequest(`/__slides/${alias}`, {}, 'DELETE');
      expect(deleted.ok).toBe(true);
      expect((await readManifest(manifestPath)).assignments).toEqual({ other: 'folder-a' });
      await expect(readFile(compiled, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      slideRemoval.mockRestore();
      manifestWrite.mockRestore();
      aliasLookup.mockRestore();
    }
  });

  it('returns the installed copy when its inherited folder cannot be saved', async () => {
    const manifestPath = foldersManifestPath(path.join(root, 'compiled'));
    const folder = {
      id: 'f-00000001',
      name: 'Folder',
      icon: { type: 'emoji', value: '📂' },
    } as const;
    await writeManifest(manifestPath, { folders: [folder], assignments: { [slideId]: folder.id } });
    const rename = fs.rename;
    const manifestWrite = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === manifestPath) throw new Error('manifest unavailable');
      return rename(from, to);
    });
    try {
      const copied = await jsonRequest('/__slides/example/duplicate', {});
      expect(copied.status).toBe(200);
      await expect(copied.json()).resolves.toEqual({
        ok: true,
        slideId: 'example-copy',
        folderAssignmentFailed: true,
      });
      expect((await readManifest(manifestPath)).assignments).toEqual({ example: folder.id });
    } finally {
      manifestWrite.mockRestore();
    }
    const assigned = await jsonRequest(
      '/__folders/assign',
      { slideId: 'example-copy', folderId: folder.id },
      'PUT',
    );
    expect(assigned.status).toBe(200);
    expect((await readManifest(manifestPath)).assignments).toEqual({
      example: folder.id,
      'example-copy': folder.id,
    });
  });

  it.each([
    [
      'notes',
      (alias: string) =>
        jsonRequest(
          '/__notes',
          {
            slideId: alias,
            index: 0,
            text: 'Old note',
            layout: pageLayoutOfSource(initial),
          },
          'PUT',
        ),
    ],
    ['title', (alias: string) => jsonRequest(`/__slides/${alias}`, { name: 'Old title' }, 'PATCH')],
    [
      'page add',
      (alias: string) =>
        jsonRequest(`/__slides/${alias}/pages/0/add`, {}, 'POST', pageRevisionOf(initial)),
    ],
    [
      'comment add',
      (alias: string) =>
        jsonRequest('/__comments/add', {
          slideId: alias,
          line: 3,
          text: 'Old comment',
          baseRevision: revisionOf(initial),
        }),
    ],
    [
      'comment update',
      (alias: string) =>
        jsonRequest('/__comments/c-abc', { slideId: alias, text: 'Old comment' }, 'PUT'),
    ],
    [
      'comment deletion',
      (alias: string) => jsonRequest(`/__comments/c-abc?slideId=${alias}`, {}, 'DELETE'),
    ],
    ['design', (alias: string) => jsonRequest(`/__design?slideId=${alias}`, { patch: {} }, 'PUT')],
    ['split-source deletion', (alias: string) => jsonRequest(`/__slides/${alias}`, {}, 'DELETE')],
    [
      'single-root deletion',
      (alias: string) => jsonRequest(`/__slides/${alias}`, {}, 'DELETE'),
      true,
    ],
  ] as const)(
    'refuses queued %s writes to a replacement under the same ID',
    async (_, save, singleRoot: boolean = false) => {
      if (singleRoot) {
        await stopVite();
        await startVite();
      }
      const slidesRoot = path.join(root, 'compiled');
      const alias = slideId.toUpperCase();
      const instance = editorSlideInstance;
      const aliasLookup = vi
        .spyOn(editorActions, 'editorSlideInstance')
        .mockImplementation((dir, id) =>
          instance(dir, dir === slidesRoot && id === alias ? slideId : id),
        );
      let markQueued!: () => void;
      const queued = new Promise<void>((resolve) => {
        markQueued = resolve;
      });
      let didQueue = false;
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const originalLock = fileLocks.withFileLock;
      const locks = vi.spyOn(fileLocks, 'withFileLock').mockImplementation((file, task) => {
        const result = originalLock(file, task);
        if (file === slidesRoot) {
          didQueue = true;
          markQueued();
        }
        return result;
      });
      const replacement = initial.replace('Hello', 'Replacement');
      const switched = originalLock(slidesRoot, async () => {
        await released;
        if (!didQueue) return;
        await fs.rename(path.dirname(compiled), path.join(slidesRoot, '.old-slide'));
        await writeFixture('compiled');
        await writeFile(compiled, replacement);
        await writeFile(authoring, replacement);
      });
      const pending = save(alias);
      try {
        const first = await Promise.race([
          queued.then(() => 'queued'),
          pending.then((res) => res.status),
        ]);
        expect(first).toBe('queued');
        release();
        const response = await pending;
        await switched;
        expect(response.status).toBe(409);
        await expect(response.json()).resolves.toEqual({
          error: expect.stringContaining('The slide was replaced.'),
        });
        expect(await readFile(authoring, 'utf8')).toBe(replacement);
        expect(await readFile(compiled, 'utf8')).toBe(replacement);
      } finally {
        release();
        await Promise.allSettled([switched, pending]);
        locks.mockRestore();
        aliasLookup.mockRestore();
      }
    },
  );

  it('applies a page operation and notes from alternate spellings to the same source', async () => {
    const slidesRoot = path.join(root, 'compiled');
    const alias = slideId.toUpperCase();
    const instance = editorSlideInstance;
    const aliasLookup = vi
      .spyOn(editorActions, 'editorSlideInstance')
      .mockImplementation((dir, id) =>
        instance(dir, dir === slidesRoot && id === alias ? slideId : id),
      );
    try {
      const note = await jsonRequest(
        '/__notes',
        { slideId: alias, index: 0, text: 'Keep this note' },
        'PUT',
      );
      expect(note.status).toBe(200);
      const page = await jsonRequest(
        `/__slides/${alias}/pages/0/add`,
        {},
        'POST',
        pageRevisionOf(initial),
      );
      expect(page.status).toBe(200);
      await expect(page.json()).resolves.toMatchObject({ slideId, published: true });
      const source = await readFile(authoring, 'utf8');
      expect(pageLayoutOfSource(source)).not.toBe(pageLayoutOfSource(initial));
      expect(source).toContain('Keep this note');
      expect(await readFile(compiled, 'utf8')).toBe(source);
    } finally {
      aliasLookup.mockRestore();
    }
  });

  it('keeps retirement recoverable after an interrupted folder manifest write', async () => {
    const retired = path.join(root, 'compiled', '.open-slide-retired', slideId);
    const remove = fs.rm;
    const spy = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
      if (file === retired) throw new Error('retired files unavailable');
      return remove(file, options);
    });
    let previousRevision: string;
    try {
      const first = await jsonRequest('/__slides/example', {}, 'DELETE');
      expect(first.ok).toBe(true);
      const body = await first.json();
      previousRevision = body.retirementRevision;
      expect(previousRevision).toBe(retiredRevision());
    } finally {
      spy.mockRestore();
    }

    const cleanup = (revision: string) =>
      jsonRequest(`/__slides/example/retired?revision=${revision}`, {}, 'DELETE');
    expect((await cleanup(previousRevision)).ok).toBe(true);
    await writeFixture('compiled');
    await writeFixture('authoring');
    const manifestPath = foldersManifestPath(path.join(root, 'compiled'));
    await writeManifest(manifestPath, {
      folders: [{ id: 'folder-a', name: 'Folder A', icon: { type: 'color', value: 'blue' } }],
      assignments: { [slideId]: 'folder-a' },
    });
    const write = fs.writeFile;
    const manifestWrite = vi
      .spyOn(fs, 'writeFile')
      .mockImplementation(async (file, data, options) => {
        if (typeof file === 'string' && file.startsWith(`${manifestPath}.`)) {
          await write(file, '{"folders":', options);
          throw new Error('manifest write interrupted');
        }
        await write(file, data, options);
      });
    try {
      const retiredResponse = await jsonRequest('/__slides/example', {}, 'DELETE');
      expect(retiredResponse.status).toBe(503);
      await expect(retiredResponse.json()).resolves.toMatchObject({
        retirementPending: true,
        retirementRevision: retiredRevision(),
      });
      await expect(fs.stat(path.dirname(compiled))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(path.dirname(authoring))).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await readManifest(manifestPath)).assignments).toEqual({ [slideId]: 'folder-a' });
    } finally {
      manifestWrite.mockRestore();
    }
    await stopVite();
    await startVite('authoring');
    const recovery = await fetch(new URL('/__slides/retirements', origin));
    await expect(recovery.json()).resolves.toEqual({
      retirements: [{ slideId, kind: 'deletion', retirementRevision: retiredRevision() }],
    });
    const currentRevision = retiredRevision();
    expect(currentRevision).not.toBe(previousRevision);
    expect((await cleanup(previousRevision)).status).toBe(409);
    expect((await cleanup(currentRevision)).status).toBe(409);
    expect(await readFile(path.join(retired, 'index.tsx'), 'utf8')).toBe(initial);
    expect((await readManifest(manifestPath)).assignments).toEqual({ [slideId]: 'folder-a' });
    expect(
      (await jsonRequest(`/__slides/example?retirement=${currentRevision}`, {}, 'DELETE')).ok,
    ).toBe(true);
    expect((await readManifest(manifestPath)).assignments).toEqual({});
    await expect(fs.stat(retired)).rejects.toMatchObject({ code: 'ENOENT' });
  });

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

  it('rejects a retirement retry sent to a single-root server', async () => {
    const remove = fs.rm;
    const retained = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
      if (file === path.dirname(authoring)) throw new Error('authoring directory unavailable');
      return remove(file, options);
    });
    let revision: string;
    try {
      const deletion = await jsonRequest('/__slides/example', {}, 'DELETE');
      expect(deletion.status).toBe(503);
      revision = retiredRevision();
      await expect(deletion.json()).resolves.toMatchObject({ retirementRevision: revision });
    } finally {
      retained.mockRestore();
    }
    await stopVite();
    await writeFixture('compiled');
    const manifestPath = foldersManifestPath(path.join(root, 'compiled'));
    await writeManifest(manifestPath, { folders: [], assignments: { [slideId]: 'folder-a' } });
    await startVite();
    const retried = await jsonRequest(`/__slides/example?retirement=${revision}`, {}, 'DELETE');
    expect(retried.status).toBe(409);
    expect(await readFile(compiled, 'utf8')).toBe(initial);
    expect((await readManifest(manifestPath)).assignments).toEqual({ [slideId]: 'folder-a' });
    const deleted = await jsonRequest('/__slides/example', {}, 'DELETE');
    expect(deleted.status).toBe(200);
    await expect(readFile(compiled, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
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
      baseRevision: revisionOf(initial),
      line: 3,
      column: 4,
      editorTarget: 'headline',
      editorClientId,
      ops: [{ kind: 'set-text', value: 'Still saved' }],
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      changed: true,
      published: true,
      publicationOrder: expect.any(Number),
    });
    const saved = await readFile(authoring, 'utf8');
    expect(saved).toContain('Still saved');
    expect(await readFile(compiled, 'utf8')).toBe(saved);
  });

  it('keeps other slides available while ordering edit and notes delivery on one slide', async () => {
    await writeFixture('compiled', 'other');
    await writeFixture('authoring', 'other');
    let startDelivery!: () => void;
    let releaseRelay!: () => void;
    const delivering = new Promise<void>((resolve) => {
      startDelivery = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      releaseRelay = resolve;
    });
    relay.mockImplementationOnce(async () => {
      startDelivery();
      await hold;
    });
    const savingEdit = jsonRequest('/__edit', {
      baseRevision: revisionOf(initial),
      line: 3,
      column: 4,
      editorTarget: 'headline',
      editorClientId,
      ops: [{ kind: 'set-text', value: 'Saved while the relay waits' }],
    });
    let savingNotes: Promise<Response> | undefined;
    try {
      const first = await Promise.race([
        delivering.then(() => 'relay'),
        savingEdit.then((r) => r.status),
      ]);
      expect(first).toBe('relay');
      savingNotes = jsonRequest(
        '/__notes',
        { index: 0, text: 'Queued notes', editorClientId },
        'PUT',
      );
      await vi.waitFor(async () =>
        expect(await readFile(authoring, 'utf8')).toContain('Queued notes'),
      );
      expect(relay).toHaveBeenCalledTimes(1);
      const deleting = jsonRequest('/__slides/other', {}, 'DELETE');
      expect(
        await Promise.race([
          deleting.then((r) => r.status),
          savingEdit.then(() => 'relay finished'),
        ]),
      ).toBe(200);
      releaseRelay();
      const [edit, notes] = await Promise.all([savingEdit, savingNotes]);
      expect([edit.status, notes.status]).toEqual([200, 200]);
      expect(relay).toHaveBeenCalledTimes(2);
      const [firstAction, secondAction] = relay.mock.calls.map(([action]) => action);
      expect(secondAction.baseRevision).toBe(firstAction.revision);
      expect(secondAction.sequence).toBeGreaterThan(firstAction.sequence ?? 0);
      expect(await readFile(compiled, 'utf8')).toBe(initial);
    } finally {
      releaseRelay();
      await Promise.allSettled([savingEdit, savingNotes]);
    }
  });

  it('does not broadcast a queued note once retirement has finished', async () => {
    let startDelivery!: () => void;
    let releaseRelay!: () => void;
    const delivering = new Promise<void>((resolve) => {
      startDelivery = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      releaseRelay = resolve;
    });
    relay.mockImplementationOnce(async () => {
      startDelivery();
      await hold;
    });
    const first = jsonRequest('/__notes', { index: 0, text: 'First note', editorClientId }, 'PUT');
    let retiring: Promise<Response> | undefined;
    let later: Promise<Response> | undefined;
    const observed = vi.fn();
    const withFileLock = fileLocks.withFileLock;
    let watchRetirement = false;
    const locks = vi.spyOn(fileLocks, 'withFileLock').mockImplementation((file, task) => {
      if (watchRetirement && file.endsWith(`\0editor-actions:${slideId}`)) observed();
      return withFileLock(file, task);
    });
    try {
      expect(
        await Promise.race([delivering.then(() => 'relay'), first.then((r) => r.status)]),
      ).toBe('relay');
      watchRetirement = true;
      retiring = jsonRequest('/__slides/example', {}, 'DELETE');
      await vi.waitFor(() => expect(observed).toHaveBeenCalledOnce());
      watchRetirement = false;
      later = jsonRequest('/__notes', { index: 0, text: 'Queued note', editorClientId }, 'PUT');
      await vi.waitFor(async () =>
        expect(await readFile(authoring, 'utf8')).toContain('Queued note'),
      );
      releaseRelay();
      const [delivered, retired, skipped] = await Promise.all([first, retiring, later]);
      expect([delivered.status, retired.status, skipped.status]).toEqual([200, 200, 200]);
      await expect(skipped.json()).resolves.toEqual({ ok: true, changed: true });
      expect(relay).toHaveBeenCalledOnce();
      await expect(readFile(compiled, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      releaseRelay();
      await Promise.allSettled([first, retiring, later]);
      locks.mockRestore();
    }
  });

  it('keeps a save acknowledged when the relay cannot check its retirement state', async () => {
    const directory = path.join(root, 'compiled', '.open-slide-retired', slideId);
    const stat = fs.stat;
    let checks = 0;
    const unreadable = vi.spyOn(fs, 'stat').mockImplementation(async (file, options) => {
      if (file === directory && ++checks === 2) {
        throw Object.assign(new Error('retirement state unavailable'), { code: 'EIO' });
      }
      return stat(file, options);
    });
    try {
      const saved = await jsonRequest(
        '/__notes',
        { index: 0, text: 'Saved despite I/O error', editorClientId },
        'PUT',
      );
      expect(saved.status).toBe(200);
      const source = await readFile(authoring, 'utf8');
      expect(source).toContain('Saved despite I/O error');
      await expect(saved.json()).resolves.toMatchObject({
        ok: true,
        changed: true,
        published: false,
        publicationRevision: revisionOf(source),
      });
      expect(relay).not.toHaveBeenCalled();
      expect(await readFile(compiled, 'utf8')).toBe(initial);
    } finally {
      unreadable.mockRestore();
    }
  });

  it('publishes split-source saves when neither the host relay nor Vite socket is connected', async () => {
    await stopVite();
    await startVite('authoring', { hostRelay: false });
    const notes = await jsonRequest(
      '/__notes',
      { index: 0, text: 'Notes with no WebSocket', editorClientId },
      'PUT',
    );
    expect(notes.status).toBe(200);
    await expect(notes.json()).resolves.toMatchObject({ changed: true, published: true });
    let served = await readFile(compiled, 'utf8');
    expect(served).toContain('Notes with no WebSocket');

    const edit = (value: string) => ({
      line: 3,
      column: 4,
      editorTarget: 'headline',
      ops: [{ kind: 'set-text', value }],
    });
    const single = await jsonRequest('/__edit', {
      ...edit('Single edit with no WebSocket'),
      baseRevision: revisionOf(served),
      editorClientId,
    });
    expect(single.status).toBe(200);
    await expect(single.json()).resolves.toMatchObject({ changed: true, published: true });
    served = await readFile(compiled, 'utf8');
    expect(served).toContain('Single edit with no WebSocket');

    const batch = await jsonRequest('/__edit/batch', {
      edits: [edit('Batch edit with no WebSocket')],
      baseRevision: revisionOf(served),
      editorClientId,
    });
    expect(batch.status).toBe(200);
    await expect(batch.json()).resolves.toMatchObject({ changed: true, published: true });
    expect(await readFile(compiled, 'utf8')).toBe(await readFile(authoring, 'utf8'));
    expect(await readFile(compiled, 'utf8')).toContain('Batch edit with no WebSocket');
  });

  it('returns a native editor receipt when the Vite WebSocket cannot deliver the save', async () => {
    await stopVite();
    const server = await startVite(undefined, { hostRelay: false });
    const send = vi.spyOn(server.ws, 'send').mockImplementation(() => {
      throw new Error('Socket unavailable');
    });
    const edit = (value: string) => ({
      line: 3,
      column: 4,
      editorTarget: 'headline',
      ops: [{ kind: 'set-text', value }],
    });
    try {
      const note = await jsonRequest(
        '/__notes',
        { index: 0, text: 'Saved note', editorClientId },
        'PUT',
      );
      expect(note.ok).toBe(true);
      const noteBody = await note.json();
      expect(noteBody.editorActions).toMatchObject({
        editorClientId,
        baseRevision: revisionOf(initial),
        revision: revisionOf(await readFile(compiled, 'utf8')),
        actions: [],
      });
      const response = await jsonRequest('/__edit', {
        ...edit('Saved while disconnected'),
        baseRevision: noteBody.editorActions.revision,
        editorClientId,
      });
      expect(response.ok).toBe(true);
      const body = await response.json();
      expect(body.editorActions).toMatchObject({
        editorClientId,
        baseRevision: noteBody.editorActions.revision,
        revision: revisionOf(await readFile(compiled, 'utf8')),
      });
      const next = await jsonRequest('/__edit/batch', {
        edits: [edit('Saved again')],
        baseRevision: body.editorActions.revision,
        editorClientId,
      });
      expect(next.ok).toBe(true);
      await expect(next.json()).resolves.toMatchObject({
        changed: true,
        editorActions: { editorClientId },
      });
      expect(await readFile(compiled, 'utf8')).toContain('Saved again');
      expect(send).toHaveBeenCalledTimes(3);
    } finally {
      send.mockRestore();
    }
  });

  it.each(['edit', 'batch', 'notes'] as const)(
    'publishes a %s save when the author has no relay client ID',
    async (kind) => {
      const edit = {
        line: 3,
        column: 4,
        editorTarget: 'headline',
        ops: [{ kind: 'set-text', value: 'Saved without an open socket' }],
      };
      const baseRevision = revisionOf(initial);
      const request =
        kind === 'notes'
          ? jsonRequest('/__notes', { index: 0, text: 'Saved without an open socket' }, 'PUT')
          : kind === 'batch'
            ? jsonRequest('/__edit/batch', { baseRevision, edits: [edit] })
            : jsonRequest('/__edit', { baseRevision, ...edit });
      const response = await request;
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toMatchObject({ ok: true, changed: true, published: true });
      expect(body).not.toHaveProperty('editorActions');
      expect(relay).not.toHaveBeenCalled();
      const served = await readFile(compiled, 'utf8');
      expect(served).toContain('Saved without an open socket');
      expect(served).toBe(await readFile(authoring, 'utf8'));

      const next = await jsonRequest('/__edit', {
        ...edit,
        baseRevision: revisionOf(served),
        editorClientId,
        ops: [{ kind: 'set-text', value: 'Saved after connecting' }],
      });
      expect(next.status).toBe(200);
      await expect(next.json()).resolves.toMatchObject({
        changed: true,
        editorActions: { editorClientId, baseRevision: revisionOf(served) },
      });
      expect(await readFile(compiled, 'utf8')).toBe(served);
    },
  );

  it.each(['edit', 'batch', 'notes'])(
    'reports a saved %s while publication is pending',
    async (kind) => {
      relay.mockRejectedValueOnce(new Error('relay unavailable'));
      const rename = fs.rename;
      const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (to === compiled) throw new Error('compiled entry unavailable');
        return rename(from, to);
      });
      const edit = {
        line: 3,
        column: 4,
        editorTarget: 'headline',
        ops: [{ kind: 'set-text', value: 'Saved pending publication' }],
      };
      const envelope = {
        baseRevision: revisionOf(initial),
        editorClientId,
      };
      try {
        const response = await (kind === 'notes'
          ? jsonRequest(
              '/__notes',
              { index: 0, text: 'Saved pending publication', editorClientId },
              'PUT',
            )
          : kind === 'batch'
            ? jsonRequest('/__edit/batch', { ...envelope, edits: [edit] })
            : jsonRequest('/__edit', { ...envelope, ...edit }));
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({
          ok: true,
          changed: true,
          published: false,
          publicationRevision: revisionOf(await readFile(authoring, 'utf8')),
        });
        expect(await readFile(authoring, 'utf8')).toContain('Saved pending publication');
        expect(await readFile(compiled, 'utf8')).toBe(initial);
      } finally {
        spy.mockRestore();
      }
      const saved = await readFile(authoring, 'utf8');
      expect(
        (await jsonRequest('/__slides/example/publish', { revision: revisionOf(saved) })).ok,
      ).toBe(true);
      expect(await readFile(compiled, 'utf8')).toBe(await readFile(authoring, 'utf8'));
    },
  );

  it('bounds a hung notes relay and lets another save acquire the same source lock', async () => {
    let begin!: (signal: AbortSignal) => void;
    const started = new Promise<AbortSignal>((resolve) => {
      begin = resolve;
    });
    relay.mockImplementationOnce((_, signal) => {
      begin(signal);
      return new Promise(() => {});
    });
    const notes = jsonRequest(
      '/__notes',
      { index: 0, text: 'Saved through timeout', editorClientId },
      'PUT',
    );
    const signal = await started;
    const next = jsonRequest(
      '/__notes',
      { index: 1, text: 'Saved behind the first', editorClientId },
      'PUT',
    );
    const [first, second] = await Promise.all([notes, next]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    await expect(first.json()).resolves.toEqual({
      ok: true,
      changed: true,
      published: true,
      publicationOrder: expect.any(Number),
    });
    await expect(second.json()).resolves.toMatchObject({
      ok: true,
      changed: true,
      editorActions: { editorClientId },
    });
    expect(signal.aborted).toBe(true);
    const saved = await readFile(authoring, 'utf8');
    expect(saved).toContain('Saved through timeout');
    expect(saved).toContain('Saved behind the first');
    expect(await readFile(compiled, 'utf8')).toContain('Saved through timeout');
  });

  it('publishes a mixed batch without sending a replay revision for an incomplete view', async () => {
    const response = await jsonRequest('/__edit/batch', {
      baseRevision: revisionOf(initial),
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
