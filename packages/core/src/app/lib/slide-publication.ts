import { toast } from 'sonner';
import type { SlidePublicationResult } from './editor-action-protocol';

export function offerSlidePublication(
  slideId: string,
  message: string,
  result: SlidePublicationResult,
) {
  if (result.published !== false) return;
  const { publicationRevision } = result;
  const id = `slide-publication:${slideId}`;
  toast.warning(message, {
    id,
    duration: Infinity,
    action: {
      label: 'Retry publication',
      onClick: async () => {
        try {
          const res = await fetch(`/__slides/${encodeURIComponent(slideId)}/publish`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ revision: publicationRevision }),
          });
          if (res.status === 404 || res.status === 409) {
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
          toast.success('Slide published.', { id, duration: 4000 });
        } catch {
          offerSlidePublication(slideId, message, result);
        }
      },
    },
  });
}
