import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, resolveConfig } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';
import { FS_DENY } from './fs-deny.ts';

const dirs: string[] = [];
const tempDir = (prefix: string) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('FS_DENY', () => {
  it("keeps every entry of Vite's own deny list", async () => {
    const resolved = await resolveConfig({ configFile: false, logLevel: 'silent' }, 'serve');
    expect(FS_DENY).toEqual(expect.arrayContaining(resolved.server.fs.deny));
  });

  it('keeps agent transcripts and their temp files from being served, raw or as a module', async () => {
    const project = tempDir('open-slide-project-');
    const root = tempDir('open-slide-root-');
    const dir = path.join(project, 'node_modules', '.open-slide');
    mkdirSync(dir, { recursive: true });
    const body = JSON.stringify({ version: 1, sessions: [{ id: 'private' }] });
    const files = ['agent-sessions.hosted.json', 'agent-sessions.hosted.json.tmp'].map((name) =>
      path.join(dir, name),
    );
    for (const file of files) writeFileSync(file, body);

    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      server: { port: 0, fs: { allow: [root, project], deny: FS_DENY } },
    });
    await server.listen();
    try {
      const base = server.resolvedUrls?.local[0] ?? '';
      for (const file of files) {
        for (const query of ['', '?raw', '?import']) {
          const res = await fetch(new URL(`/@fs${file}${query}`, base));
          expect(res.status).toBe(403);
          expect(await res.text()).not.toContain('private');
        }
      }
    } finally {
      await server.close();
    }
  });
});
