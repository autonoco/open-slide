import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { editorSourceBoundary } from './editor-source-boundary.ts';

it('resolves public files and rejects links into the private source tree', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'editor-source-boundary-')));
  try {
    const privateDir = path.join(root, 'drafts');
    const publicDir = path.join(root, 'public');
    await fs.mkdir(privateDir);
    await fs.mkdir(publicDir);
    const asset = path.join(publicDir, 'published.txt');
    const draft = path.join(privateDir, 'draft.txt');
    await fs.writeFile(asset, 'published');
    await fs.writeFile(draft, 'draft');
    await fs.symlink(draft, path.join(publicDir, 'linked-draft.txt'));
    await fs.symlink(asset, path.join(publicDir, 'linked-asset.txt'));
    await fs.symlink(privateDir, path.join(publicDir, 'linked-directory'), 'dir');
    const { resolvePublicPath } = editorSourceBoundary(privateDir);
    await expect(resolvePublicPath(draft)).resolves.toBeNull();
    await expect(resolvePublicPath(path.join(publicDir, 'linked-draft.txt'))).resolves.toBeNull();
    await expect(
      resolvePublicPath(path.join(publicDir, 'linked-directory', 'new.txt')),
    ).resolves.toBeNull();
    await expect(resolvePublicPath(path.join(publicDir, 'linked-asset.txt'))).resolves.toBe(asset);
    await expect(resolvePublicPath(path.join(publicDir, 'new.txt'))).resolves.toBe(
      path.join(publicDir, 'new.txt'),
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
