import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { type Logger, normalizePath, type ViteDevServer } from 'vite';
import type { SlidePublicationResult } from '../app/lib/editor-action-protocol.ts';
import { resolveSlideEntry, type SlideDirectoryPublication } from '../editing/slide-ops.ts';
import { editorSourceRevision } from './editor-actions.ts';
import { withFileLock } from './file-lock.ts';
import { readSlideSource } from './routes/context.ts';

export function slideSource(compiledRoot: string, authoringRoot?: string) {
  const entry = (slideId: string) => resolveSlideEntry(authoringRoot ?? compiledRoot, slideId);
  const retiredRoot = path.join(compiledRoot, '.open-slide-retired');

  async function readPublished(slideId: string) {
    const file = resolveSlideEntry(compiledRoot, slideId);
    return file ? await readSlideSource(file) : null;
  }

  async function retirePublished(slideId: string): Promise<void> {
    await fs.mkdir(retiredRoot, { recursive: true });
    const live = path.join(compiledRoot, slideId);
    const retired = path.join(retiredRoot, slideId);
    try {
      await fs.rename(live, retired);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST' || code === 'ENOTEMPTY') {
        await fs.rename(live, path.join(retired, `.recreated-${randomUUID()}`));
      } else if (code !== 'ENOENT') {
        throw error;
      }
    }
  }

  async function hasRetired(slideId: string): Promise<boolean> {
    try {
      return (await fs.stat(path.join(retiredRoot, slideId))).isDirectory();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  function removeRetired(slideId: string) {
    return fs.rm(path.join(retiredRoot, slideId), { recursive: true, force: true });
  }

  async function publish(server: ViteDevServer, slideId: string, source: string) {
    if (!authoringRoot) return true;
    const compiled = resolveSlideEntry(compiledRoot, slideId);
    if (!compiled) return false;
    const current = await readSlideSource(compiled);
    if (current === null) return false;
    if (current === source) return true;
    const temp = `${compiled}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temp, source, 'utf8');
      await fs.rename(temp, compiled);
      server.moduleGraph.onFileChange(normalizePath(compiled));
      return true;
    } finally {
      await cleanup(server.config.logger, temp, false);
    }
  }

  async function publishSaved(server: ViteDevServer, slideId: string, source: string) {
    try {
      return await publish(server, slideId, source);
    } catch (error) {
      server.config.logger.error(
        `[open-slide] Saved slide ${slideId}, but could not refresh Vite's copy: ${String(error)}`,
      );
      return false;
    }
  }

  async function publishForResponse(
    server: ViteDevServer,
    slideId: string,
    source: string,
  ): Promise<SlidePublicationResult> {
    if (await publishSaved(server, slideId, source)) return {};
    return { published: false, publicationRevision: editorSourceRevision(source) };
  }

  function publication(logger: Logger): SlideDirectoryPublication | undefined {
    if (!authoringRoot) return undefined;
    return {
      reservedRoots: [authoringRoot, retiredRoot],
      async install(slideId, populate) {
        const authoring = entry(slideId);
        if (!authoring) throw new Error('invalid slideId');
        const authoringDir = path.dirname(authoring);
        const staging = await fs.mkdtemp(path.join(compiledRoot, '.open-slide-stage-'));
        const stagedSlide = path.join(staging, slideId);
        try {
          await populate(stagedSlide);
          const content = await fs.readFile(path.join(stagedSlide, 'index.tsx'), 'utf8');
          await withFileLock(authoring, async () => {
            await fs.mkdir(authoringRoot, { recursive: true });
            await fs.mkdir(authoringDir);
            let seeded = false;
            try {
              await seed(logger, authoring, content);
              seeded = true;
              // Until the rename, Vite cannot discover the staged slide.
              await fs.rename(stagedSlide, path.join(compiledRoot, slideId));
            } catch (error) {
              if (seeded) await cleanup(logger, authoring, false);
              try {
                await fs.rmdir(authoringDir);
              } catch (cleanupError) {
                logger.warn(
                  `[open-slide] Could not remove unpublished slide directory ${authoringDir}: ${String(cleanupError)}`,
                );
              }
              throw error;
            }
          });
        } finally {
          await cleanup(logger, staging, true);
        }
      },
    };
  }

  return {
    entry,
    readPublished,
    retirePublished,
    hasRetired,
    removeRetired,
    publish,
    publishSaved,
    publishForResponse,
    publication,
  };
}

async function seed(logger: Logger, authoring: string, content: string) {
  const temp = `${authoring}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, content, 'utf8');
    await fs.link(temp, authoring);
  } finally {
    await cleanup(logger, temp, false);
  }
}

async function cleanup(logger: Logger, file: string, recursive: boolean) {
  try {
    await fs.rm(file, { recursive, force: true });
  } catch (error) {
    logger.warn(`[open-slide] Could not remove ${file}: ${String(error)}`);
  }
}

export function withSlideLifecycleLock<T>(compiledRoot: string, action: () => Promise<T>) {
  return withFileLock(compiledRoot, action);
}
