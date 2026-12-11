import type { Connect, Plugin } from 'vite';
import { EDITOR_ACTION_ACCESS_PATH } from '../app/lib/editor-action-protocol.ts';
import type { EditorRequestAuthorizer } from '../http/request-guard.ts';
import { json } from './routes/context.ts';

const editorRoutes = [
  '/__assets',
  '/__comments',
  '/__design',
  '/__edit',
  '/__folders',
  '/__notes',
  '/__slides',
];
const readMethods = new Set(['GET', 'HEAD', 'OPTIONS']);

export function editorAuthorizationPlugin(authorize?: EditorRequestAuthorizer): Plugin {
  return {
    name: 'open-slide:editor-authorization',
    apply: 'serve',
    configureServer(server) {
      const requireEditor: Connect.NextHandleFunction = async (req, res, next) => {
        try {
          if ((await authorize?.(req)) === true) return next();
          return json(res, 403, { error: 'Editor access required.' });
        } catch (error) {
          return next(error);
        }
      };
      for (const route of editorRoutes) {
        server.middlewares.use(route, (req, res, next) => {
          res.setHeader('Cache-Control', 'private, no-store');
          if (readMethods.has(req.method ?? 'GET')) return next();
          return requireEditor(req, res, next);
        });
      }
      server.middlewares.use(EDITOR_ACTION_ACCESS_PATH, (req, res, next) => {
        const url = new URL(req.url ?? '/', 'http://local');
        if (req.method !== 'GET' || url.pathname !== '/') return next();
        res.setHeader('Cache-Control', 'private, no-store');
        return requireEditor(req, res, (error) => {
          if (error) return next(error);
          res.statusCode = 204;
          res.end();
        });
      });
    },
  };
}
