import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import fg from 'fast-glob';
import { loadConfigFromFile, normalizePath, type Plugin, type ViteDevServer } from 'vite';
import type { OpenSlideConfig } from '../config.ts';
import { SLIDE_ID_RE } from '../editing/slide-ops.ts';
import { foldersManifestPath, readManifest } from '../files/folders.ts';
import type { ResolvePublicEditorPath } from './editor-source-boundary.ts';
import { hasRecentWrite } from './recent-writes.ts';

export type { OpenSlideConfig };

export type OpenSlidePluginOptions = {
  userCwd: string;
  config: OpenSlideConfig;
  coreVersion: string;
  resolvePublicEditorPath?: ResolvePublicEditorPath;
};

const CONFIG_FILE = 'open-slide.config.ts';

const SLIDES_VMOD = 'virtual:open-slide/slides';
const CONFIG_VMOD = 'virtual:open-slide/config';
const FOLDERS_VMOD = 'virtual:open-slide/folders';

function resolved(id: string): string {
  return `\0${id}`;
}

async function findSlides(userCwd: string, slidesDir: string): Promise<string[]> {
  const abs = path.resolve(userCwd, slidesDir);
  if (!existsSync(abs)) return [];
  const hits = await fg('*/index.{tsx,jsx,ts,js}', {
    cwd: abs,
    absolute: true,
    onlyFiles: true,
  });
  return hits.sort();
}

function toId(absFile: string, slidesRoot: string): string {
  const rel = path.relative(slidesRoot, absFile);
  return rel.split(path.sep)[0];
}

const META_THEME_RE = /(?:^|[\s,{])theme\s*:\s*['"]([^'"]+)['"]/;
const META_CREATED_AT_RE = /(?:^|[\s,{])createdAt\s*:\s*['"]([^'"]+)['"]/;

type ExtractedMeta = { theme: string | null; createdAt: string | null };

function extractMeta(src: string): ExtractedMeta {
  const empty: ExtractedMeta = { theme: null, createdAt: null };
  const metaStart = src.search(/export\s+const\s+meta\b/);
  if (metaStart === -1) return empty;
  const eqIdx = src.indexOf('=', metaStart);
  if (eqIdx === -1) return empty;
  const openBrace = src.indexOf('{', eqIdx);
  if (openBrace === -1) return empty;
  let depth = 0;
  let closeBrace = -1;
  for (let i = openBrace; i < src.length; i++) {
    const ch = src[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        closeBrace = i;
        break;
      }
    }
  }
  if (closeBrace === -1) return empty;
  const body = src.slice(openBrace + 1, closeBrace);
  const themeMatch = body.match(META_THEME_RE);
  const createdAtMatch = body.match(META_CREATED_AT_RE);
  return {
    theme: themeMatch ? themeMatch[1] : null,
    createdAt: createdAtMatch ? createdAtMatch[1] : null,
  };
}

async function readSlideFile(abs: string): Promise<{ meta: ExtractedMeta; devToken: string }> {
  try {
    const bytes = await fs.readFile(abs);
    return {
      meta: extractMeta(bytes.toString('utf8')),
      devToken: createHash('sha256').update(bytes).digest('hex').slice(0, 12),
    };
  } catch {
    return { meta: { theme: null, createdAt: null }, devToken: '0' };
  }
}

function parseCreatedAtMs(iso: string | null): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

// Deduped across repeated virtual-module regenerations so dev HMR doesn't
// re-log the same ignored folder on every slide change.
const warnedInvalidSlideIds = new Set<string>();

export async function generateSlidesModule(
  files: string[],
  slidesRoot: string,
  isDev: boolean,
  bundledDev = false,
  resolvePublicEditorPath?: ResolvePublicEditorPath,
): Promise<{ code: string; ignored: string[] }> {
  const useDevUrls = isDev && !bundledDev;
  const scanned = await Promise.all(
    files.map(async (abs) => {
      const file = await (resolvePublicEditorPath?.(abs) ?? abs);
      if (!file) return null;
      const id = toId(abs, slidesRoot);
      const importPath = useDevUrls ? `@fs/${normalizePath(abs).replace(/^\/+/, '')}` : abs;
      const source =
        !isDev && process.env.VITE_BUTTONS_WORKER_EDITOR === 'true'
          ? await fs.readFile(file)
          : null;
      let meta: ExtractedMeta;
      let sourceHash = '';
      let devToken: string;
      if (source) {
        meta = extractMeta(source.toString('utf8'));
        sourceHash = createHash('sha256').update(source).digest('hex');
        devToken = sourceHash.slice(0, 12);
      } else {
        const read = await readSlideFile(file);
        meta = read.meta;
        devToken = read.devToken;
      }
      return {
        id,
        importPath,
        sourceHash,
        devToken,
        entryFile: path.basename(abs),
        theme: meta.theme,
        createdAt: parseCreatedAtMs(meta.createdAt),
      };
    }),
  );

  // Discovery globs every `slides/*/index.*`, but a slide id is used in URLs,
  // filesystem paths, and the editing routes — all guarded by SLIDE_ID_RE. Drop
  // folders with an unusable id instead of listing them as slides that then fail
  // every folder/edit action; `load` warns about each ignored folder.
  const publicEntries = scanned.filter((entry) => entry !== null);
  const entries = publicEntries.filter((e) => SLIDE_ID_RE.test(e.id));
  const ignored = publicEntries.filter((e) => !SLIDE_ID_RE.test(e.id)).map((e) => e.id);

  const ids = JSON.stringify(entries.map((e) => e.id).sort());
  const themesMap: Record<string, string> = {};
  const createdAtMap: Record<string, number> = {};
  for (const e of entries) {
    if (e.theme) themesMap[e.id] = e.theme;
    if (e.createdAt !== null) createdAtMap[e.id] = e.createdAt;
  }
  const themesJson = JSON.stringify(themesMap);
  const createdAtJson = JSON.stringify(createdAtMap);
  const importTokens = JSON.stringify(Object.fromEntries(entries.map((e) => [e.id, e.devToken])));
  const devRuntime = useDevUrls
    ? `
const slideImportTokens = ${importTokens};
if (import.meta.hot) {
  import.meta.hot.on('open-slide:slide-changed', (data) => {
    const ids = Array.isArray(data?.slideIds) ? data.slideIds : [];
    const token = Date.now();
    for (const id of ids) {
      if (Object.prototype.hasOwnProperty.call(slideImportTokens, id)) slideImportTokens[id] = token;
    }
  });
}
`
    : bundledDev
      ? `
const updatedSlides = new Map();
window.addEventListener('open-slide:bundled-slide-changed', ({ detail }) => {
  updatedSlides.set(detail.slideIds[0], detail.module);
});
`
      : '';
  const cases = entries
    .map((e) => {
      const importExpr = useDevUrls
        ? `import(/* @vite-ignore */ import.meta.env.BASE_URL + ${JSON.stringify(`${e.importPath}?t=`)} + slideImportTokens[${JSON.stringify(e.id)}])`
        : `import(${JSON.stringify(e.importPath)})`;
      return `    case ${JSON.stringify(e.id)}: return ${importExpr};`;
    })
    .join('\n');

  const code = `// virtual:open-slide/slides — generated
export const slideIds = ${ids};
export const slideThemes = ${themesJson};
export const slideCreatedAt = ${createdAtJson};
export const slideSources = ${JSON.stringify(Object.fromEntries(entries.map((entry) => [entry.id, { hash: entry.sourceHash, file: entry.entryFile }])))};
${devRuntime}

export async function loadSlide(id) {
${bundledDev ? '  if (updatedSlides.has(id)) return updatedSlides.get(id);\n' : ''}  switch (id) {
${cases}
    default: throw new Error('Slide not found: ' + id);
  }
}
`;
  return { code, ignored };
}

export function openSlidePlugin(opts: OpenSlidePluginOptions): Plugin {
  const { userCwd, config, coreVersion, resolvePublicEditorPath } = opts;
  const slidesDir = config.slidesDir ?? 'slides';
  const slidesRoot = path.resolve(userCwd, slidesDir);
  const manifestPath = foldersManifestPath(slidesRoot);

  let isDev = false;
  let bundledDev = false;
  const slideIdForEntry = (p: string): string | null => {
    const rel = path.relative(slidesRoot, p);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
    const parts = rel.split(path.sep);
    if (parts.length !== 2) return null;
    if (!/^index\.(tsx|jsx|ts|js)$/.test(parts[1])) return null;
    return parts[0];
  };
  const invalidateSlideModules = (server: ViteDevServer, file: string) => {
    const normalized = normalizePath(file);
    const modules = server.moduleGraph.getModulesByFile(normalized);
    if (modules) {
      for (const mod of modules) server.moduleGraph.invalidateModule(mod);
    }
    const slidesMod = server.moduleGraph.getModuleById(resolved(SLIDES_VMOD));
    if (slidesMod) server.moduleGraph.invalidateModule(slidesMod);
  };
  let slideChangeTimer: ReturnType<typeof setTimeout> | null = null;
  const pendingSlideChanges = new Set<string>();
  const queueSlideChanged = (server: ViteDevServer, id: string, file?: string) => {
    if (file) invalidateSlideModules(server, file);
    pendingSlideChanges.add(id);
    if (slideChangeTimer) clearTimeout(slideChangeTimer);
    slideChangeTimer = setTimeout(() => {
      slideChangeTimer = null;
      const mod = server.moduleGraph.getModuleById(resolved(SLIDES_VMOD));
      if (mod) server.moduleGraph.invalidateModule(mod);
      const slideIds = Array.from(pendingSlideChanges);
      pendingSlideChanges.clear();
      server.ws.send({
        type: 'custom',
        event: 'open-slide:slide-changed',
        data: { slideIds },
      });
    }, 100);
  };

  return {
    name: 'open-slide',
    config(_c, env) {
      isDev = env.command === 'serve';
      if (process.env.VITE_BUTTONS_WORKER_EDITOR === 'true')
        return {
          define: {
            'process.env.BABEL_8_BREAKING': 'false',
            'process.env.BABEL_TYPES_8_BREAKING': 'false',
          },
        };
    },
    configResolved(config) {
      bundledDev = isDev && Boolean(config.experimental.bundledDev);
    },
    resolveId(id) {
      if (id === SLIDES_VMOD) return resolved(SLIDES_VMOD);
      if (id === CONFIG_VMOD) return resolved(CONFIG_VMOD);
      if (id === FOLDERS_VMOD) return resolved(FOLDERS_VMOD);
      return null;
    },
    async load(id) {
      if (id === resolved(SLIDES_VMOD)) {
        const files = await findSlides(userCwd, slidesDir);
        const { code, ignored } = await generateSlidesModule(
          files,
          slidesRoot,
          isDev,
          bundledDev,
          resolvePublicEditorPath,
        );
        for (const slideId of ignored) {
          if (warnedInvalidSlideIds.has(slideId)) continue;
          warnedInvalidSlideIds.add(slideId);
          this.warn(
            `Ignoring slide folder "${slideId}": slide ids must match ${SLIDE_ID_RE} (lowercase/uppercase letters, digits, "-", "_"). Rename the folder under "${slidesDir}/" to a kebab-case id so it appears in the browser and can be moved into folders.`,
          );
        }
        return code;
      }
      if (id === resolved(CONFIG_VMOD)) {
        const userBuild = config.build ?? {};
        const buildResolved = isDev
          ? { showSlideBrowser: true, showSlideUi: true, allowHtmlDownload: true }
          : {
              showSlideBrowser: userBuild.showSlideBrowser ?? true,
              showSlideUi: userBuild.showSlideUi ?? true,
              allowHtmlDownload: userBuild.allowHtmlDownload ?? true,
            };
        const resolvedConfig = { ...config, build: buildResolved, version: coreVersion };
        return `export default ${JSON.stringify(resolvedConfig)};\n`;
      }
      if (id === resolved(FOLDERS_VMOD)) {
        const file = await (resolvePublicEditorPath?.(manifestPath) ?? manifestPath);
        const manifest = file ? await readManifest(file) : { folders: [], assignments: {} };
        return `export default ${JSON.stringify(manifest)};\n`;
      }
      return null;
    },
    transform(code, id) {
      if (!bundledDev) return;
      const slideId = slideIdForEntry(id);
      if (!slideId) return;
      return `${code}
if (import.meta.hot) {
  import.meta.hot.accept((updatedModule) => {
    if (!updatedModule) return;
    window.dispatchEvent(new CustomEvent('open-slide:bundled-slide-changed', {
      detail: { slideIds: [${JSON.stringify(slideId)}], module: updatedModule },
    }));
  });
}
`;
    },
    handleHotUpdate(ctx) {
      const slideId = slideIdForEntry(ctx.file);
      if (!slideId) return;
      if (bundledDev) return;
      // Always invalidate cached slide and virtual-manifest modules so a fresh
      // page load or headless preview never reads a stale transform from Vite.
      invalidateSlideModules(ctx.server, ctx.file);
      // A speaker-note save writes the slide file itself. The notes plugin
      // records that write so we can recognise it here and skip the
      // `slide-changed` broadcast, which would otherwise bump the dev
      // cache-bust token and remount the slide canvas. Genuine source edits
      // are never recorded, so they keep full HMR behaviour.
      if (hasRecentWrite(ctx.file)) return [];
      queueSlideChanged(ctx.server, slideId, ctx.file);
      return [];
    },
    configureServer(server) {
      const isSlideEntry = (p: string) => slideIdForEntry(p) !== null;

      // Headless gallery capture (`/__documents`) and direct deck visits after an
      // out-of-band file write (e.g. container `docker cp`) must never read a
      // stale `virtual:open-slide/slides` token map.
      const basePrefix =
        server.config.base && server.config.base !== '/'
          ? `/${server.config.base.replace(/^\/+|\/+$/g, '')}`
          : '';
      server.middlewares.use((req, _res, next) => {
        if (!bundledDev) {
          const rawPath = req.url?.split('?', 1)[0] ?? '';
          const pathname =
            basePrefix && (rawPath === basePrefix || rawPath.startsWith(`${basePrefix}/`))
              ? rawPath.slice(basePrefix.length) || '/'
              : rawPath;
          if (pathname === '/__documents' || pathname.startsWith('/s/')) {
            const mod = server.moduleGraph.getModuleById(resolved(SLIDES_VMOD));
            if (mod) server.moduleGraph.invalidateModule(mod);
          }
        }
        next();
      });

      let reloadTimer: ReturnType<typeof setTimeout> | null = null;
      const reload = () => {
        if (reloadTimer) clearTimeout(reloadTimer);
        reloadTimer = setTimeout(() => {
          reloadTimer = null;
          const mod = server.moduleGraph.getModuleById(resolved(SLIDES_VMOD));
          if (mod) server.moduleGraph.invalidateModule(mod);
          server.ws.send({ type: 'full-reload' });
        }, 150);
      };
      // Vite's `root` is the core app dir, so chokidar doesn't watch the
      // user's slides folder by default. Add it explicitly — and pass the
      // directory itself, since Vite sets `disableGlobbing: true` and would
      // otherwise treat a glob pattern as a literal path.
      if (existsSync(slidesRoot)) server.watcher.add(slidesRoot);
      server.watcher.on('add', (p) => {
        // Slides the dev server scaffolds itself already invalidated the
        // module before answering; a reload here would race the client's own
        // navigation into the new slide.
        if (isSlideEntry(p) && !hasRecentWrite(p)) reload();
      });
      server.watcher.on('change', (p) => {
        if (bundledDev) return;
        const slideId = slideIdForEntry(p);
        if (!slideId) return;
        invalidateSlideModules(server, p);
        if (!hasRecentWrite(p)) queueSlideChanged(server, slideId, p);
      });
      server.watcher.on('unlink', (p) => {
        // A rename the dev server made itself is announced to clients, which
        // navigate to the new id; a reload would land them on the old one.
        if (isSlideEntry(p) && !hasRecentWrite(p)) reload();
      });

      let foldersTimer: ReturnType<typeof setTimeout> | null = null;
      const invalidateFolders = () => {
        if (foldersTimer) clearTimeout(foldersTimer);
        foldersTimer = setTimeout(() => {
          foldersTimer = null;
          const mod = server.moduleGraph.getModuleById(resolved(FOLDERS_VMOD));
          if (mod) server.moduleGraph.invalidateModule(mod);
        }, 100);
      };
      server.watcher.add(manifestPath);
      server.watcher.on('change', (p) => {
        if (p === manifestPath) invalidateFolders();
      });
      server.watcher.on('add', (p) => {
        if (p === manifestPath) invalidateFolders();
      });
      server.watcher.on('unlink', (p) => {
        if (p === manifestPath) invalidateFolders();
      });
    },
  };
}

export function invalidateSlidesModule(server: ViteDevServer): void {
  const mod = server.moduleGraph.getModuleById(resolved(SLIDES_VMOD));
  if (mod) server.moduleGraph.invalidateModule(mod);
}

export async function loadUserConfig(userCwd: string): Promise<OpenSlideConfig> {
  const file = path.join(userCwd, CONFIG_FILE);
  if (!existsSync(file)) return {};
  const loaded = await loadConfigFromFile(
    { command: 'serve', mode: 'development' },
    file,
    userCwd,
    'silent',
  );
  return (loaded?.config ?? {}) as OpenSlideConfig;
}
