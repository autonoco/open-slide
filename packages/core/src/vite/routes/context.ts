import { lstatSync, realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import path from 'node:path';
import type { Connect } from 'vite';
import type { EditorActionRelay } from '../../app/lib/editor-action-protocol.ts';
import { foldersManifestPath } from '../../files/folders.ts';
import type { EditorRequestAuthorizer } from '../../http/request-guard.ts';

export type ApiContext = {
  userCwd: string;
  slidesDir: string;
  slidesRoot: string;
  globalAssetsRoot: string;
  manifestPath: string;
  coreVersion: string;
  agentEnabled: boolean;
  editorActionBroadcasts: boolean;
  editorActionSourceRoot?: string;
  editorActionRelay?: EditorActionRelay;
  authorizeEditorRequest?: EditorRequestAuthorizer;
};

export type ApiPluginOptions = {
  userCwd: string;
  slidesDir?: string;
  assetsDir?: string;
  coreVersion: string;
  agentEnabled: boolean;
  editorActionBroadcasts?: boolean;
  editorActionSourceDir?: string;
  editorActionRelay?: EditorActionRelay;
  authorizeEditorRequest?: EditorRequestAuthorizer;
};

export function canonicalDirectory(directory: string): string {
  try {
    return realpathSync.native(directory);
  } catch (error) {
    const parent = path.dirname(directory);
    if (
      parent === directory ||
      (error as NodeJS.ErrnoException).code !== 'ENOENT' ||
      lstatSync(directory, { throwIfNoEntry: false })?.isSymbolicLink()
    ) {
      throw error;
    }
    return path.join(canonicalDirectory(parent), path.basename(directory));
  }
}

function containsDirectory(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function requireSeparateEditorDirectory(
  editorSourceRoot: string,
  publicRoot: string,
  label: string,
): void {
  const authoring = canonicalDirectory(editorSourceRoot);
  const published = canonicalDirectory(publicRoot);
  if (
    containsDirectory(editorSourceRoot, publicRoot) ||
    containsDirectory(publicRoot, editorSourceRoot) ||
    containsDirectory(authoring, published) ||
    containsDirectory(published, authoring)
  ) {
    throw new Error(`Lazy editor source and ${label} must use non-overlapping directories.`);
  }
}

export function makeContext(opts: ApiPluginOptions): ApiContext {
  const userCwd = opts.userCwd;
  const slidesDir = opts.slidesDir ?? 'slides';
  const assetsDir = opts.assetsDir ?? 'assets';
  const slidesRoot = path.resolve(userCwd, slidesDir);
  const globalAssetsRoot = path.resolve(userCwd, assetsDir);
  const manifestPath = foldersManifestPath(slidesRoot);
  const editorActionSourceRoot = opts.editorActionSourceDir
    ? path.resolve(userCwd, opts.editorActionSourceDir)
    : undefined;
  if (editorActionSourceRoot) {
    requireSeparateEditorDirectory(editorActionSourceRoot, slidesRoot, 'Vite output');
    requireSeparateEditorDirectory(editorActionSourceRoot, globalAssetsRoot, 'public assets');
  }
  return {
    userCwd,
    slidesDir,
    slidesRoot,
    globalAssetsRoot,
    manifestPath,
    coreVersion: opts.coreVersion,
    agentEnabled: opts.agentEnabled && !editorActionSourceRoot,
    editorActionBroadcasts: opts.editorActionBroadcasts ?? false,
    editorActionSourceRoot,
    editorActionRelay: opts.editorActionRelay,
    authorizeEditorRequest: opts.authorizeEditorRequest,
  };
}

export class BodyTooLargeError extends Error {
  constructor() {
    super('request body too large');
    this.name = 'BodyTooLargeError';
  }
}

export async function readBody(
  req: Connect.IncomingMessage,
  limit = Number.POSITIVE_INFINITY,
): Promise<unknown> {
  return await new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        req.destroy();
        reject(new BodyTooLargeError());
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

export function json(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
}

export async function readSlideSource(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}
