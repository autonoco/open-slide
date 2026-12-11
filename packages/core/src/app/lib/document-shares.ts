import { hasHostedEditor } from './hosted-editor';

/**
 * Document shares on a hosted build. The host answers /__buttons/document-shares/* on the app's own
 * origin for a signed-in member, for this app's documents only. Anywhere else (local dev, a share
 * viewer, a self-hosted build) the routes are absent and the toolbar keeps its plain copy menu.
 */
export const canShareDocuments = hasHostedEditor;

export type ShareAudience = 'workspace' | 'members' | 'emails' | 'public';
export type GeneralAccess = 'restricted' | 'workspace' | 'public';

export type ShareGuest =
  | { email: string; invitation: 'pending' }
  | { email: string; invitation: 'sent'; sent_at: string }
  | { email: string; invitation: 'failed'; error: string; failed_at: string };

export interface DocumentShare {
  id: string;
  document_id: string;
  audience: ShareAudience;
  members: string[];
  guests: ShareGuest[];
  created_at: string;
  url: string;
}

export class ShareRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ShareRequestError';
  }
}

async function call<T>(operation: 'list' | 'create' | 'revoke', body: object): Promise<T> {
  const response = await fetch(`/__buttons/document-shares/${operation}`, {
    method: 'POST',
    credentials: 'same-origin',
    // A signed-out request is sent to sign in; that is no answer for the panel.
    redirect: 'manual',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = (await response.json().catch(() => null)) as
    | (T & { error?: { message?: string } })
    | null;
  if (!response.ok || !data)
    throw new ShareRequestError(
      response.status,
      data?.error?.message ?? `Sharing is unavailable (${response.status})`,
    );
  return data;
}

export async function listShares(documentId: string): Promise<DocumentShare[]> {
  const { shares } = await call<{ shares?: DocumentShare[] }>('list', { document_id: documentId });
  if (!Array.isArray(shares)) throw new ShareRequestError(502, 'Sharing is unavailable');
  return shares;
}

export async function createShare(
  documentId: string,
  audience: Exclude<ShareAudience, 'members'>,
  emails?: string[],
): Promise<DocumentShare> {
  const { share } = await call<{ share: DocumentShare }>('create', {
    document_id: documentId,
    audience,
    ...(emails ? { emails } : {}),
  });
  return share;
}

export async function revokeShare(shareId: string): Promise<void> {
  await call('revoke', { share_id: shareId });
}

/** Revokes every one of these links, not stopping at a failure; throws the first failure after. */
export async function revokeShares(shares: readonly DocumentShare[]): Promise<void> {
  const results = await Promise.allSettled(shares.map((share) => revokeShare(share.id)));
  const failed = results.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
}

/** Who reaches the deck without being added by name: anyone, the workspace, or nobody else. */
export function generalAccess(shares: readonly DocumentShare[]): GeneralAccess {
  if (shares.some((share) => share.audience === 'public')) return 'public';
  if (shares.some((share) => share.audience === 'workspace')) return 'workspace';
  return 'restricted';
}

/** The newest live link for the deck's general access, if it has one. */
export function generalShare(shares: readonly DocumentShare[]): DocumentShare | null {
  const access = generalAccess(shares);
  if (access === 'restricted') return null;
  return (
    shares
      .filter((share) => share.audience === access)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))[0] ?? null
  );
}

/** The other general links a change of access takes back. */
export function sharesReplacedBy(
  shares: readonly DocumentShare[],
  next: GeneralAccess,
): DocumentShare[] {
  return shares.filter(
    (share) =>
      (share.audience === 'workspace' || share.audience === 'public') && share.audience !== next,
  );
}

/**
 * The guest links, one per share. A guest link may name several guests (the assistant can make
 * one for a group); there is no per-guest revoke, so removing access takes back the whole link.
 */
export function guestLinks(shares: readonly DocumentShare[]): DocumentShare[] {
  return shares.filter((share) => share.audience === 'emails' && share.guests.length > 0);
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
export const isEmail = (value: string) => value.length <= 254 && EMAIL_RE.test(value);
