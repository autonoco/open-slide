import type { Logger } from 'vite';
import { replaceSlideSource } from './slide-source.ts';

export type SourceUpdate = { before: string; after: string };

export async function saveAssetRevert(
  file: string,
  saved: SourceUpdate,
  served: SourceUpdate,
  logger: Logger,
  publish?: (source: string) => Promise<boolean>,
) {
  const changed = saved.before !== saved.after;
  if (changed) await replaceSlideSource(file, saved.after, logger);
  if (publish && served.before !== served.after && !(await publish(served.after))) {
    return {
      ok: false as const,
      changed,
      published: false as const,
      error:
        'The asset revert is saved but could not be published. Retry before deleting the file.',
    };
  }
  return { ok: true as const, changed };
}
