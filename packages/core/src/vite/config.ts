import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fg from 'fast-glob';
import { type InlineConfig, normalizePath } from 'vite';
import {
  EDITOR_ACTION_SOCKET_PATH,
  type EditorActionRelay,
} from '../app/lib/editor-action-protocol.ts';
import type { EditorRequestAuthorizer } from '../http/request-guard.ts';
import { CACHE_DIR_ENV, isManagedCore } from '../supervision.ts';
import { apiPlugin } from './api-plugin.ts';
import { contentDigestPlugin } from './content-digest-plugin.ts';
import { currentPlugin } from './current-plugin.ts';
import { designPlugin } from './design-plugin.ts';
import { editorAuthorizationPlugin } from './editor-authorization-plugin.ts';
import { editorSourceBoundary } from './editor-source-boundary.ts';
import { FS_DENY } from './fs-deny.ts';
import { locTagsPlugin } from './loc-tags-plugin.ts';
import { notesPlugin } from './notes-plugin.ts';
import { loadUserConfig, type OpenSlideConfig, openSlidePlugin } from './open-slide-plugin.ts';
import { publishedPreviewsPlugin } from './published-previews-plugin.ts';
import { serverInfoPlugin } from './server-info-plugin.ts';
import { themesPlugin } from './themes-plugin.ts';

function findPackageRoot(fromFile: string): string {
  let dir = path.dirname(fromFile);
  while (dir !== path.dirname(dir)) {
    if (existsSync(path.join(dir, 'package.json'))) return dir;
    dir = path.dirname(dir);
  }
  throw new Error(`Could not find package.json walking up from ${fromFile}`);
}

const PKG_ROOT = findPackageRoot(fileURLToPath(import.meta.url));
const APP_ROOT = path.join(PKG_ROOT, 'src', 'app');

function readCoreVersion(): string {
  try {
    const raw = readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8');
    return (JSON.parse(raw) as { version?: string }).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

const CORE_VERSION = readCoreVersion();

// styles.css pulls webfonts from core's own dependencies. Their real paths sit
// outside the app root — and, under pnpm or in a workspace, outside the user's
// project too — so Vite's fs guard would refuse to serve them.
const RUNTIME_ASSET_ROOTS = resolveRuntimeAssetRoots();
const BUILD_MANIFEST_FILE = 'open-slide-manifest.json';

function resolveRuntimeAssetRoots(): string[] {
  const require = createRequire(import.meta.url);
  const roots: string[] = [];
  for (const pkg of ['@fontsource-variable/geist']) {
    try {
      roots.push(path.dirname(require.resolve(`${pkg}/package.json`)));
    } catch {}
  }
  return roots;
}

export type CreateViteConfigOptions = {
  userCwd: string;
  config?: OpenSlideConfig;
  mode?: 'serve' | 'build';
  bundledDev?: boolean;
  editorActionBroadcasts?: boolean;
  editorActionSourceDir?: string;
  /**
   * The host must authorize editor sessions on socket upgrade and scope the relay
   * to the same deck and workspace. This callback can deliver unpublished edits.
   */
  editorActionRelay?: EditorActionRelay;
  /**
   * Verify the host session's editor privileges before accessing saved source.
   * Without authorization, split-source mode serves the published view and refuses edits.
   */
  authorizeEditorRequest?: EditorRequestAuthorizer;
};

export async function createViteConfig(opts: CreateViteConfigOptions): Promise<InlineConfig> {
  const userCwd = path.resolve(opts.userCwd);
  const config = opts.config ?? (await loadUserConfig(userCwd));
  const slidesDir = config.slidesDir ?? 'slides';
  const themesDir = config.themesDir ?? 'themes';
  const assetsDir = config.assetsDir ?? 'assets';
  const slidesAbs = path.resolve(userCwd, slidesDir);
  const slidesPattern = fg.convertPathToPattern(slidesAbs);
  const themesAbs = path.resolve(userCwd, themesDir);
  const assetsAbs = path.resolve(userCwd, assetsDir);
  const bundledDev = opts.mode === 'serve' && opts.bundledDev === true;
  const editorActionBroadcasts = opts.mode === 'serve' && opts.editorActionBroadcasts === true;
  const editorActionSourceDir = editorActionBroadcasts ? opts.editorActionSourceDir : undefined;
  const protectedSource =
    opts.editorActionSourceDir && path.resolve(userCwd, opts.editorActionSourceDir);
  const sourceBoundary = protectedSource ? editorSourceBoundary(protectedSource) : undefined;
  sourceBoundary?.requireSeparateDirectory(slidesAbs, 'Vite output');
  sourceBoundary?.requireSeparateDirectory(assetsAbs, 'public assets');
  sourceBoundary?.requireSeparateDirectory(themesAbs, 'public themes');
  const resolvePublicEditorPath = sourceBoundary?.resolvePublicPath;
  const authoringDeny =
    sourceBoundary?.directories.map((directory) => `${fg.convertPathToPattern(directory)}/**`) ??
    [];
  const editorActionRelay = editorActionBroadcasts ? opts.editorActionRelay : undefined;
  const slideEntry = new RegExp(
    `^${normalizePath(slidesAbs).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/[^/]+/index\\.[jt]sx?$`,
  );

  return {
    // A managed host addresses every tab from the server root.
    base: isManagedCore() ? '/' : (config.base ?? '/'),
    root: APP_ROOT,
    publicDir: sourceBoundary ? false : undefined,
    configFile: false,
    envDir: userCwd,
    experimental: { bundledDev },
    define: {
      'import.meta.env.VITE_OPEN_SLIDE_EDITOR_ACTION_SOCKET': JSON.stringify(
        editorActionRelay ? EDITOR_ACTION_SOCKET_PATH : '',
      ),
      'import.meta.env.VITE_OPEN_SLIDE_EDITOR_ACTION_EDITOR_ONLY': JSON.stringify(
        Boolean(editorActionRelay && editorActionSourceDir),
      ),
    },
    plugins: [
      // First, so its middleware sees every response the other plugins send.
      contentDigestPlugin(),
      publishedPreviewsPlugin(path.join(slidesAbs, '.documents'), resolvePublicEditorPath),
      locTagsPlugin({ userCwd, slidesDir, editorActionBroadcasts }),
      // Slide entries have their own HMR boundary because they export both pages and metadata.
      react(bundledDev ? { exclude: [/\/node_modules\//, slideEntry] } : undefined),
      tailwindcss(),
      openSlidePlugin({ userCwd, config, coreVersion: CORE_VERSION, resolvePublicEditorPath }),
      themesPlugin({ userCwd, config, resolvePublicEditorPath }),
      ...(editorActionSourceDir ? [editorAuthorizationPlugin(opts.authorizeEditorRequest)] : []),
      designPlugin({ userCwd, slidesDir, editorActionSourceDir, resolvePublicEditorPath }),
      apiPlugin({
        userCwd,
        slidesDir,
        assetsDir,
        coreVersion: CORE_VERSION,
        agentEnabled: config.agent?.enabled ?? true,
        editorActionBroadcasts,
        editorActionSourceDir,
        editorActionRelay,
        authorizeEditorRequest: opts.authorizeEditorRequest,
        resolvePublicEditorPath,
      }),
      notesPlugin({
        userCwd,
        slidesDir,
        editorActionBroadcasts,
        editorActionSourceDir,
        editorActionRelay,
        authorizeEditorRequest: opts.authorizeEditorRequest,
        resolvePublicEditorPath,
      }),
      currentPlugin({ userCwd, slidesDir }),
      serverInfoPlugin({ userCwd }),
    ],
    // The default cache sits inside core's package, which a bundling host ships read-only.
    cacheDir: process.env[CACHE_DIR_ENV] || undefined,
    resolve: {
      alias: [
        { find: '@', replacement: APP_ROOT },
        { find: '@assets', replacement: assetsAbs },
        // Slides may sit in a workspace with no install or another core version
        // than the one serving them, so always hand them the running core.
        { find: /^@open-slide\/core$/, replacement: path.join(PKG_ROOT, 'dist', 'index.js') },
        {
          find: /^@open-slide\/core\/locale$/,
          replacement: path.join(PKG_ROOT, 'dist', 'locale', 'index.js'),
        },
      ],
      // A workspace that still declares its own react (e.g. scaffolded before
      // v2) would otherwise load two copies — core's and the workspace's —
      // which crashes the production bundle with React error #525.
      dedupe: ['react', 'react-dom'],
    },
    optimizeDeps: {
      // Every app file is an entry, not just main.tsx. Installed, core's app source sits in
      // node_modules, and Vite's scanner never crawls a bare import that resolves there
      // (`@/components/...`). Deps reached only that way were found once the browser asked
      // for them: Vite answered 504 Outdated Optimize Dep and reloaded the page. Slides are
      // entries too, since they load through a virtual module the scanner skips.
      // App patterns are relative to root (APP_ROOT), so its own path needs no escaping.
      // Exclusions are per tree: a relative one does not reach the slides outside root.
      entries: [
        '**/*.{ts,tsx}',
        '!**/*.{test,spec}.{ts,tsx}',
        '!**/*.d.ts',
        `${slidesPattern}/**/*.{ts,tsx,js,jsx}`,
        `!${slidesPattern}/**/*.{test,spec}.{ts,tsx,js,jsx}`,
        `!${slidesPattern}/**/*.d.ts`,
      ],
      include: [
        'react',
        'react-dom',
        'react-dom/client',
        'next-themes',
        'react-router-dom',
        '@base-ui/react',
        // @base-ui/utils reaches for the CommonJS use-sync-external-store shim
        // (React 17 fallback). Left un-optimized, its named `useSyncExternalStore`
        // export fails ESM interop in the browser — pre-bundle it to fix that.
        // (@base-ui/utils itself has no "." export, so we can't list it here.)
        'use-sync-external-store/shim',
        'use-sync-external-store/shim/with-selector',
        'lucide-react',
        'clsx',
        'tailwind-merge',
        'class-variance-authority',
        'emoji-picker-react',
      ],
      // The app source ships inside node_modules/@open-slide/core/src/app, so
      // Vite's dep scanner traverses it as if it were a third-party dep and
      // tries to bundle our virtual imports. Mark them external.
      rolldownOptions: {
        plugins: [
          {
            name: 'open-slide:virtual-externals',
            resolveId(id) {
              return id.startsWith('virtual:open-slide/') ? { id, external: true } : null;
            },
          },
        ],
      },
    },
    server: {
      port: config.port ?? 5173,
      ...(config.allowedHosts !== undefined ? { allowedHosts: config.allowedHosts } : {}),
      fs: {
        allow: [APP_ROOT, ...RUNTIME_ASSET_ROOTS, userCwd, slidesAbs, themesAbs, assetsAbs],
        deny: [...FS_DENY, ...authoringDeny],
      },
    },
    build: {
      outDir: path.resolve(userCwd, 'dist'),
      emptyOutDir: true,
      // Not Vite's default `.vite/manifest.json`: hosts that reject dotfiles would drop it.
      manifest: BUILD_MANIFEST_FILE,
    },
  };
}
