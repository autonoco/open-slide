import { useCallback, useEffect, useState } from 'react';
import type { SlidePublicationResult } from '../editor-action-protocol';
import { hasWorkerEditor } from '../hosted-editor';
import { offerSlidePublication } from '../slide-publication';

export type CommentRect = { x: number; y: number; w: number; h: number };

export type SlideComment = {
  id: string;
  line: number;
  ts: string;
  note: string;
  hint?: string;
  rect?: CommentRect;
  page?: number;
  target?: { line: number; column: number } | null;
  targetRevision?: string;
};

export type AddCommentInput = {
  line: number;
  column: number;
  text: string;
  rect?: CommentRect;
  page?: number;
  baseRevision?: string;
};

type ListResponse = { comments: SlideComment[] };

export function useComments(slideId: string) {
  const [comments, setComments] = useState<SlideComment[]>([]);
  const [error, setError] = useState<string | null>(null);

  const refetch = useCallback(async () => {
    if (!slideId || hasWorkerEditor) return;
    try {
      const res = await fetch(`/__comments?slideId=${encodeURIComponent(slideId)}`);
      if (!res.ok) {
        setError(`GET /__comments → ${res.status}`);
        return;
      }
      const data = (await res.json()) as ListResponse;
      setComments(data.comments);
      setError(null);
    } catch (e) {
      setError(String((e as Error).message ?? e));
    }
  }, [slideId]);

  const finishSave = useCallback(
    async (res: Response, request: string) => {
      const body = (await res.json().catch(() => ({}))) as SlidePublicationResult & {
        error?: string;
      };
      if (!res.ok) throw new Error(body.error ?? `${request} → ${res.status}`);
      offerSlidePublication(slideId, 'Comment changes saved. Publication is pending.', body);
      await refetch();
    },
    [slideId, refetch],
  );

  const add = useCallback(
    async (input: AddCommentInput) => {
      const res = await fetch('/__comments/add', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ slideId, ...input }),
      });
      await finishSave(res, 'POST /__comments/add');
    },
    [slideId, finishSave],
  );

  const update = useCallback(
    async (id: string, text: string) => {
      const res = await fetch(`/__comments/${id}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ slideId, text }),
      });
      await finishSave(res, `PUT /__comments/${id}`);
    },
    [slideId, finishSave],
  );

  const remove = useCallback(
    async (id: string) => {
      const res = await fetch(`/__comments/${id}?slideId=${encodeURIComponent(slideId)}`, {
        method: 'DELETE',
      });
      await finishSave(res, `DELETE /__comments/${id}`);
    },
    [slideId, finishSave],
  );

  useEffect(() => {
    refetch();
  }, [refetch]);

  useEffect(() => {
    if (!import.meta.hot) return;
    const handler = () => refetch();
    import.meta.hot.on('vite:afterUpdate', handler);
    window.addEventListener('open-slide:bundled-slide-changed', handler);
    return () => {
      import.meta.hot?.off('vite:afterUpdate', handler);
      window.removeEventListener('open-slide:bundled-slide-changed', handler);
    };
  }, [refetch]);

  return { comments, error, add, update, remove };
}
