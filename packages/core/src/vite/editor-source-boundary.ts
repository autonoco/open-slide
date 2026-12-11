import { lstatSync, realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

export type ResolvePublicEditorPath = (file: string) => Promise<string | null>;

function canonicalPath(file: string): string {
  try {
    return realpathSync.native(file);
  } catch (error) {
    const parent = path.dirname(file);
    if (
      parent === file ||
      (error as NodeJS.ErrnoException).code !== 'ENOENT' ||
      lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()
    ) {
      throw error;
    }
    return path.join(canonicalPath(parent), path.basename(file));
  }
}

function containsPath(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function editorSourceBoundary(root: string) {
  const directories = [...new Set([root, canonicalPath(root)])];
  const contains = (file: string) => directories.some((directory) => containsPath(directory, file));

  function requireSeparateDirectory(publicRoot: string, label: string): void {
    if (
      [publicRoot, canonicalPath(publicRoot)].some((dir) =>
        directories.some((source) => containsPath(source, dir) || containsPath(dir, source)),
      )
    ) {
      throw new Error(`Lazy editor source and ${label} must use non-overlapping directories.`);
    }
  }

  const resolvePublicPath: ResolvePublicEditorPath = async (file) => {
    if (contains(file)) return null;
    try {
      const resolved = await fs.realpath(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return canonicalPath(file);
        throw error;
      });
      return contains(resolved) ? null : resolved;
    } catch (error) {
      if (['ENOENT', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) return null;
      throw error;
    }
  };

  return { directories, requireSeparateDirectory, resolvePublicPath };
}
