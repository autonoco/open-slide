import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createViteConfig } from '@open-slide/core/vite';

const coreRequire = createRequire(import.meta.resolve('@open-slide/core/vite'));
const { createServer } = await import(pathToFileURL(coreRequire.resolve('vite')).href);

const deck = process.env.OPEN_SLIDE_EDITOR_RELAY_DECK;
if (!deck || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(deck)) {
  throw new Error('An approved OPEN_SLIDE_EDITOR_RELAY_DECK is required');
}

const workspace = process.cwd();
const authoringSource = path.join(workspace, 'slides');
const servedSlides = await mkdtemp(path.join(tmpdir(), 'open-slide-canary-'));
const actor = new AsyncLocalStorage();

const deckDirectory = path.join(authoringSource, deck);
const authorFile = path.join(deckDirectory, 'index.tsx');
const compiledFile = path.join(servedSlides, deck, 'index.tsx');
await mkdir(deckDirectory, { recursive: true });
try {
  await writeFile(
    authorFile,
    await readFile(new URL('./hosted-editor-canary-deck.tsx', import.meta.url)),
    { flag: 'wx' },
  );
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
}
await cp(authoringSource, servedSlides, { recursive: true });

const consoleHtml = (
  await readFile(new URL('./hosted-editor-console.html', import.meta.url), 'utf8')
).replaceAll('__CANARY_DECK__', deck);
let slideTransforms = 0;

const config = await createViteConfig({
  userCwd: workspace,
  config: { slidesDir: servedSlides },
  mode: 'serve',
  bundledDev: true,
  editorActionBroadcasts: true,
  editorActionSourceDir: authoringSource,
  authorizeEditorRequest: () => typeof actor.getStore() === 'string',
  editorActionRelay: async (update, signal) => {
    const member = actor.getStore();
    if (typeof member !== 'string' || update.slideId !== deck) {
      throw new Error('This edit is outside the canary relay');
    }
    const response = await fetch('http://workspace.internal/editor-actions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member, update }),
      redirect: 'error',
      signal,
    });
    if (response.status !== 204) {
      throw new Error(`Workspace editor relay returned HTTP ${response.status}`);
    }
  },
});
config.plugins = [
  {
    name: 'buttons-host-editor-identity',
    enforce: 'pre',
    transform(_source, id) {
      if (id.split('?')[0] === compiledFile) slideTransforms++;
    },
    transformIndexHtml: {
      order: 'post',
      async handler(html, context) {
        if (!context.bundle) return;
        const entry = context.bundle['assets/index.js'];
        const source = 'src="/assets/index.js"';
        if (entry?.type !== 'chunk' || !html.includes(source)) {
          throw new Error('Expected the bundled editor entry in Vite output');
        }
        const bytes = Buffer.from(entry.code);
        const digest = createHash('sha256').update(bytes).digest();
        const asset = `/assets/qa-editor-${digest.toString('hex')}.js`;
        const result = await fetch(`http://workspace.internal${asset}`, {
          method: 'PUT',
          body: bytes,
          redirect: 'error',
          signal: AbortSignal.timeout(30000),
        });
        if (result.status !== 204) {
          throw new Error(`Editor bundle upload returned HTTP ${result.status}`);
        }
        return html.replace(
          source,
          `integrity="sha256-${digest.toString('base64')}" src="${asset}"`,
        );
      },
    },
    configureServer(server) {
      server.middlewares.use((request, _response, next) => {
        const member = request.headers['x-buttons-member'];
        // The app has no public port. The registry strips the incoming header and
        // supplies this value from the authorized hosted-app session.
        actor.run(typeof member === 'string' && member.length > 0 ? member : undefined, next);
      });
      server.middlewares.use(async (request, response, next) => {
        const url = new URL(request.url ?? '/', 'http://localhost');
        if (url.pathname !== '/__actions' && url.pathname !== '/__actions/metrics') return next();
        response.setHeader('Cache-Control', 'private, no-store');
        if (!actor.getStore() || request.method !== 'GET') {
          response.statusCode = actor.getStore() ? 405 : 403;
          return response.end();
        }
        if (url.pathname === '/__actions') {
          response.setHeader('Content-Type', 'text/html; charset=utf-8');
          return response.end(consoleHtml);
        }
        try {
          const [saved, compiled] = await Promise.all([
            readFile(authorFile),
            readFile(compiledFile),
          ]);
          response.setHeader('Content-Type', 'application/json');
          return response.end(
            JSON.stringify({ slideTransforms, pendingBuild: !saved.equals(compiled) }),
          );
        } catch (error) {
          next(error);
        }
      });
    },
  },
  ...(config.plugins ?? []),
];
config.server = { ...config.server, host: '0.0.0.0', port: 8080, strictPort: true };

const server = await createServer(config);
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, async () => {
    await server.close();
    await rm(servedSlides, { recursive: true, force: true });
  });
}
await server.listen();
