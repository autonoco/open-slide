import { toast } from 'sonner';
import type { SlidePublicationResult } from './editor-action-protocol';

const pendingRevisions = new Map<string, string>();

export function offerSlidePublication(
  slideId: string,
  message: string,
  result: SlidePublicationResult,
) {
  const id = `slide-publication:${slideId}`;
  if (result.published === true) {
    if (pendingRevisions.delete(slideId)) toast.dismiss(id);
    return;
  }
  if (result.published !== false) return;
  const { publicationRevision } = result;
  pendingRevisions.set(slideId, publicationRevision);
  toast.warning(message, {
    id,
    duration: Infinity,
    action: {
      label: 'Retry publication',
      onClick: async () => {
        if (pendingRevisions.get(slideId) !== publicationRevision) return;
        try {
          const res = await fetch(`/__slides/${encodeURIComponent(slideId)}/publish`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ revision: publicationRevision }),
          });
          if (pendingRevisions.get(slideId) !== publicationRevision) return;
          if (res.status === 404 || res.status === 409) {
            pendingRevisions.delete(slideId);
            toast.warning(
              'That saved revision has changed. Reopen the slide for the latest version.',
              {
                id,
                duration: 8000,
              },
            );
            return;
          }
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          pendingRevisions.delete(slideId);
          toast.success('Slide published.', { id, duration: 4000 });
        } catch {
          if (pendingRevisions.get(slideId) === publicationRevision) {
            offerSlidePublication(slideId, message, result);
          }
        }
      },
    },
  });
}
