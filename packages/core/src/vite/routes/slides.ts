import fs from 'node:fs/promises';
import type { ViteDevServer } from 'vite';
import { addPageInSource, duplicatePageInSource } from '../../editing/page-ops.ts';
import {
  createBlankSlideDir,
  duplicateSlideDir,
  PAGE_ALIGNED_EXPORTS,
  type PageAlignedExport,
  pageLayoutOfSource,
  removePageAlignedElementInSource,
  removePageFromDefaultExportInSource,
  reorderDefaultExportPagesInSource,
  reorderPageAlignedArrayInSource,
  resolveSlideEntry,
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

// Shares the notes lock so a notes save can't land between this read and write.
function editSlideSource(
  entry: string,
  edit: (source: string) => SourceEdit,
  publish: (source: string) => Promise<void>,
): Promise<SourceEdit> {
  return withFileLock(entry, async () => {
    let source: string;
    try {
      source = await fs.readFile(entry, 'utf8');
    } catch {
      return { ok: false, status: 404, error: 'slide not found' };
    }
    const result = edit(source);
    if (result.ok && result.source !== source) {
      await fs.writeFile(entry, result.source, 'utf8');
      await publish(result.source);
    }
    return result;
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

export function registerSlideRoutes(server: ViteDevServer, ctx: ApiContext): void {
  const source = slideSource(ctx.slidesRoot, ctx.editorActionSourceRoot);
  const publish = (slideId: string) => (content: string) =>
    source.publishSaved(server, slideId, content);
  const lifecycle = <T>(action: () => Promise<T>) => withSlideLifecycleLock(ctx.slidesRoot, action);

  async function seedSlide(slideId: string, file: string) {
    try {
      await source.seed(server.config.logger, slideId, file);
      return true;
    } catch (error) {
      await rmSlideDir(ctx.slidesRoot, slideId);
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    }
  }
  server.middlewares.use('/__slides', async (req, res, next) => {
    const url = new URL(req.url ?? '/', 'http://local');
    const method = req.method ?? 'GET';

    try {
      if (url.pathname === '/' && method === 'POST') {
        const requestCheck = validateMutationRequest(req);
        if (!requestCheck.ok) {
          return json(res, requestCheck.status, { error: requestCheck.error });
        }
        const created = await lifecycle(async () => {
          const result = await createBlankSlideDir(ctx.slidesRoot);
          if (result.ok && !(await seedSlide(result.slideId, result.file))) {
            return {
              ok: false as const,
              status: 409,
              error: 'Slide ID already exists in the authoring directory.',
            };
          }
          return result;
        });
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
        const slideId = reorderMatch[1];
        if (!SLIDE_ID_RE.test(slideId)) return json(res, 400, { error: 'invalid slideId' });

        const body = (await readBody(req)) as { order?: unknown };
        if (!Array.isArray(body.order)) return json(res, 400, { error: 'invalid order' });
        const order: number[] = [];
        for (const v of body.order) {
          if (!Number.isInteger(v)) return json(res, 400, { error: 'invalid order' });
          order.push(v as number);
        }

        const entry = source.entry(slideId);
        if (!entry) return json(res, 400, { error: 'invalid slideId' });

        const result = await editSlideSource(
          entry,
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
            return { ok: true, source: aligned.source };
          },
          publish(slideId),
        );
        if (!result.ok) return json(res, result.status, { error: result.error });
        return json(res, 200, {
          ok: true,
          slideId,
          order,
          layout: pageLayoutOfSource(result.source),
        });
      }

      const pageOpMatch = url.pathname.match(/^\/([^/]+)\/pages\/(\d+)(?:\/([a-z]+))?$/);
      if (pageOpMatch) {
        const slideId = pageOpMatch[1];
        const pageIndex = Number.parseInt(pageOpMatch[2], 10);
        const op = pageOpMatch[3];
        if (!SLIDE_ID_RE.test(slideId)) return json(res, 400, { error: 'invalid slideId' });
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

        const entry = source.entry(slideId);
        if (!entry) return json(res, 400, { error: 'invalid slideId' });

        const result = await editSlideSource(
          entry,
          (source) => {
            if (!isDelete) {
              const updated = isAdd
                ? addPageInSource(source, pageIndex)
                : duplicatePageInSource(source, pageIndex);
              if (updated !== null) return { ok: true, source: updated };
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
            return { ok: true, source: aligned.source };
          },
          publish(slideId),
        );
        if (!result.ok) return json(res, result.status, { error: result.error });
        return json(res, 200, {
          ok: true,
          slideId,
          index: pageIndex,
          layout: pageLayoutOfSource(result.source),
        });
      }

      const duplicateMatch = url.pathname.match(/^\/([^/]+)\/duplicate$/);
      if (duplicateMatch && method === 'POST') {
        const requestCheck = validateMutationRequest(req);
        if (!requestCheck.ok) {
          return json(res, requestCheck.status, { error: requestCheck.error });
        }
        const slideId = duplicateMatch[1];
        if (!SLIDE_ID_RE.test(slideId)) return json(res, 400, { error: 'invalid slideId' });

        const body = (await readBody(req)) as DuplicateSlideBody;
        const { newId } = body;
        if (newId !== undefined && typeof newId !== 'string') {
          return json(res, 400, { error: 'invalid newId' });
        }

        const duplicated = await lifecycle(async () => {
          const entry = source.entry(slideId);
          if (!entry) return { ok: false as const, status: 400, error: 'invalid slideId' };
          return withFileLock(entry, async () => {
            const authoring = ctx.editorActionSourceRoot ? await readSlideSource(entry) : undefined;
            if (authoring === null)
              return { ok: false as const, status: 404, error: 'slide not found' };
            const result = await duplicateSlideDir(ctx.slidesRoot, slideId, newId, authoring);
            if (result.ok) {
              const file = resolveSlideEntry(ctx.slidesRoot, result.slideId);
              if (!file || !(await seedSlide(result.slideId, file))) {
                return {
                  ok: false as const,
                  status: 409,
                  error: 'Slide ID already exists in the authoring directory.',
                };
              }
              const manifest = await readManifest(ctx.manifestPath);
              const folderId = manifest.assignments[slideId];
              if (folderId) {
                manifest.assignments[result.slideId] = folderId;
                await writeManifest(ctx.manifestPath, manifest);
              }
            }
            return result;
          });
        });
        if (!duplicated.ok) return json(res, duplicated.status, { error: duplicated.error });
        return json(res, 200, { ok: true, slideId: duplicated.slideId });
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

        const entry = source.entry(slideId);
        if (!entry) return json(res, 400, { error: 'invalid slideId' });

        const result = await editSlideSource(
          entry,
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
          publish(slideId),
        );
        if (!result.ok) return json(res, result.status, { error: result.error });
        // The TSX edit lands through Vite's normal HMR pipeline, but the
        // React state holding `slide.meta` in the editor won't re-fetch on
        // its own — tell every client to refresh so the new title shows up.
        server.ws.send({ type: 'full-reload' });
        return json(res, 200, { ok: true, slideId, name });
      }

      if (method === 'DELETE') {
        const requestCheck = validateMutationRequest(req);
        if (!requestCheck.ok) {
          return json(res, requestCheck.status, { error: requestCheck.error });
        }
        const entry = source.entry(slideId);
        if (!entry) return json(res, 400, { error: 'invalid slideId' });
        const removed = await lifecycle(() =>
          withFileLock(entry, async () => {
            // Retire the served copy first so a failure leaves the source recoverable.
            if (!(await rmSlideDir(ctx.slidesRoot, slideId))) return false;
            if (
              ctx.editorActionSourceRoot &&
              !(await rmSlideDir(ctx.editorActionSourceRoot, slideId))
            )
              return false;
            const manifest = await readManifest(ctx.manifestPath);
            delete manifest.assignments[slideId];
            await writeManifest(ctx.manifestPath, manifest);
            return true;
          }),
        );
        if (!removed) return json(res, 404, { error: 'slide not found' });
        return json(res, 200, { ok: true });
      }

      return next();
    } catch (err) {
      json(res, 500, { error: String((err as Error).message ?? err) });
    }
  });
}
