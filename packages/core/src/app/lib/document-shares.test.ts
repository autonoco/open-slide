import { describe, expect, it } from 'vitest';
import {
  type DocumentShare,
  generalAccess,
  generalShare,
  guestRows,
  isEmail,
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

  it('lists each guest with the share it came from', () => {
    const guests = guestRows([
      share('a', 'emails', {
        guests: [
          { email: 'one@x.test', invitation: 'pending' },
          { email: 'two@x.test', invitation: 'sent', sent_at: 'now' },
        ],
      }),
      share('b', 'workspace'),
    ]);
    expect(guests.map((row) => [row.share.id, row.guest.email])).toEqual([
      ['a', 'one@x.test'],
      ['a', 'two@x.test'],
    ]);
  });

  it('accepts only an address', () => {
    expect(isEmail('guest@outside.test')).toBe(true);
    expect(isEmail('guest')).toBe(false);
    expect(isEmail('a b@c.d')).toBe(false);
  });
});
