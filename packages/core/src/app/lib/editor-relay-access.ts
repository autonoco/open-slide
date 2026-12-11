import { EDITOR_ACTION_ACCESS_PATH } from './editor-action-protocol';

const RETRY_DELAYS_MS = [0, 200, 400];
const RETRYABLE_STATUS = new Set([502, 503, 504]);

function waitForRetry(delay: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, delay);
    signal.addEventListener('abort', finish, { once: true });
  });
}

export async function requestEditorRelayAccess(signal: AbortSignal): Promise<boolean> {
  for (const delay of RETRY_DELAYS_MS) {
    if (delay) await waitForRetry(delay, signal);
    if (signal.aborted) return false;
    const response = await fetch(EDITOR_ACTION_ACCESS_PATH, {
      cache: 'no-store',
      redirect: 'manual',
      signal,
    }).catch(() => undefined);
    if (signal.aborted) return false;
    if (response?.status === 204) return true;
    if (response && !RETRYABLE_STATUS.has(response.status)) return false;
  }
  return false;
}
