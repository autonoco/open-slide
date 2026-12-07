import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { glob } from 'tinyglobby';
import { afterEach, expect, it } from 'vitest';
import { createViteConfig } from './config.ts';

const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

it('scans every app file and every slide for dependencies, but not tests or type declarations', async () => {
  const userCwd = await fs.mkdtemp(path.join(os.tmpdir(), 'open-slide-entries-'));
  cleanup.push(userCwd);
  await fs.mkdir(path.join(userCwd, 'slides', 'deck'), { recursive: true });
  await fs.writeFile(path.join(userCwd, 'slides', 'deck', 'index.tsx'), 'export default [];\n');

  const config = await createViteConfig({ userCwd, config: {} });
  const root = config.root as string;
  // tinyglobby is what Vite expands optimizeDeps.entries with.
  const entries = await glob(config.optimizeDeps?.entries as string[], {
    cwd: root,
    absolute: true,
  });
  const relative = entries.map((file) => path.relative(root, file));

  expect(relative).toContain('main.tsx');
  // Reached only through `@/components/...`, which the scanner does not crawl when core is installed.
  expect(relative).toContain(path.join('components', 'inspector', 'inspector-provider.tsx'));
  expect(entries).toContain(path.join(userCwd, 'slides', 'deck', 'index.tsx'));
  expect(relative.filter((file) => /\.(test|spec)\.tsx?$/.test(file))).toEqual([]);
  expect(relative.filter((file) => file.endsWith('.d.ts'))).toEqual([]);
});
