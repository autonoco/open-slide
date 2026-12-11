import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type DocumentShare,
  generalAccess,
  generalShare,
  guestLinks,
  isEmail,
  revokeShares,
  sharesReplacedBy,
} from './document-shares.ts';

const share = (
  id: string,
  audience: DocumentShare['audience'],
  extra: Partial<DocumentShare> = {},
) =>
  ({
    id,
    document_id: 'deck',
    audience,
    members: [],
    guests: [],
    created_at: `2026-12-10T00:00:0${id.length}Z`,
    url: `https://app.example/d/${id}`,
    ...extra,
  }) satisfies DocumentShare;

afterEach(() => vi.unstubAllGlobals());

describe('document shares', () => {
  it('reads general access from the widest live link', () => {
    expect(generalAccess([])).toBe('restricted');
    expect(generalAccess([share('a', 'emails')])).toBe('restricted');
    expect(generalAccess([share('a', 'workspace')])).toBe('workspace');
    expect(generalAccess([share('a', 'workspace'), share('b', 'public')])).toBe('public');
  });

  it('copies the newest link of that access', () => {
    expect(generalShare([share('a', 'emails')])).toBeNull();
    expect(generalShare([share('a', 'workspace'), share('bb', 'workspace')])?.id).toBe('bb');
  });

  it('takes back only the other general links', () => {
    const all = [share('a', 'workspace'), share('b', 'public'), share('c', 'emails')];
    expect(sharesReplacedBy(all, 'public').map((s) => s.id)).toEqual(['a']);
    expect(sharesReplacedBy(all, 'restricted').map((s) => s.id)).toEqual(['a', 'b']);
  });

  it('lists each guest link once, with every guest it names', () => {
    const group = share('a', 'emails', {
      guests: [
        { email: 'one@x.test', invitation: 'pending' },
        { email: 'two@x.test', invitation: 'sent', sent_at: 'now' },
      ],
    });
    expect(guestLinks([group, share('b', 'workspace'), share('c', 'emails')])).toEqual([group]);
  });

  it('tries every revoke, then reports the first failure', async () => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const { share_id } = JSON.parse(String(init.body)) as { share_id: string };
      asked.push(share_id);
      return share_id === 'a'
        ? Response.json({ error: { message: 'no' } }, { status: 503 })
        : Response.json({ ok: true });
    });
    await expect(revokeShares([share('a', 'workspace'), share('b', 'public')])).rejects.toThrow(
      'no',
    );
    expect(asked.sort()).toEqual(['a', 'b']);
  });

  it('accepts only an address', () => {
    expect(isEmail('guest@outside.test')).toBe(true);
    expect(isEmail('guest')).toBe(false);
    expect(isEmail('a b@c.d')).toBe(false);
  });
});
