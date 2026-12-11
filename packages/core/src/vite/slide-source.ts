import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { type Logger, normalizePath, type ViteDevServer } from 'vite';
import type {
  EditorActionRelay,
  EditorActions,
  EditorSaveDelivery,
  SlidePublicationResult,
} from '../app/lib/editor-action-protocol.ts';
import {
  resolveSlideEntry,
  SLIDE_ID_RE,
  type SlideDirectoryPublication,
} from '../editing/slide-ops.ts';
import {
  broadcastEditorActions,
  editorSlideInstance,
  editorSourceRevision,
} from './editor-actions.ts';
import type { ResolvePublicEditorPath } from './editor-source-boundary.ts';
import { withFileLock } from './file-lock.ts';
import { readSlideSource } from './routes/context.ts';

const STAGING_PREFIX = '.open-slide-stage-';
const INSTALL_JOURNAL = '.install.json';
type InstallJournal = { slideId: string; pid: number; seedRevision: string };
let lastPublicationOrder = 0;

function nextPublicationOrder(): number {
  lastPublicationOrder = Math.max(lastPublicationOrder + 1, Date.now() * 1000);
  return lastPublicationOrder;
}

async function existingDirectoryId(root: string, id: string) {
  const instance = editorSlideInstance(root, id);
  if (!instance) return undefined;
  const entries = await fs.readdir(root);
  if (entries.includes(id)) return id;
  return entries.find(
    (name) =>
      name.toLowerCase() === id.toLowerCase() && editorSlideInstance(root, name) === instance,
  );
}

function assignmentKeys(root: string, slideId: string, assignments: Record<string, string>) {
  const instance = editorSlideInstance(root, slideId);
  return Object.keys(assignments).filter(
    (id) =>
      id === slideId ||
      (instance &&
        id.toLowerCase() === slideId.toLowerCase() &&
        editorSlideInstance(root, id) === instance),
  );
}

export function slideSource(
  compiledRoot: string,
  authoringRoot?: string,
  resolvePublicEditorPath?: ResolvePublicEditorPath,
) {
  const entry = (slideId: string) => resolveSlideEntry(authoringRoot ?? compiledRoot, slideId);
  const retiredRoot = path.join(compiledRoot, '.open-slide-retired');
  const publishedSlideId = (slideId: string) => existingDirectoryId(compiledRoot, slideId);
  const retiredSlideId = (slideId: string) => existingDirectoryId(retiredRoot, slideId);
  const revision = (slideId: string, content: string) =>
    editorSourceRevision(content, editorSlideInstance(compiledRoot, slideId));

  function withCurrentSlide<T>(
    requestedId: string,
    edit: (slideId: string, file: string, instance: string) => Promise<T>,
    unavailable: (status: 404 | 409) => T,
  ): Promise<T> {
    // Capture the directory identity before waiting for an active deletion.
    const instance = editorSlideInstance(compiledRoot, requestedId);
    return withSlideLifecycleLock(compiledRoot, async () => {
      const slideId = await publishedSlideId(requestedId);
      const file = slideId && entry(slideId);
      if (!slideId || !file) return unavailable(404);
      if (!instance || editorSlideInstance(compiledRoot, slideId) !== instance)
        return unavailable(409);
      return edit(slideId, file, instance);
    });
  }

  async function deletionSlideId(slideId: string) {
    return (
      (await publishedSlideId(slideId)) ??
      (await retiredSlideId(slideId)) ??
      (authoringRoot && (await existingDirectoryId(authoringRoot, slideId))) ??
      slideId
    );
  }

  function deletionInstance(slideId: string) {
    return (
      editorSlideInstance(compiledRoot, slideId) ??
      editorSlideInstance(retiredRoot, slideId) ??
      (authoringRoot ? editorSlideInstance(authoringRoot, slideId) : undefined)
    );
  }

  async function readPublished(slideId: string) {
    const file = resolveSlideEntry(compiledRoot, slideId);
    if (!file) return null;
    const publicFile = await (resolvePublicEditorPath?.(file) ?? file);
    return publicFile ? readSlideSource(publicFile) : null;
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

  function retiredRevision(slideId: string) {
    const instance = editorSlideInstance(retiredRoot, slideId);
    return instance ? editorSourceRevision(slideId, instance) : undefined;
  }

  async function listRetiredSlideIds() {
    const entries = await fs.readdir(retiredRoot, { withFileTypes: true }).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    });
    return entries
      .filter((entry) => entry.isDirectory() && SLIDE_ID_RE.test(entry.name))
      .map((entry) => entry.name);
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
    await replaceSlideSource(compiled, source, server.config.logger);
    server.moduleGraph.onFileChange(normalizePath(compiled));
    return true;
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

  async function staleChangeMessage(
    server: ViteDevServer,
    slideId: string,
    source: string,
    visibleRevision: string | undefined,
  ): Promise<string> {
    const stale = 'The slide changed. Wait for the updated slide before saving.';
    if (!visibleRevision) return stale;
    const failed =
      'The slide changed, and its saved version could not be published. Retry when publication is restored.';
    try {
      const served = await readPublished(slideId);
      if (served === null || revision(slideId, served) !== visibleRevision) {
        return 'The slide changed. Reopen it before saving.';
      }
      return (await publishSaved(server, slideId, source)) ? stale : failed;
    } catch (error) {
      server.config.logger.warn(
        `[open-slide] Could not check the served revision of ${slideId}: ${String(error)}`,
      );
      return failed;
    }
  }

  async function publishForResponse(
    server: ViteDevServer,
    slideId: string,
    source: string,
  ): Promise<SlidePublicationResult> {
    if (!authoringRoot) return {};
    const published = await publishSaved(server, slideId, source);
    const publicationOrder = nextPublicationOrder();
    if (published) return { published: true, publicationOrder };
    return { published: false, publicationOrder, publicationRevision: revision(slideId, source) };
  }

  function withRelayOrder<T>(slideId: string, action: () => Promise<T>): Promise<T> {
    return withFileLock(`${compiledRoot}\0editor-actions:${slideId}`, action);
  }

  function relaySavedActions(
    server: ViteDevServer,
    message: EditorActions,
    relay: EditorActionRelay,
    instance: string,
  ): Promise<EditorSaveDelivery> {
    const { slideId } = message;
    return withRelayOrder<EditorSaveDelivery>(slideId, async () => {
      try {
        if (
          instance !== editorSlideInstance(compiledRoot, slideId) ||
          (await hasRetired(slideId))
        ) {
          return {};
        }
        const receipt = await broadcastEditorActions(server, message, {
          relay,
          alreadyPublished: !authoringRoot,
        });
        if (receipt) return { editorActions: receipt };
        return await withCurrentSlide(
          slideId,
          (currentId, file, currentInstance) =>
            withFileLock(file, async () => {
              if (currentInstance !== instance || (await hasRetired(currentId))) return {};
              // Another save may finish while delivery is pending. Publish the latest saved source.
              const saved = await readSlideSource(file);
              return saved === null ? {} : publishForResponse(server, currentId, saved);
            }),
          () => ({}),
        );
      } catch (error) {
        server.config.logger.error(
          `[open-slide] Saved slide ${slideId}, but could not verify the relay delivery target: ${String(error)}`,
        );
        return authoringRoot
          ? {
              published: false,
              publicationRevision: message.revision,
              publicationOrder: nextPublicationOrder(),
            }
          : {};
      }
    });
  }

  async function recoverInstallations(logger: Logger) {
    if (!authoringRoot) return;
    const savedRoot = authoringRoot;
    await withSlideLifecycleLock(compiledRoot, async () => {
      const stages = await fs.readdir(compiledRoot, { withFileTypes: true }).catch((error) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      });
      for (const stage of stages) {
        if (!stage.isDirectory() || !stage.name.startsWith(STAGING_PREFIX)) continue;
        const staging = path.join(compiledRoot, stage.name);
        try {
          const journal = await readInstallJournal(staging);
          if (!journal || (journal.pid !== process.pid && processExists(journal.pid))) continue;
          const source = entry(journal.slideId);
          if (!source) continue;
          const seedFile = path.join(savedRoot, `${stage.name}.tmp`);
          const liveDir = path.join(compiledRoot, journal.slideId);
          await withFileLock(source, async () => {
            if (!(await statIfPresent(liveDir)) && !(await hasRetired(journal.slideId))) {
              const seed = await statIfPresent(seedFile);
              const saved = await statIfPresent(source);
              if (
                saved &&
                (!seed?.isFile() ||
                  saved.dev !== seed.dev ||
                  saved.ino !== seed.ino ||
                  editorSourceRevision(await fs.readFile(source, 'utf8')) !== journal.seedRevision)
              ) {
                logger.warn(
                  `[open-slide] Preserved an unmatched source for ${journal.slideId} during recovery.`,
                );
                return;
              }
              if (saved) await fs.unlink(source);
              await fs.rmdir(path.dirname(source)).catch((error) => {
                const code = (error as NodeJS.ErrnoException).code;
                if (code !== 'ENOENT' && code !== 'ENOTEMPTY') throw error;
              });
            }
            await cleanup(logger, seedFile, false);
            await cleanup(logger, staging, true);
          });
        } catch (error) {
          logger.warn(
            `[open-slide] Could not recover slide installation ${stage.name}: ${String(error)}`,
          );
        }
      }
    });
  }

  function publication(logger: Logger): SlideDirectoryPublication | undefined {
    if (!authoringRoot) return undefined;
    return {
      reservedRoots: [authoringRoot, retiredRoot],
      async install(slideId, populate) {
        const authoring = entry(slideId);
        if (!authoring) throw new Error('invalid slideId');
        const authoringDir = path.dirname(authoring);
        const staging = await fs.mkdtemp(path.join(compiledRoot, STAGING_PREFIX));
        const stagedSlide = path.join(staging, slideId);
        const seedFile = path.join(authoringRoot, `${path.basename(staging)}.tmp`);
        let seedCreated = false;
        let rolledBack = true;
        try {
          await populate(stagedSlide);
          const content = await fs.readFile(path.join(stagedSlide, 'index.tsx'), 'utf8');
          await withFileLock(authoring, async () => {
            await fs.mkdir(authoringRoot, { recursive: true });
            await fs.writeFile(
              path.join(staging, INSTALL_JOURNAL),
              JSON.stringify({
                slideId,
                pid: process.pid,
                seedRevision: editorSourceRevision(content),
              } satisfies InstallJournal),
            );
            const seed = await fs.open(seedFile, 'wx');
            seedCreated = true;
            try {
              await seed.writeFile(content, 'utf8');
            } finally {
              await seed.close();
            }
            await fs.mkdir(authoringDir);
            let seeded = false;
            try {
              await fs.link(seedFile, authoring);
              seeded = true;
              await fs.rename(stagedSlide, path.join(compiledRoot, slideId));
            } catch (error) {
              try {
                if (seeded) await fs.unlink(authoring);
                await fs.rmdir(authoringDir);
              } catch (cleanupError) {
                rolledBack = false;
                logger.warn(
                  `[open-slide] Could not remove unpublished slide directory ${authoringDir}: ${String(cleanupError)}`,
                );
              }
              throw error;
            }
          });
        } finally {
          if (rolledBack) {
            if (seedCreated) await cleanup(logger, seedFile, false);
            await cleanup(logger, staging, true);
          }
        }
      },
    };
  }

  return {
    entry,
    revision,
    withCurrentSlide,
    publishedSlideId,
    retiredSlideId,
    deletionSlideId,
    deletionInstance,
    publishedAssignmentKeys: (slideId: string, assignments: Record<string, string>) =>
      assignmentKeys(compiledRoot, slideId, assignments),
    retirementAssignmentKeys: (slideId: string, assignments: Record<string, string>) =>
      assignmentKeys(retiredRoot, slideId, assignments),
    readPublished,
    retirePublished,
    hasRetired,
    retiredRevision,
    listRetiredSlideIds,
    removeRetired,
    publish,
    publishSaved,
    publishForResponse,
    relaySavedActions,
    withRelayOrder,
    staleChangeMessage,
    recoverInstallations,
    publication,
  };
}

async function readInstallJournal(staging: string): Promise<InstallJournal | null> {
  const record = await readSlideSource(path.join(staging, INSTALL_JOURNAL));
  if (!record) return null;
  const journal = JSON.parse(record) as Partial<InstallJournal> | null;
  if (typeof journal?.slideId !== 'string' || !SLIDE_ID_RE.test(journal.slideId)) return null;
  if (typeof journal.pid !== 'number' || !Number.isSafeInteger(journal.pid) || journal.pid < 1)
    return null;
  if (typeof journal.seedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(journal.seedRevision))
    return null;
  return { slideId: journal.slideId, pid: journal.pid, seedRevision: journal.seedRevision };
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function statIfPresent(file: string) {
  try {
    return await fs.lstat(file, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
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

export async function replaceSlideSource(file: string, content: string, logger: Logger) {
  const temp = `${file}.${randomUUID()}.tmp`;
  const mode = (await fs.stat(file)).mode & 0o777;
  try {
    await fs.writeFile(temp, content, { encoding: 'utf8', flag: 'wx', mode });
    await fs.chmod(temp, mode);
    await fs.rename(temp, file);
  } finally {
    await cleanup(logger, temp, false);
  }
}
