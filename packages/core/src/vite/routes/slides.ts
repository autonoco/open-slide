import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ViteDevServer } from 'vite';
import type { SlidePublicationResult } from '../../app/lib/editor-action-protocol.ts';
import { addPageInSource, duplicatePageInSource } from '../../editing/page-ops.ts';
import {
  createBlankSlideDir,
  duplicateSlideDir,
  markPageOrder,
  PAGE_ALIGNED_EXPORTS,
  type PageAlignedExport,
  pageLayoutOfSource,
  removePageAlignedElementInSource,
  removePageFromDefaultExportInSource,
  reorderDefaultExportPagesInSource,
  reorderPageAlignedArrayInSource,
  rmSlideDir,
  SLIDE_ID_RE,
  updateMetaTitleInSource,
  validateSlideName,
} from '../../editing/slide-ops.ts';
import { readManifest, writeManifest } from '../../files/folders.ts';
import { validateMutationRequest } from '../../http/request-guard.ts';
import { withFileLock } from '../file-lock.ts';
import { invalidateSlidesModule } from '../open-slide-plugin.ts';
import { recordWrite } from '../recent-writes.ts';
import { slideSource, withSlideLifecycleLock } from '../slide-source.ts';
import { type ApiContext, json, readBody, readSlideSource } from './context.ts';

// POST   /__slides                        create a blank slide → { slideId }
// PUT    /__slides/:id/reorder            reorder pages { order: number[] } → { layout }
// DELETE /__slides/:id/pages/:i           remove page → { layout }
// POST   /__slides/:id/pages/:i/duplicate duplicate page → { layout }
// POST   /__slides/:id/pages/:i/add       add an empty page after page i → { layout }
// POST   /__slides/:id/duplicate          duplicate slide directory { newId? }
// PATCH  /__slides/:id                    rename slide (writes meta.title)
// DELETE /__slides/:id                    delete slide directory + folder assignment

type DuplicateSlideBody = { newId?: unknown };
type SourceEdit = { ok: true; source: string } | { ok: false; status: number; error: string };
type SavedSourceEdit = Extract<SourceEdit, { ok: true }> & { publication: SlidePublicationResult };

// Shares the notes lock so a notes save can't land between this read and write.
function editSlideSource(
  entry: string,
  edit: (source: string) => SourceEdit,
  publish: (source: string) => Promise<SlidePublicationResult>,
  validate?: (source: string) => Promise<string | undefined>,
): Promise<SavedSourceEdit | Extract<SourceEdit, { ok: false }>> {
  return withFileLock(entry, async () => {
    let source: string;
    try {
      source = await fs.readFile(entry, 'utf8');
    } catch {
      return { ok: false, status: 404, error: 'slide not found' };
    }
    const conflict = await validate?.(source);
    if (conflict) return { ok: false, status: 409, error: conflict };
    const result = edit(source);
    if (!result.ok) return result;
    if (result.source !== source) await fs.writeFile(entry, result.source, 'utf8');
    return { ...result, publication: await publish(result.source) };
  });
}
type SlidePatchBody = { name?: unknown };

function alignPageExports(
  source: string,
  align: (source: string, exportName: PageAlignedExport) => string | null,
): { source: string } | { invalid: PageAlignedExport } {
  let next = source;
  for (const exportName of PAGE_ALIGNED_EXPORTS) {
    const aligned = align(next, exportName);
    if (aligned === null) return { invalid: exportName };
    next = aligned;
  }
  return { source: next };
}

async function pathExists(file: string): Promise<boolean> {
  try {
    await fs.lstat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export function registerSlideRoutes(server: ViteDevServer, ctx: ApiContext): void {
  const source = slideSource(
    ctx.slidesRoot,
    ctx.editorActionSourceRoot,
    ctx.resolvePublicEditorPath,
  );
  const publish = (slideId: string) => (content: string) =>
    source.publishForResponse(server, slideId, content);
  const lifecycle = <T>(action: () => Promise<T>) => withSlideLifecycleLock(ctx.slidesRoot, action);

  const editCurrentSlide = (
    requestedId: string,
    edit: (source: string) => SourceEdit,
    validate: (slideId: string) => (source: string) => Promise<string | undefined>,
  ) =>
    source.withCurrentSlide(
      requestedId,
      async (slideId, file) => ({
        slideId,
        ...(await editSlideSource(file, edit, publish(slideId), validate(slideId))),
      }),
      (status) => ({
        slideId: requestedId,
        ok: false as const,
        status,
        error: status === 404 ? 'slide not found' : 'The slide was replaced. Reopen it to edit.',
      }),
    );

  const publication = source.publication(server.config.logger);
  const currentPageLayout =
    (slideId: string, visibleRevision: string | string[] | undefined) => async (saved: string) => {
      const stale = 'The page layout changed. Reload the slide before editing its pages.';
      if (ctx.editorActionBroadcasts && typeof visibleRevision !== 'string') return stale;
      const served = publication ? await source.readPublished(slideId) : saved;
      if (served === null) return 'The published slide is unavailable.';
      const servedLayout = pageLayoutOfSource(served);
      if (
        ctx.editorActionBroadcasts &&
        visibleRevision !== source.revision(slideId, servedLayout)
      ) {
        return stale;
      }
      if (pageLayoutOfSource(saved) !== servedLayout) {
        if (!(await source.publishSaved(server, slideId, saved))) {
          return 'The saved pages could not be published. Reopen the slide after publication is restored.';
        }
        return stale;
      }
    };

  server.middlewares.use('/__slides', async (req, res, next) => {
    const url = new URL(req.url ?? '/', 'http://local');
    const method = req.method ?? 'GET';

    try {
      if (url.pathname === '/' && method === 'POST') {
        const requestCheck = validateMutationRequest(req);
        if (!requestCheck.ok) {
          return json(res, requestCheck.status, { error: requestCheck.error });
        }
        const created = await lifecycle(() => createBlankSlideDir(ctx.slidesRoot, publication));
        if (!created.ok) return json(res, created.status, { error: created.error });
        recordWrite(created.file);
        invalidateSlidesModule(server);
        return json(res, 200, { ok: true, slideId: created.slideId });
      }

      const reorderMatch = url.pathname.match(/^\/([^/]+)\/reorder$/);
      if (reorderMatch && method === 'PUT') {
        const requestCheck = validateMutationRequest(req, { requireJsonBody: true });
        if (!requestCheck.ok) {
          return json(res, requestCheck.status, { error: requestCheck.error });
        }
        const requestedId = reorderMatch[1];
        if (!SLIDE_ID_RE.test(requestedId)) return json(res, 400, { error: 'invalid slideId' });

        const body = (await readBody(req)) as { order?: unknown };
        if (!Array.isArray(body.order)) return json(res, 400, { error: 'invalid order' });
        const order: number[] = [];
        for (const v of body.order) {
          if (!Number.isInteger(v)) return json(res, 400, { error: 'invalid order' });
          order.push(v as number);
        }

        const result = await editCurrentSlide(
          requestedId,
          (source) => {
            const reordered = reorderDefaultExportPagesInSource(source, order);
            if (reordered === null) {
              return {
                ok: false,
                status: 422,
                error:
                  'could not reorder pages — order must be a permutation of the existing array',
              };
            }
            const aligned = alignPageExports(reordered, (src, exportName) =>
              reorderPageAlignedArrayInSource(src, exportName, order),
            );
            if ('invalid' in aligned) {
              return {
                ok: false,
                status: 422,
                error: `could not reorder pages — \`${aligned.invalid}\` export has an unexpected shape`,
              };
            }
            const saved = order.some((from, to) => from !== to)
              ? markPageOrder(aligned.source, randomUUID())
              : aligned.source;
            return { ok: true, source: saved };
          },
          (slideId) => currentPageLayout(slideId, req.headers['x-open-slide-page-layout']),
        );
        if (!result.ok) return json(res, result.status, { error: result.error });
        const { slideId } = result;
        const layout = pageLayoutOfSource(result.source);
        return json(res, 200, {
          ok: true,
          slideId,
          order,
          layout,
          pageRevision: ctx.editorActionBroadcasts ? source.revision(slideId, layout) : undefined,
          ...result.publication,
        });
      }

      const pageOpMatch = url.pathname.match(/^\/([^/]+)\/pages\/(\d+)(?:\/([a-z]+))?$/);
      if (pageOpMatch) {
        const requestedId = pageOpMatch[1];
        const pageIndex = Number.parseInt(pageOpMatch[2], 10);
        const op = pageOpMatch[3];
        if (!SLIDE_ID_RE.test(requestedId)) return json(res, 400, { error: 'invalid slideId' });
        if (!Number.isInteger(pageIndex) || pageIndex < 0)
          return json(res, 400, { error: 'invalid page index' });

        const isDelete = method === 'DELETE' && !op;
        const isDuplicate = method === 'POST' && op === 'duplicate';
        const isAdd = method === 'POST' && op === 'add';
        if (!isDelete && !isDuplicate && !isAdd) return next();
        const requestCheck = validateMutationRequest(req);
        if (!requestCheck.ok) {
          return json(res, requestCheck.status, { error: requestCheck.error });
        }

        const result = await editCurrentSlide(
          requestedId,
          (source) => {
            if (!isDelete) {
              const updated = isAdd
                ? addPageInSource(source, pageIndex)
                : duplicatePageInSource(source, pageIndex);
              if (updated !== null)
                return { ok: true, source: markPageOrder(updated, randomUUID()) };
              return {
                ok: false,
                status: 422,
                error: `could not ${isAdd ? 'add' : 'duplicate'} page — index out of range, or the default export or a page-aligned export has an unexpected shape`,
              };
            }
            const updated = removePageFromDefaultExportInSource(source, pageIndex);
            if (updated === null) {
              return {
                ok: false,
                status: 422,
                error:
                  'could not delete page — index out of range or default export is not an array',
              };
            }
            const aligned = alignPageExports(updated, (src, exportName) =>
              removePageAlignedElementInSource(src, exportName, pageIndex),
            );
            if ('invalid' in aligned) {
              return {
                ok: false,
                status: 422,
                error: `could not delete page — \`${aligned.invalid}\` export has an unexpected shape`,
              };
            }
            return { ok: true, source: markPageOrder(aligned.source, randomUUID()) };
          },
          (slideId) => currentPageLayout(slideId, req.headers['x-open-slide-page-layout']),
        );
        if (!result.ok) return json(res, result.status, { error: result.error });
        const { slideId } = result;
        const layout = pageLayoutOfSource(result.source);
        return json(res, 200, {
          ok: true,
          slideId,
          index: pageIndex,
          layout,
          pageRevision: ctx.editorActionBroadcasts ? source.revision(slideId, layout) : undefined,
          ...result.publication,
        });
      }

      const duplicateMatch = url.pathname.match(/^\/([^/]+)\/duplicate$/);
      if (duplicateMatch && method === 'POST') {
        const requestCheck = validateMutationRequest(req);
        if (!requestCheck.ok) {
          return json(res, requestCheck.status, { error: requestCheck.error });
        }
        const requestedId = duplicateMatch[1];
        if (!SLIDE_ID_RE.test(requestedId)) return json(res, 400, { error: 'invalid slideId' });

        const body = (await readBody(req)) as DuplicateSlideBody;
        const { newId } = body;
        if (newId !== undefined && typeof newId !== 'string') {
          return json(res, 400, { error: 'invalid newId' });
        }

        const duplicated = await source.withCurrentSlide(
          requestedId,
          (slideId, entry) =>
            withFileLock(entry, async () => {
              const authoring = ctx.editorActionSourceRoot
                ? await readSlideSource(entry)
                : undefined;
              if (authoring === null)
                return { ok: false as const, status: 404, error: 'slide not found' };
              const manifest = await readManifest(ctx.manifestPath);
              const assignmentKey = Object.hasOwn(manifest.assignments, slideId)
                ? slideId
                : source.publishedAssignmentKeys(slideId, manifest.assignments)[0];
              const folderId = assignmentKey && manifest.assignments[assignmentKey];
              const result = await duplicateSlideDir(
                ctx.slidesRoot,
                slideId,
                newId,
                authoring,
                publication,
              );
              if (result.ok && folderId) {
                manifest.assignments[result.slideId] = folderId;
                try {
                  await writeManifest(ctx.manifestPath, manifest);
                } catch (error) {
                  server.config.logger.error(
                    `[open-slide] Created ${result.slideId}, but could not assign its folder: ${String(error)}`,
                  );
                  return { ...result, folderAssignmentFailed: true };
                }
              }
              return result;
            }),
          (status) => ({
            ok: false as const,
            status,
            error:
              status === 404
                ? 'slide not found'
                : 'The slide was replaced. Reopen it to duplicate.',
          }),
        );
        if (!duplicated.ok) return json(res, duplicated.status, { error: duplicated.error });
        return json(res, 200, duplicated);
      }

      const publishMatch = url.pathname.match(/^\/([a-z0-9_-]+)\/publish$/i);
      if (publishMatch && method === 'POST' && publication) {
        const requestCheck = validateMutationRequest(req, { requireJsonBody: true });
        if (!requestCheck.ok) return json(res, requestCheck.status, { error: requestCheck.error });
        const body = (await readBody(req)) as { revision?: unknown } | null;
        if (typeof body?.revision !== 'string' || !/^[a-f0-9]{64}$/.test(body.revision)) {
          return json(res, 400, { error: 'missing publication revision' });
        }
        const revision = body.revision;
        return await source.withCurrentSlide(
          publishMatch[1],
          (slideId, entry) =>
            withFileLock(entry, async () => {
              const saved = await readSlideSource(entry);
              if (saved === null) return json(res, 404, { error: 'slide not found' });
              if (revision !== source.revision(slideId, saved)) {
                return json(res, 409, { error: 'The saved slide revision has changed.' });
              }
              const result = await source.publishForResponse(server, slideId, saved);
              if (result.published === false) {
                return json(res, 503, { error: 'The saved slide could not be published.' });
              }
              return json(res, 200, { ok: true, ...result });
            }),
          (status) =>
            json(res, status, {
              error: status === 404 ? 'slide not found' : 'The saved slide revision has changed.',
            }),
        );
      }

      if (url.pathname === '/retirements' && method === 'GET') {
        const requestCheck = validateMutationRequest(req);
        if (!requestCheck.ok) return json(res, requestCheck.status, { error: requestCheck.error });
        if (!publication) return json(res, 200, { retirements: [] });
        if ((await ctx.authorizeEditorRequest?.(req)) !== true) {
          return json(res, 403, { error: 'Editor access required.' });
        }
        return await lifecycle(async () => {
          const pending = await source.listRetiredSlideIds();
          if (pending.length === 0) return json(res, 200, { retirements: [] });
          const manifest = await readManifest(ctx.manifestPath).catch((error) => {
            server.config.logger.warn(
              `[open-slide] Could not read folder assignments for pending retirements: ${String(error)}`,
            );
            return null;
          });
          const retirements = [];
          for (const slideId of pending) {
            let retirementRevision: string | undefined;
            try {
              retirementRevision = source.retiredRevision(slideId);
              const entry = source.entry(slideId);
              const live = path.join(ctx.slidesRoot, slideId);
              if (
                !retirementRevision ||
                !entry ||
                (await pathExists(path.join(live, 'index.tsx')))
              ) {
                continue;
              }
              const deletionPending =
                !manifest ||
                source.retirementAssignmentKeys(slideId, manifest.assignments).length > 0 ||
                (await pathExists(path.dirname(entry))) ||
                (await pathExists(live));
              retirements.push({
                slideId,
                retirementRevision,
                kind: deletionPending ? 'deletion' : 'cleanup',
              });
            } catch (error) {
              server.config.logger.warn(
                `[open-slide] Could not inspect retirement for ${slideId}: ${String(error)}`,
              );
              retirements.push({ slideId, retirementRevision, kind: 'unavailable' });
            }
          }
          return json(res, 200, { retirements });
        });
      }

      const retiredMatch = url.pathname.match(/^\/([a-z0-9_-]+)\/retired$/i);
      if (retiredMatch && method === 'DELETE' && publication) {
        const requestCheck = validateMutationRequest(req);
        if (!requestCheck.ok) return json(res, requestCheck.status, { error: requestCheck.error });
        const revision = url.searchParams.get('revision');
        if (!revision || !/^[a-f0-9]{64}$/.test(revision)) {
          return json(res, 400, { error: 'missing retirement revision' });
        }
        const requestedId = retiredMatch[1];
        return await lifecycle(async () => {
          const slideId = await source.retiredSlideId(requestedId);
          if (!slideId) return json(res, 409, { error: 'The retired slide has changed.' });
          const entry = source.entry(slideId);
          if (!entry) return json(res, 400, { error: 'invalid slideId' });
          return withFileLock(entry, async () => {
            if (source.retiredRevision(slideId) !== revision) {
              return json(res, 409, { error: 'The retired slide has changed.' });
            }
            if (
              (await pathExists(path.dirname(entry))) ||
              (await pathExists(path.join(ctx.slidesRoot, slideId)))
            ) {
              return json(res, 409, {
                error: 'Finish deleting the slide before cleaning up its files.',
              });
            }
            const manifest = await readManifest(ctx.manifestPath);
            if (source.retirementAssignmentKeys(slideId, manifest.assignments).length > 0) {
              return json(res, 409, {
                error: 'Finish deleting the slide before cleaning up its files.',
              });
            }
            await source.removeRetired(slideId);
            return json(res, 200, { ok: true });
          });
        });
      }

      const idMatch = url.pathname.match(/^\/([^/]+)$/);
      if (!idMatch) return next();
      const slideId = idMatch[1];
      if (!SLIDE_ID_RE.test(slideId)) return json(res, 400, { error: 'invalid slideId' });

      if (method === 'PATCH') {
        const requestCheck = validateMutationRequest(req, { requireJsonBody: true });
        if (!requestCheck.ok) {
          return json(res, requestCheck.status, { error: requestCheck.error });
        }
        const body = (await readBody(req)) as SlidePatchBody;
        const name = validateSlideName(body.name);
        if (!name) return json(res, 400, { error: 'invalid name' });

        const result = await editCurrentSlide(
          slideId,
          (source) => {
            const updated = updateMetaTitleInSource(source, name);
            if (updated === null) {
              return {
                ok: false,
                status: 422,
                error: 'could not locate a safe place to write meta.title in index.tsx',
              };
            }
            return { ok: true, source: updated };
          },
          (canonicalId) => async () => {
            if (publication && (await source.hasRetired(canonicalId)))
              return 'The slide is offline.';
          },
        );
        if (!result.ok) return json(res, result.status, { error: result.error });
        // The TSX edit lands through Vite's normal HMR pipeline, but the
        // React state holding `slide.meta` in the editor won't re-fetch on
        // its own — tell every client to refresh so the new title shows up.
        if (result.publication.published !== false) server.ws.send({ type: 'full-reload' });
        return json(res, 200, {
          ok: true,
          slideId: result.slideId,
          name,
          ...result.publication,
        });
      }

      if (method === 'DELETE') {
        const requestCheck = validateMutationRequest(req);
        if (!requestCheck.ok) {
          return json(res, requestCheck.status, { error: requestCheck.error });
        }
        const retryRevision = url.searchParams.get('retirement');
        if (retryRevision !== null && !publication) {
          return json(res, 409, { error: 'This server does not have pending retirements.' });
        }
        const instance = retryRevision === null ? source.deletionInstance(slideId) : undefined;
        if (retryRevision === null && !instance) {
          return json(res, 404, { error: 'slide not found' });
        }
        const remove = () =>
          lifecycle(async () => {
            if (retryRevision === null && source.deletionInstance(slideId) !== instance) {
              return json(res, 409, {
                error: 'The slide was replaced. Reopen it before deleting.',
              });
            }
            const deletionId = await source.deletionSlideId(slideId);
            const entry = source.entry(deletionId);
            if (!entry) return json(res, 400, { error: 'invalid slideId' });
            const retirementIdentity =
              deletionId === slideId ? {} : { retirementSlideId: deletionId };
            return withFileLock(entry, async () => {
              if (!publication || !ctx.editorActionSourceRoot) {
                // Resolve and clear aliases while the original directory still exists.
                const manifest = await readManifest(ctx.manifestPath);
                const assignmentKeys = source.publishedAssignmentKeys(
                  deletionId,
                  manifest.assignments,
                );
                const assignments = { ...manifest.assignments };
                if (assignmentKeys.length) {
                  for (const id of assignmentKeys) delete assignments[id];
                  await writeManifest(ctx.manifestPath, { ...manifest, assignments });
                }
                try {
                  await fs.rm(path.dirname(entry), { recursive: true, force: true });
                } catch (error) {
                  if (assignmentKeys.length) {
                    try {
                      if (await pathExists(entry)) await writeManifest(ctx.manifestPath, manifest);
                    } catch (restoreError) {
                      server.config.logger.error(
                        `[open-slide] Could not restore the folder assignment for ${deletionId}: ${String(restoreError)}`,
                      );
                    }
                  }
                  throw error;
                }
                return json(res, 200, { ok: true });
              }
              if (retryRevision !== null) {
                const live = await pathExists(path.join(ctx.slidesRoot, deletionId, 'index.tsx'));
                if (live || source.retiredRevision(deletionId) !== retryRevision) {
                  return json(res, 409, { error: 'This slide has no pending deletion.' });
                }
              }
              // Keep local assets recoverable until deletion of the authoring copy succeeds.
              await source.retirePublished(deletionId);
              const retirementRevision = source.retiredRevision(deletionId);
              if (!(await rmSlideDir(ctx.editorActionSourceRoot, deletionId))) {
                return json(res, 503, {
                  error: 'The slide is offline, but its saved files remain. Retry deletion.',
                  retirementPending: true,
                  ...retirementIdentity,
                  retirementRevision,
                });
              }
              try {
                const manifest = await readManifest(ctx.manifestPath);
                const assignmentKeys = source.retirementAssignmentKeys(
                  deletionId,
                  manifest.assignments,
                );
                for (const id of assignmentKeys) {
                  delete manifest.assignments[id];
                }
                await writeManifest(ctx.manifestPath, manifest);
              } catch (error) {
                if (!retirementRevision) throw error;
                server.config.logger.error(
                  `[open-slide] Could not clear the folder assignment for ${deletionId}: ${String(error)}`,
                );
                return json(res, 503, {
                  error: 'The slide is offline. Retry deletion to clear its folder assignment.',
                  retirementPending: true,
                  ...retirementIdentity,
                  retirementRevision,
                });
              }
              try {
                await source.removeRetired(deletionId);
              } catch (error) {
                server.config.logger.warn(
                  `[open-slide] Could not remove retired files for ${deletionId}: ${String(error)}`,
                );
                return json(res, 200, {
                  ok: true,
                  cleanupPending: true,
                  ...retirementIdentity,
                  retirementRevision,
                });
              }
              return json(res, 200, { ok: true });
            });
          });
        if (ctx.editorActionRelay) {
          const target = await source.deletionSlideId(slideId);
          return await source.withRelayOrder(target, remove);
        }
        return await remove();
      }

      return next();
    } catch (err) {
      json(res, 500, { error: String((err as Error).message ?? err) });
    }
  });
}
