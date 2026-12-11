import { toast } from 'sonner';

export function offerSlidePublication(slideId: string, message: string) {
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
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          toast.success('Slide published.', { id, duration: 4000 });
        } catch {
          offerSlidePublication(slideId, message);
        }
      },
    },
  });
}
