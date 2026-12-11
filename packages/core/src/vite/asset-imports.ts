import { statSync } from 'node:fs';
import path from 'node:path';
import { GLOBAL_SCOPE, resolveScopedAssetsDir } from '../files/assets.ts';
import type { ApiContext } from './routes/context.ts';

export function resolveManagedAssetImport(ctx: ApiContext, slideId: string, specifier: string) {
  const global = specifier.startsWith('@assets/');
  if (!global && !specifier.startsWith('./assets/')) return null;
  const root = resolveScopedAssetsDir(
    ctx.slidesRoot,
    ctx.globalAssetsRoot,
    global ? GLOBAL_SCOPE : slideId,
  );
  if (!root) return null;
  const name = specifier.slice((global ? '@assets/' : './assets/').length);
  const withoutQuery = name.split('?', 1)[0];
  for (const candidate of new Set([withoutQuery, withoutQuery.split('#', 1)[0]])) {
    if (!candidate || path.isAbsolute(candidate) || candidate.includes('\\')) continue;
    const file = path.resolve(root, candidate);
    if (!file.startsWith(root + path.sep)) continue;
    if (statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
  }
  return null;
}

export function matchManagedAssetImport(
  ctx: ApiContext,
  slideId: string,
  assetPath: string,
  file: string,
) {
  return (specifier: string) => {
    if (specifier === assetPath || specifier.startsWith(`${assetPath}?`)) return true;
    if (!specifier.startsWith(`${assetPath}#`)) return false;
    const resolved = resolveManagedAssetImport(ctx, slideId, specifier);
    return resolved === null || resolved === file;
  };
}
