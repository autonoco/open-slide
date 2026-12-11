import { AsyncLocalStorage } from 'node:async_hooks';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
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

await mkdir(authoringSource, { recursive: true });
await cp(authoringSource, servedSlides, { recursive: true });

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
    configureServer(server) {
      server.middlewares.use((request, _response, next) => {
        const member = request.headers['x-buttons-member'];
        // The app has no public port. The registry strips the incoming header and
        // supplies this value from the authorized hosted-app session.
        actor.run(typeof member === 'string' && member.length > 0 ? member : undefined, next);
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
