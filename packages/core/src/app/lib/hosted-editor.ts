export const hasHostedEditor = import.meta.env.VITE_BUTTONS_HOSTED === 'true';
export const hasWorkerEditor = import.meta.env.VITE_BUTTONS_WORKER_EDITOR === 'true';

export function switchHostedEditor(editing: boolean): boolean {
  if (hasWorkerEditor) return false;
  const url = new URL(window.location.href);
  if (!(import.meta.env.PROD && hasHostedEditor) && url.searchParams.get('edit') !== '1')
    return false;
  if (editing) url.searchParams.set('edit', '1');
  else url.searchParams.delete('edit');
  window.location.assign(url.href);
  return true;
}

/**
 * Assets are listed and changed by the dev server's /__assets routes. A published
 * hosted build has none, but its live editor does, so it can still offer the page.
 */
export const canOpenAssets =
  import.meta.env.DEV || (import.meta.env.PROD && hasHostedEditor && !hasWorkerEditor);

/** From a published hosted build, opens the assets page in the live editor. */
export function openHostedAssets(): boolean {
  if (import.meta.env.DEV || !canOpenAssets) return false;
  // Already asked for the live editor: never loop if the host answered with the published copy.
  if (new URL(window.location.href).searchParams.get('edit') === '1') return false;
  const url = new URL(
    `${import.meta.env.BASE_URL.replace(/\/$/, '')}/assets`,
    window.location.href,
  );
  url.searchParams.set('edit', '1');
  window.location.assign(url.href);
  return true;
}
