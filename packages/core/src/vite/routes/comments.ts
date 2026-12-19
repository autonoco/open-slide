import fs from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import type { ViteDevServer } from 'vite';
import {
  b64urlEncode,
  buildMarker,
  type CommentPayload,
  findInsertion,
  newCommentId,
  offsetToLine,
  parseCommentPage,
  parseCommentRect,
  parseMarkers,
  removeMarker,
  resolveTargets,
  updateMarkerNote,
} from '../../editing/comments.ts';
import { validateMutationRequest } from '../../http/request-guard.ts';
import { withFileLock } from '../file-lock.ts';
import { slideSource } from '../slide-source.ts';
import { type ApiContext, json, readBody, readSlideSource } from './context.ts';

// GET    /__comments        list markers for ?slideId=…
// POST   /__comments/add    add marker { slideId, line, column?, text, hint?, rect?, page? }
// PUT    /__comments/:id    replace note { slideId, text }
// DELETE /__comments/:id    remove marker

type AddCommentBody = {
  slideId?: string;
  line?: number;
  column?: number;
  text?: string;
  hint?: string;
  rect?: unknown;
  page?: unknown;
  baseRevision?: string;
};

export function registerCommentRoutes(server: ViteDevServer, ctx: ApiContext): void {
  const slides = slideSource(
    ctx.slidesRoot,
    ctx.editorActionSourceRoot,
    ctx.resolvePublicEditorPath,
  );
  const editComment = (
    res: ServerResponse,
    requestedId: string,
    edit: (slideId: string, file: string, source: string) => Promise<void>,
  ) =>
    slides.withCurrentSlide(
      requestedId,
      (slideId, file) =>
        withFileLock(file, async () => {
          if (ctx.editorActionSourceRoot && (await slides.hasRetired(slideId))) {
            return json(res, 404, { error: 'slide not found' });
          }
          const source = await readSlideSource(file);
          if (source === null) return json(res, 404, { error: 'slide not found' });
          return edit(slideId, file, source);
        }),
      (status) =>
        json(res, status, {
          error:
            status === 404
              ? 'slide not found'
              : 'The slide was replaced. Reopen it to edit comments.',
        }),
    );

  server.middlewares.use('/__comments', async (req, res, next) => {
    const url = new URL(req.url ?? '/', 'http://local');
    const method = req.method ?? 'GET';

    try {
      if (method === 'GET' && url.pathname === '/') {
        const slideId = url.searchParams.get('slideId') ?? '';
        const file = slides.entry(slideId);
        if (!file) return json(res, 400, { error: 'invalid slideId' });
        const editor =
          ctx.editorActionSourceRoot && (await ctx.authorizeEditorRequest?.(req)) === true;
        const source = editor ? await readSlideSource(file) : await slides.readPublished(slideId);
        if (source === null) return json(res, 404, { error: 'slide not found' });
        const markers = parseMarkers(source);
        if (!editor || !markers.length) {
          return json(res, 200, { comments: resolveTargets(source, markers) });
        }

        const compiled = await slides.readPublished(slideId);
        const targetRevision = compiled === null ? undefined : slides.revision(slideId, compiled);
        const compiledMarkers =
          compiled === null ? [] : resolveTargets(compiled, parseMarkers(compiled));
        const targets = new Map(compiledMarkers.map((marker) => [marker.id, marker.target]));
        const comments = markers.map((marker) => ({
          ...marker,
          target: targets.get(marker.id) ?? null,
          targetRevision,
        }));
        return json(res, 200, { comments });
      }

      if (method === 'POST' && url.pathname === '/add') {
        const requestCheck = validateMutationRequest(req, { requireJsonBody: true });
        if (!requestCheck.ok) {
          return json(res, requestCheck.status, { error: requestCheck.error });
        }
        const body = (await readBody(req)) as AddCommentBody;
        const requestedId = body.slideId ?? '';
        if (!slides.entry(requestedId)) return json(res, 400, { error: 'invalid slideId' });
        const { line, text } = body;
        if (!line || line < 1) return json(res, 400, { error: 'invalid line' });
        if (!text || typeof text !== 'string') {
          return json(res, 400, { error: 'missing text' });
        }

        return await editComment(res, requestedId, async (slideId, file, source) => {
          if (
            ctx.editorActionSourceRoot &&
            body.baseRevision !== slides.revision(slideId, source)
          ) {
            return json(res, 409, {
              error: await slides.staleChangeMessage(server, slideId, source, body.baseRevision),
            });
          }
          const plan = findInsertion(source, line, body.column);
          if (!plan) {
            return json(res, 422, {
              error:
                'could not find a JSX container around line ' +
                `${line}. Try clicking a different element.`,
            });
          }

          const id = newCommentId();
          const ts = new Date().toISOString();
          const payload: CommentPayload = {
            note: text,
            hint: body.hint,
            rect: parseCommentRect(body.rect),
            page: parseCommentPage(body.page),
          };
          const encoded = b64urlEncode(JSON.stringify(payload));
          const marker = buildMarker(plan, id, ts, encoded);

          const next = source.slice(0, plan.offset) + marker + source.slice(plan.offset);
          await fs.writeFile(file, next, 'utf8');
          const publication = await slides.publishForResponse(server, slideId, next);
          const markerLine = offsetToLine(next, plan.offset + 1);
          return json(res, 200, { id, line: markerLine, ...publication });
        });
      }

      if (method === 'PUT' && url.pathname.startsWith('/')) {
        const requestCheck = validateMutationRequest(req, { requireJsonBody: true });
        if (!requestCheck.ok) {
          return json(res, requestCheck.status, { error: requestCheck.error });
        }
        const id = url.pathname.slice(1);
        if (!/^c-[a-f0-9]+$/.test(id)) return json(res, 400, { error: 'invalid id' });
        const body = (await readBody(req)) as { slideId?: string; text?: string };
        const { text, slideId: requestedId = '' } = body;
        if (!slides.entry(requestedId)) return json(res, 400, { error: 'invalid slideId' });
        if (!text || typeof text !== 'string') {
          return json(res, 400, { error: 'missing text' });
        }
        return await editComment(res, requestedId, async (slideId, file, source) => {
          const next = updateMarkerNote(source, id, text);
          if (next === null) return json(res, 404, { error: 'marker not found' });
          await fs.writeFile(file, next, 'utf8');
          const publication = await slides.publishForResponse(server, slideId, next);
          return json(res, 200, { ok: true, ...publication });
        });
      }

      if (method === 'DELETE' && url.pathname.startsWith('/')) {
        const requestCheck = validateMutationRequest(req);
        if (!requestCheck.ok) {
          return json(res, requestCheck.status, { error: requestCheck.error });
        }
        const id = url.pathname.slice(1);
        if (!/^c-[a-f0-9]+$/.test(id)) return json(res, 400, { error: 'invalid id' });
        const requestedId = url.searchParams.get('slideId') ?? '';
        if (!slides.entry(requestedId)) return json(res, 400, { error: 'invalid slideId' });

        return await editComment(res, requestedId, async (slideId, file, source) => {
          const next = removeMarker(source, id);
          if (next === null) return json(res, 404, { error: 'marker not found' });
          await fs.writeFile(file, next, 'utf8');
          const publication = await slides.publishForResponse(server, slideId, next);
          return json(res, 200, { ok: true, ...publication });
        });
      }

      next();
    } catch (err) {
      json(res, 500, { error: String((err as Error).message ?? err) });
    }
  });
}
