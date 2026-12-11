import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Logger, ViteDevServer } from 'vite';
import { resolveSlideEntry } from '../editing/slide-ops.ts';
import { withFileLock } from './file-lock.ts';
import { readSlideSource } from './routes/context.ts';

export function slideSource(compiledRoot: string, authoringRoot?: string) {
  const entry = (slideId: string) => resolveSlideEntry(authoringRoot ?? compiledRoot, slideId);

  async function publish(slideId: string, source: string) {
    if (!authoringRoot) return;
    const compiled = resolveSlideEntry(compiledRoot, slideId);
    if (!compiled) return;
    const current = await readSlideSource(compiled);
    if (current === null || current === source) return;
    const temp = `${compiled}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temp, source, 'utf8');
      await fs.rename(temp, compiled);
    } finally {
      await fs.rm(temp, { force: true });
    }
  }

  async function publishSaved(server: ViteDevServer, slideId: string, source: string) {
    try {
      await publish(slideId, source);
    } catch (error) {
      server.config.logger.error(
        `[open-slide] Saved slide ${slideId}, but could not refresh Vite's copy: ${String(error)}`,
      );
    }
  }

  async function seed(logger: Logger, slideId: string, compiled: string) {
    if (!authoringRoot) return;
    const authoring = entry(slideId);
    if (!authoring) throw new Error('invalid slideId');
    await withFileLock(authoring, async () => {
      const content = await fs.readFile(compiled, 'utf8');
      await fs.mkdir(path.dirname(authoring), { recursive: true });
      const temp = `${authoring}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(temp, content, 'utf8');
        await fs.link(temp, authoring);
      } finally {
        try {
          await fs.rm(temp, { force: true });
        } catch (error) {
          logger.warn(
            `[open-slide] Could not remove temporary source for ${slideId}: ${String(error)}`,
          );
        }
      }
    });
  }

  return { entry, publish, publishSaved, seed };
}

export function withSlideLifecycleLock<T>(compiledRoot: string, action: () => Promise<T>) {
  return withFileLock(compiledRoot, action);
}
