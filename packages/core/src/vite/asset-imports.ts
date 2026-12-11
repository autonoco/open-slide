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
  const name = specifier.slice((global ? '@assets/' : './assets/').length).split(/[?#]/, 1)[0];
  if (!name || path.isAbsolute(name) || name.includes('\\')) return null;
  const file = path.resolve(root, name);
  if (!file.startsWith(root + path.sep)) return null;
  return statSync(file, { throwIfNoEntry: false })?.isFile() ? file : null;
}

export function matchManagedAssetImport(
  ctx: ApiContext,
  slideId: string,
  assetPath: string,
  file: string,
) {
  return (specifier: string) => {
    const resolved = resolveManagedAssetImport(ctx, slideId, specifier);
    return resolved ? resolved === file : specifier.split(/[?#]/, 1)[0] === assetPath;
  };
}
