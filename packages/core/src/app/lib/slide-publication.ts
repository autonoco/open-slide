import { toast } from 'sonner';
import type { SlidePublicationResult } from './editor-action-protocol';

const notices = new Map<string, SlidePublicationResult>();

export function offerSlidePublication(
  slideId: string,
  message: string,
  result: SlidePublicationResult,
) {
  if (result.published === undefined) return;
  const previous = notices.get(slideId);
  if ((previous?.publicationOrder ?? 0) >= result.publicationOrder) return;
  notices.set(slideId, result);

  const id = `slide-publication:${slideId}`;
  if (result.published) {
    if (previous?.published === false) toast.dismiss(id);
    return;
  }
  const { publicationRevision } = result;
  const stillPending = () => notices.get(slideId) === result;
  const show = () =>
    toast.warning(message, {
      id,
      duration: Infinity,
      action: {
        label: 'Retry publication',
        onClick: async (event) => {
          event.preventDefault();
          if (!stillPending()) return;
          try {
            const res = await fetch(`/__slides/${encodeURIComponent(slideId)}/publish`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ revision: publicationRevision }),
            });
            if (res.status === 404 || res.status === 409) {
              if (!stillPending()) return;
              notices.set(slideId, { published: true, publicationOrder: result.publicationOrder });
              toast.warning(
                'That saved revision has changed. Reopen the slide for the latest version.',
                { id, action: undefined, duration: 8000 },
              );
              return;
            }
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const body = (await res.json().catch(() => ({}))) as SlidePublicationResult;
            const publicationOrder = body.publicationOrder;
            if (publicationOrder === undefined) {
              if (!stillPending()) return;
            } else if (publicationOrder <= (notices.get(slideId)?.publicationOrder ?? 0)) {
              return;
            }
            notices.set(slideId, {
              published: true,
              publicationOrder: publicationOrder ?? result.publicationOrder,
            });
            toast.success('Slide published.', { id, action: undefined, duration: 4000 });
          } catch {
            if (stillPending()) show();
          }
        },
      },
    });
  show();
}
