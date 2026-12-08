import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer, mergeConfig, type ViteDevServer } from 'vite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createViteConfig } from './config.ts';
import { editorSourceRevision } from './editor-actions.ts';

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

async function writeFixture(directory: string): Promise<string> {
  const folder = path.join(root, directory, slideId);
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
    root = await mkdtemp(path.join(tmpdir(), 'open-slide-lazy-editor-'));
    [compiled, authoring] = await Promise.all([
      writeFixture('compiled'),
      writeFixture('authoring'),
    ]);
    const config = await createViteConfig({
      userCwd: root,
      config: { slidesDir: 'compiled', agent: { enabled: false } },
      mode: 'serve',
      editorActionBroadcasts: true,
      editorActionSourceDir: 'authoring',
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

  it('keeps saved speaker notes when the next client opens the deck', async () => {
    const saved = await jsonRequest('/__notes', { index: 0, text: 'Preserve this note.' }, 'PUT');
    expect(saved.status).toBe(200);
    await expect(saved.json()).resolves.toEqual({ ok: true, changed: true });
    const source = await readFile(authoring, 'utf8');
    expect(source).toContain('Preserve this note.');
    expect(await readFile(compiled, 'utf8')).toBe(initial);

    const opened = await fetch(new URL(`/s/${slideId}`, origin), {
      headers: { accept: 'text/html' },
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
});
