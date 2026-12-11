import fs from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import type { ViteDevServer } from 'vite';
import type { EditorSaveDelivery } from '../../app/lib/editor-action-protocol.ts';
import { applyEditBatch, type BatchEdit, type BatchEditResult } from '../../editing/batch-edit.ts';
import { applyEdit, type EditOp } from '../../editing/edit-ops.ts';
import { applyRevertAsset, managedAssetImports } from '../../editing/revert-asset.ts';
import { GLOBAL_SCOPE, resolveScopedAssetFile } from '../../files/assets.ts';
import { validateMutationRequest } from '../../http/request-guard.ts';
import { matchManagedAssetImport, resolveManagedAssetImport } from '../asset-imports.ts';
import { saveAssetRevert } from '../asset-revert.ts';
import {
  actionOrigin,
  broadcastEditorActions,
  coversEditorEdits,
  describeEditorActions,
  editorSlideInstance,
  resolveEditorTargets,
} from '../editor-actions.ts';
import { withFileLock } from '../file-lock.ts';
import { slideSource } from '../slide-source.ts';
import { type ApiContext, json, readBody, readSlideSource } from './context.ts';

// POST /__edit                applyEdit({ slideId, line, column, ops })
// POST /__edit/revert-asset   applyRevertAsset({ slideId, assetPath })
// POST /__edit/batch          applyEdit × N — single FS write per request
// POST /__edit/restore        undo or redo a duplicated/inserted element { token, direction }

type EditBody = {
  slideId?: string;
  line?: number;
  column?: number;
  ops?: EditOp[];
  baseRevision?: string;
  editorTarget?: string;
  editorClientId?: string;
};

type EditBatchBody = {
  slideId?: string;
  edits?: BatchEdit[];
  baseRevision?: string;
  editorClientId?: string;
  // Plans the edits without writing, for reading an element's source back.
  dryRun?: boolean;
  // Writes nothing unless every edit applies, so a structural change never
  // lands beside half of the edits it was planned against.
  atomic?: boolean;
};

type RestoreBody = { slideId?: string; token?: string; direction?: string };

// A restore swaps the whole file, so it only runs while the file still holds
// exactly what the journalled step left behind.
type StructureStep = { file: string; before: string; after: string; instance?: string };
const STRUCTURE_JOURNAL_LIMIT = 100;
const structureJournal = new Map<string, StructureStep>();
let structureSeq = 0;

function journalStructure(step: StructureStep): string {
  const token = `s${++structureSeq}-${Math.random().toString(36).slice(2, 10)}`;
  structureJournal.set(token, step);
  for (const stale of structureJournal.keys()) {
    if (structureJournal.size <= STRUCTURE_JOURNAL_LIMIT) break;
    structureJournal.delete(stale);
  }
  return token;
}

export function registerEditRoutes(server: ViteDevServer, ctx: ApiContext): void {
  const sourceRoot = ctx.editorActionSourceRoot;
  const {
    entry: sourceFile,
    readPublished,
    revision: sourceRevision,
    publishSaved,
    publishForResponse,
    relaySavedActions,
    staleChangeMessage,
    hasRetired,
    withCurrentSlide,
  } = slideSource(ctx.slidesRoot, sourceRoot, ctx.resolvePublicEditorPath);
  const withEditorLock = <T>(
    res: ServerResponse,
    requestedId: string,
    edit: (slideId: string, file: string, instance: string) => Promise<T>,
  ) =>
    withCurrentSlide<T | undefined>(
      requestedId,
      (slideId, file, instance) => withFileLock(file, () => edit(slideId, file, instance)),
      (status) => {
        json(res, status, {
          error: status === 404 ? 'slide not found' : 'The slide was replaced. Reopen it to edit.',
        });
      },
    );

  async function missingNewAsset(slideId: string, before: string, after: string) {
    if (!sourceRoot || before === after || !after.includes('assets/')) return;
    const original = new Set(managedAssetImports(before));
    for (const specifier of managedAssetImports(after)) {
      if (original.has(specifier)) continue;
      if (!resolveManagedAssetImport(ctx, slideId, specifier)) {
        return `Asset is unavailable: ${specifier}`;
      }
    }
  }

  if (sourceRoot)
    server.middlewares.use(async (req, res, next) => {
      if (req.method !== 'GET' || !req.headers.accept?.includes('text/html')) return next();
      const path = new URL(req.url ?? '/', 'http://local').pathname;
      const base = server.config.base.replace(/\/$/, '');
      if (!path.startsWith(`${base}/`)) return next();
      const requestedId = /^\/s\/([A-Za-z0-9_-]+)\/?$/.exec(path.slice(base.length))?.[1];
      if (!requestedId || !sourceFile(requestedId)) return next();
      const site = req.headers['sec-fetch-site'];
      if ((site !== 'same-origin' && site !== 'none') || !validateMutationRequest(req).ok) {
        return next();
      }
      try {
        if ((await ctx.authorizeEditorRequest?.(req)) !== true) return next();
        const stale = await withCurrentSlide(
          requestedId,
          (slideId, file) =>
            withFileLock(file, async () => {
              if (await hasRetired(slideId)) return null;
              const source = await readSlideSource(file);
              if (source === null || (await publishSaved(server, slideId, source))) return null;
              const served = await readPublished(slideId);
              return served === null ? null : sourceRevision(slideId, served);
            }),
          () => null,
        );
        if (stale) res.appendHeader('Server-Timing', `open-slide-stale;desc="${stale}"`);
        next();
      } catch (error) {
        next(error);
      }
    });

  async function saveEdit(
    file: string,
    slideId: string,
    instance: string,
    source: string,
    updated: string,
    edits: BatchEdit[],
    results: BatchEditResult[],
    editorClientId?: string,
  ): Promise<{ delivery: EditorSaveDelivery | Promise<EditorSaveDelivery> }> {
    const relay = ctx.editorActionRelay;
    const message =
      ctx.editorActionBroadcasts && (relay || !sourceRoot)
        ? describeEditorActions(slideId, source, updated, edits, results, instance)
        : null;
    await fs.writeFile(file, updated, 'utf8');
    if (message && coversEditorEdits(message, edits)) {
      message.editorClientId = actionOrigin(editorClientId);
      if (relay && message.editorClientId) {
        return { delivery: relaySavedActions(server, message, relay, instance) };
      }
      if (!relay) {
        const receipt = await broadcastEditorActions(server, message, {
          alreadyPublished: !sourceRoot,
        });
        if (receipt) return { delivery: receipt.editorClientId ? { editorActions: receipt } : {} };
      }
    }
    return { delivery: await publishForResponse(server, slideId, updated) };
  }

  function staleSource(slideId: string, source: string, revision?: string): boolean {
    if (!ctx.editorActionBroadcasts) return false;
    if (revision === undefined) return Boolean(sourceRoot);
    return revision !== sourceRevision(slideId, source);
  }

  server.middlewares.use('/__edit', async (req, res, next) => {
    const url = new URL(req.url ?? '/', 'http://local');
    const method = req.method ?? 'GET';
    if (method !== 'POST') return next();
    const requestCheck = validateMutationRequest(req, { requireJsonBody: true });
    if (!requestCheck.ok) return json(res, requestCheck.status, { error: requestCheck.error });

    try {
      if (url.pathname === '/') {
        const body = (await readBody(req)) as EditBody;
        const requestedId = body.slideId ?? '';
        if (!sourceFile(requestedId)) return json(res, 400, { error: 'invalid slideId' });
        if (!body.line || body.line < 1) return json(res, 400, { error: 'invalid line' });
        if (!Array.isArray(body.ops)) return json(res, 400, { error: 'missing ops' });

        const { line, column = 0, ops } = body;
        const respond = await withEditorLock(res, requestedId, async (slideId, file, instance) => {
          const source = await readSlideSource(file);
          if (source === null) return json(res, 404, { error: 'slide not found' });

          if (staleSource(slideId, source, body.baseRevision)) {
            return json(res, 409, {
              error: await staleChangeMessage(server, slideId, source, body.baseRevision),
            });
          }
          const edits = resolveEditorTargets(source, [
            { line, column, ops, editorTarget: body.editorTarget },
          ]);
          if (!edits) return json(res, 409, { error: 'The editor target changed.' });
          const [edit] = edits;
          const result = applyEdit(
            source,
            edit.line ?? line,
            edit.column ?? column,
            (edit.ops ?? []) as EditOp[],
          );
          if (!result.ok) return json(res, result.status, { error: result.error });
          const changed = result.source !== source;
          const missing = await missingNewAsset(slideId, source, result.source);
          if (missing) return json(res, 409, { error: missing });
          const saved = changed
            ? await saveEdit(
                file,
                slideId,
                instance,
                source,
                result.source,
                edits,
                [{ ok: true }],
                body.editorClientId,
              )
            : undefined;
          return async () => json(res, 200, { ok: true, changed, ...(await saved?.delivery) });
        });
        return await respond?.();
      }

      if (url.pathname === '/revert-asset') {
        const body = (await readBody(req)) as { slideId?: string; assetPath?: string };
        const requestedId = body.slideId ?? '';
        const assetPath = body.assetPath;
        if (!sourceFile(requestedId)) return json(res, 400, { error: 'invalid slideId' });
        if (typeof assetPath !== 'string' || !assetPath) {
          return json(res, 400, { error: 'missing assetPath' });
        }
        if (!assetPath.startsWith('./assets/') && !assetPath.startsWith('@assets/')) {
          return json(res, 400, { error: 'asset path must start with ./assets/ or @assets/' });
        }

        return await withEditorLock(res, requestedId, async (slideId, file) => {
          const source = await readSlideSource(file);
          if (source === null) return json(res, 404, { error: 'slide not found' });

          const global = assetPath.startsWith('@assets/');
          const filename = assetPath.slice((global ? '@assets/' : './assets/').length);
          const asset = resolveScopedAssetFile(
            ctx.slidesRoot,
            ctx.globalAssetsRoot,
            global ? GLOBAL_SCOPE : slideId,
            filename,
          );
          const matches = asset
            ? matchManagedAssetImport(ctx, slideId, assetPath, asset)
            : assetPath;
          const result = applyRevertAsset(source, matches);
          if (!result.ok) return json(res, result.status, { error: result.error });
          const served = sourceRoot ? await readPublished(slideId) : source;
          if (served === null) {
            return json(res, 409, {
              error: 'The served slide is unavailable. Reopen it before retrying.',
            });
          }
          const servedRevert = served === source ? result : applyRevertAsset(served, matches);
          if (!servedRevert.ok) {
            return json(res, servedRevert.status, {
              error: 'Publish the manual asset changes on this slide before deleting the file.',
            });
          }
          const { ok, ...receipt } = await saveAssetRevert(
            file,
            { before: source, after: result.source },
            { before: served, after: servedRevert.source },
            server.config.logger,
            sourceRoot ? (content) => publishSaved(server, slideId, content) : undefined,
          );
          return ok ? json(res, 200, { ok: true, ...receipt }) : json(res, 503, receipt);
        });
      }

      // One read-modify-write per batch so a multi-element edit session
      // lands as a single HMR. Per-edit failures are reported but don't
      // abort the batch.
      if (url.pathname === '/batch') {
        const body = (await readBody(req)) as EditBatchBody;
        const requestedId = body.slideId ?? '';
        if (!sourceFile(requestedId)) return json(res, 400, { error: 'invalid slideId' });
        if (!Array.isArray(body.edits)) return json(res, 400, { error: 'missing edits' });

        const requestedEdits = body.edits;
        const respond = await withEditorLock(res, requestedId, async (slideId, file, instance) => {
          const source = await readSlideSource(file);
          if (source === null) return json(res, 404, { error: 'slide not found' });
          if (staleSource(slideId, source, body.baseRevision)) {
            return json(res, 409, {
              error: await staleChangeMessage(
                server,
                slideId,
                source,
                body.dryRun ? undefined : body.baseRevision,
              ),
            });
          }
          const edits = resolveEditorTargets(source, requestedEdits);
          if (!edits) return json(res, 409, { error: 'The editor target changed.' });

          const { source: updated, results, structureBase } = applyEditBatch(source, edits);
          const changed = updated !== source;
          if (body.dryRun) return json(res, 200, { ok: true, changed: false, results });
          if (body.atomic && results.some((result) => !result.ok)) {
            return json(res, 200, { ok: true, changed: false, results, aborted: true });
          }
          const missing = await missingNewAsset(slideId, source, updated);
          if (missing) return json(res, 409, { error: missing });
          const saved = changed
            ? await saveEdit(
                file,
                slideId,
                instance,
                source,
                updated,
                edits,
                results,
                body.editorClientId,
              )
            : undefined;
          const undoToken =
            structureBase !== undefined && structureBase !== updated
              ? journalStructure({
                  file,
                  before: structureBase,
                  after: updated,
                  instance,
                })
              : undefined;
          return async () =>
            json(res, 200, { ok: true, changed, results, undoToken, ...(await saved?.delivery) });
        });
        return await respond?.();
      }

      if (url.pathname === '/restore') {
        const body = (await readBody(req)) as RestoreBody;
        const requestedId = body.slideId ?? '';
        if (!sourceFile(requestedId)) return json(res, 400, { error: 'invalid slideId' });
        const step = typeof body.token === 'string' ? structureJournal.get(body.token) : undefined;
        if (!step) return json(res, 404, { error: 'nothing to restore' });
        if (body.direction !== 'undo' && body.direction !== 'redo') {
          return json(res, 400, { error: 'invalid direction' });
        }
        const [from, to] =
          body.direction === 'undo' ? [step.after, step.before] : [step.before, step.after];
        return await withEditorLock(res, requestedId, async (slideId, file) => {
          if (step.file !== file) return json(res, 404, { error: 'nothing to restore' });
          const source = await readSlideSource(file);
          if (source === null) return json(res, 404, { error: 'slide not found' });
          if (source !== from || step.instance !== editorSlideInstance(ctx.slidesRoot, slideId)) {
            return json(res, 409, { error: 'the slide changed since this step was made' });
          }
          const missing = await missingNewAsset(slideId, source, to);
          if (missing) return json(res, 409, { error: missing });
          await fs.writeFile(file, to, 'utf8');
          return json(res, 200, { ok: true, ...(await publishForResponse(server, slideId, to)) });
        });
      }

      return next();
    } catch (err) {
      json(res, 500, { error: String((err as Error).message ?? err) });
    }
  });
}
