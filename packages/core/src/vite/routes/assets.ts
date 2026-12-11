import fs from 'node:fs/promises';
import path from 'node:path';
import type { ViteDevServer } from 'vite';
import {
  applyRevertAsset,
  findAssetUsages,
  findReferencedAssets,
  hasAssetImport,
} from '../../editing/revert-asset.ts';
import { resolveSlideEntry, SLIDE_ID_RE } from '../../editing/slide-ops.ts';
import {
  ASSET_MAX_BYTES,
  assetCreatedAt,
  GLOBAL_SCOPE,
  mimeForFilename,
  resolveScopedAssetFile,
  resolveScopedAssetsDir,
  validateAssetName,
} from '../../files/assets.ts';
import { validateMutationRequest } from '../../http/request-guard.ts';
import { matchManagedAssetImport } from '../asset-imports.ts';
import { withFileLock } from '../file-lock.ts';
import { slideSource, withSlideLifecycleLock } from '../slide-source.ts';
import { type ApiContext, json, readBody, readSlideSource } from './context.ts';

// GET    /__assets/:scope                     list assets in slide or @global
// GET    /__assets/:scope/:file               serve raw asset bytes
// POST   /__assets/:scope/:file               upload (multipart raw body)
// PATCH  /__assets/:scope/:file               rename { name }
// DELETE /__assets/:scope/:file               delete
// GET    /__assets/:scope/:file/usages        count <img src={import}> references

export function registerAssetRoutes(server: ViteDevServer, ctx: ApiContext): void {
  const sourceRoot = ctx.editorActionSourceRoot ?? ctx.slidesRoot;
  const slides = slideSource(ctx.slidesRoot, ctx.editorActionSourceRoot);
  const { resolvePublicEditorPath } = ctx;

  async function publicAsset(file: string) {
    if (!resolvePublicEditorPath) return { entry: file, target: file };
    const directory = await resolvePublicEditorPath(path.dirname(file));
    if (!directory) return null;
    const entry = path.join(directory, path.basename(file));
    const target = await resolvePublicEditorPath(entry);
    return target ? { entry, target } : null;
  }

  async function* sources(scope: string, root = sourceRoot) {
    let slideIds = [scope];
    if (scope === GLOBAL_SCOPE) {
      try {
        const entries = await fs.readdir(root, { withFileTypes: true });
        slideIds = entries
          .filter((entry) => entry.isDirectory() && SLIDE_ID_RE.test(entry.name))
          .map((entry) => entry.name);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
      }
    }
    for (const slideId of slideIds) {
      const entry = resolveSlideEntry(root, slideId);
      const lock = slides.entry(slideId);
      if (!entry || !lock) continue;
      const source = await withFileLock(lock, async () => {
        const file =
          root === ctx.slidesRoot && resolvePublicEditorPath
            ? await resolvePublicEditorPath(entry)
            : entry;
        return file ? readSlideSource(file) : null;
      });
      if (source !== null) yield { slideId, source };
    }
  }

  async function isAssetImported(scope: string, filename: string, file: string) {
    if (!ctx.editorActionSourceRoot) return false;
    const assetPath = scope === GLOBAL_SCOPE ? `@assets/${filename}` : `./assets/${filename}`;
    for await (const { slideId, source } of sources(scope)) {
      if (hasAssetImport(source, matchManagedAssetImport(ctx, slideId, assetPath, file))) {
        return true;
      }
    }
    for await (const { slideId, source } of sources(scope, ctx.slidesRoot)) {
      if (hasAssetImport(source, matchManagedAssetImport(ctx, slideId, assetPath, file))) {
        return true;
      }
    }
    return false;
  }

  async function removeAsset(scope: string, filename: string, file: string, entry: string) {
    if (await isAssetImported(scope, filename, file)) {
      return { status: 409, body: { error: 'The asset is still imported by a slide.' } };
    }
    try {
      await fs.unlink(entry);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { status: 404, body: { error: 'asset not found' } };
      }
      throw error;
    }
    return { status: 200, body: { ok: true } };
  }

  server.middlewares.use('/__assets', async (req, res, next) => {
    const url = new URL(req.url ?? '/', 'http://local');
    const method = req.method ?? 'GET';

    try {
      const listMatch = url.pathname.match(/^\/([^/]+)\/?$/);
      const fileMatch = url.pathname.match(/^\/([^/]+)\/([^/]+)$/);
      const usagesMatch = url.pathname.match(/^\/([^/]+)\/([^/]+)\/usages$/);

      if (usagesMatch && method === 'GET') {
        const scope = usagesMatch[1];
        const filename = decodeURIComponent(usagesMatch[2]);
        if (!validateAssetName(filename)) return json(res, 400, { error: 'invalid path' });

        const isGlobal = scope === GLOBAL_SCOPE;
        const assetPath = isGlobal ? `@assets/${filename}` : `./assets/${filename}`;

        if (!isGlobal && !SLIDE_ID_RE.test(scope)) {
          return json(res, 400, { error: 'invalid slideId' });
        }
        const file = resolveScopedAssetFile(ctx.slidesRoot, ctx.globalAssetsRoot, scope, filename);
        if (!file) return json(res, 400, { error: 'invalid path' });
        if (!(await publicAsset(file))) return json(res, 404, { error: 'asset not found' });
        const editor =
          ctx.editorActionSourceRoot && (await ctx.authorizeEditorRequest?.(req)) === true;
        const usages: Array<{ slideId: string; count: number; manual?: true }> = [];
        for await (const { slideId, source } of sources(scope, ctx.slidesRoot)) {
          const matches = matchManagedAssetImport(ctx, slideId, assetPath, file);
          if (!hasAssetImport(source, matches)) continue;
          const count = findAssetUsages(source, matches);
          const manual = !applyRevertAsset(source, matches).ok;
          usages.push({ slideId, count, ...(manual ? { manual: true } : {}) });
        }
        if (editor) {
          const pending = new Map(usages.map((usage) => [usage.slideId, usage]));
          for await (const { slideId, source } of sources(scope)) {
            const matches = matchManagedAssetImport(ctx, slideId, assetPath, file);
            const usage = pending.get(slideId);
            if (usage) {
              if (!usage.manual && !applyRevertAsset(source, matches).ok) usage.manual = true;
              pending.delete(slideId);
            } else if (hasAssetImport(source, matches)) {
              usages.push({ slideId, count: 0, manual: true });
            }
          }
          for (const usage of pending.values()) usage.manual = true;
        }
        const totalCount = usages.reduce((total, { count }) => total + count, 0);
        return json(res, 200, { usages, totalCount });
      }

      if (listMatch && method === 'GET') {
        const slideId = listMatch[1];
        const scopedDir = resolveScopedAssetsDir(ctx.slidesRoot, ctx.globalAssetsRoot, slideId);
        if (!scopedDir) return json(res, 400, { error: 'invalid slideId' });
        const directory = await (resolvePublicEditorPath?.(scopedDir) ?? scopedDir);
        if (!directory) return json(res, 200, { assets: [] });

        let entries: string[];
        try {
          entries = await fs.readdir(directory);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            return json(res, 200, { assets: [] });
          }
          throw err;
        }

        const assets: Array<{
          name: string;
          size: number;
          createdAt: number;
          mtime: number;
          mime: string;
          url: string;
          unused: boolean;
        }> = [];
        for (const name of entries) {
          if (!validateAssetName(name)) continue;
          const file = path.join(directory, name);
          const target = await (resolvePublicEditorPath?.(file) ?? file);
          if (!target) continue;
          const stat = await fs.stat(target).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
          });
          if (!stat?.isFile()) continue;
          assets.push({
            name,
            size: stat.size,
            createdAt: assetCreatedAt(stat.birthtimeMs, stat.mtimeMs),
            mtime: stat.mtimeMs,
            mime: mimeForFilename(name),
            url: `/__assets/${slideId}/${encodeURIComponent(name)}`,
            unused: true,
          });
        }
        assets.sort((a, b) => a.name.localeCompare(b.name));

        if (assets.length > 0) {
          const isGlobal = slideId === GLOBAL_SCOPE;
          const paths = assets.map((a) => (isGlobal ? `@assets/${a.name}` : `./assets/${a.name}`));
          const pathToAsset = new Map(paths.map((p, i) => [p, assets[i]]));
          for await (const { source } of sources(slideId, ctx.slidesRoot)) {
            for (const p of findReferencedAssets(source, paths)) {
              const a = pathToAsset.get(p);
              if (a) a.unused = false;
            }
          }
        }

        return json(res, 200, { assets });
      }

      if (fileMatch) {
        const slideId = fileMatch[1];
        const filename = decodeURIComponent(fileMatch[2]);
        const file = resolveScopedAssetFile(
          ctx.slidesRoot,
          ctx.globalAssetsRoot,
          slideId,
          filename,
        );
        if (!file) return json(res, 400, { error: 'invalid path' });

        if (method === 'GET') {
          try {
            const asset = await publicAsset(file);
            if (!asset) return json(res, 404, { error: 'asset not found' });
            const buf = await fs.readFile(asset.target);
            res.statusCode = 200;
            res.setHeader('content-type', mimeForFilename(filename));
            res.setHeader('cache-control', 'no-store');
            res.end(buf);
            return;
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
              return json(res, 404, { error: 'asset not found' });
            }
            throw err;
          }
        }

        if (method === 'POST') {
          const requestCheck = validateMutationRequest(req);
          if (!requestCheck.ok) {
            return json(res, requestCheck.status, { error: requestCheck.error });
          }
          const overwrite = url.searchParams.get('overwrite') === '1';
          const lenHeader = req.headers['content-length'];
          const len = typeof lenHeader === 'string' ? Number(lenHeader) : NaN;
          if (Number.isFinite(len) && len > ASSET_MAX_BYTES) {
            return json(res, 413, { error: 'file too large' });
          }

          const chunks: Buffer[] = [];
          let total = 0;
          let oversized = false;
          await new Promise<void>((resolve, reject) => {
            req.on('data', (c: Buffer) => {
              total += c.length;
              if (total > ASSET_MAX_BYTES) {
                oversized = true;
                req.destroy();
                return;
              }
              chunks.push(c);
            });
            req.on('end', () => resolve());
            req.on('error', reject);
          });
          if (oversized) return json(res, 413, { error: 'file too large' });

          const upload = async () => {
            const asset = await publicAsset(file);
            if (!asset) return json(res, 404, { error: 'asset not found' });
            if (ctx.editorActionSourceRoot && slideId !== GLOBAL_SCOPE) {
              const authoring = slides.entry(slideId);
              if (
                !authoring ||
                (await readSlideSource(authoring)) === null ||
                (await slides.readPublished(slideId)) === null
              ) {
                return json(res, 404, { error: 'slide not found' });
              }
            }
            if (!overwrite) {
              try {
                await fs.access(asset.target);
                return json(res, 409, { error: 'asset exists' });
              } catch {
                // fall through — file does not exist, OK to write
              }
            }

            await fs.mkdir(path.dirname(asset.target), { recursive: true });
            await fs.writeFile(asset.target, Buffer.concat(chunks));
            const stat = await fs.stat(asset.target);
            return json(res, 200, {
              ok: true,
              name: filename,
              size: stat.size,
              createdAt: assetCreatedAt(stat.birthtimeMs, stat.mtimeMs),
              mtime: stat.mtimeMs,
              mime: mimeForFilename(filename),
              url: `/__assets/${slideId}/${encodeURIComponent(filename)}`,
            });
          };
          return ctx.editorActionSourceRoot
            ? await withSlideLifecycleLock(ctx.slidesRoot, upload)
            : await upload();
        }

        if (method === 'PATCH') {
          const requestCheck = validateMutationRequest(req, { requireJsonBody: true });
          if (!requestCheck.ok) {
            return json(res, requestCheck.status, { error: requestCheck.error });
          }
          const body = (await readBody(req)) as { name?: unknown };
          const target = validateAssetName(body.name);
          if (!target) return json(res, 400, { error: 'invalid name' });
          const dest = resolveScopedAssetFile(
            ctx.slidesRoot,
            ctx.globalAssetsRoot,
            slideId,
            target,
          );
          if (!dest) return json(res, 400, { error: 'invalid name' });

          const renameAsset = async () => {
            const asset = await publicAsset(file);
            const destination = await publicAsset(dest);
            if (!asset || !destination) return json(res, 404, { error: 'asset not found' });
            if (target === filename) return json(res, 200, { ok: true, name: filename });
            try {
              await fs.access(destination.entry);
              return json(res, 409, { error: 'target exists' });
            } catch {
              // OK
            }

            if (await isAssetImported(slideId, filename, file)) {
              return json(res, 409, { error: 'The asset is still imported by a slide.' });
            }
            try {
              await fs.rename(asset.entry, destination.entry);
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
                return json(res, 404, { error: 'asset not found' });
              }
              throw err;
            }
            return json(res, 200, { ok: true, name: target });
          };
          return ctx.editorActionSourceRoot
            ? await withSlideLifecycleLock(ctx.slidesRoot, renameAsset)
            : await renameAsset();
        }

        if (method === 'DELETE') {
          const requestCheck = validateMutationRequest(req);
          if (!requestCheck.ok) {
            return json(res, requestCheck.status, { error: requestCheck.error });
          }
          const remove = async () => {
            const asset = await publicAsset(file);
            if (!asset) return { status: 404, body: { error: 'asset not found' } };
            return removeAsset(slideId, filename, file, asset.entry);
          };
          const result = ctx.editorActionSourceRoot
            ? await withSlideLifecycleLock(ctx.slidesRoot, remove)
            : await remove();
          return json(res, result.status, result.body);
        }
      }

      return next();
    } catch (err) {
      json(res, 500, { error: String((err as Error).message ?? err) });
    }
  });
}
