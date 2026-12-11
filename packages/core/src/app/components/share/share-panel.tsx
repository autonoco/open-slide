import { AppWindow, Building2, Code, Copy, Globe, Link2, Lock, X } from 'lucide-react';
import { type FormEvent, type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Button, buttonVariants } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from '@/components/ui/popover';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Separator } from '@/components/ui/separator';
import {
  canShareDocuments,
  createShare,
  type DocumentShare,
  type GeneralAccess,
  generalAccess,
  generalShare,
  guestLinks,
  isEmail,
  listShares,
  revokeShare,
  revokeShares,
  type ShareGuest,
  sharesReplacedBy,
} from '@/lib/document-shares';
import { format, useLocale } from '@/lib/use-locale';

export type DocumentSharesState =
  | { status: 'unavailable' }
  | { status: 'loading' }
  /** `refreshError`: the last list failed after one succeeded; `shares` may be out of date. */
  | { status: 'ready'; shares: DocumentShare[]; refreshError: string | null };

/**
 * The deck's live links, when the host offers sharing to this viewer. `unavailable` is every other
 * case (no host routes, a share viewer, signed out): the toolbar then keeps its copy menu.
 *
 * The slide route stays mounted across decks, so every answer is kept with the deck it was asked
 * for and shown only while that deck is open, and an answer a newer list has overtaken is dropped.
 */
export function useDocumentShares(documentId: string) {
  const [stored, setStored] = useState<{ documentId: string; state: DocumentSharesState } | null>(
    null,
  );
  const openDocument = useRef(documentId);
  openDocument.current = documentId;
  const latest = useRef(0);
  const refresh = useCallback(async () => {
    if (!canShareDocuments || openDocument.current !== documentId) return;
    const request = ++latest.current;
    const current = () => request === latest.current && openDocument.current === documentId;
    try {
      const shares = await listShares(documentId);
      if (current())
        setStored({ documentId, state: { status: 'ready', shares, refreshError: null } });
    } catch (err) {
      if (!current()) return;
      // Once the panel has shown this deck's links, a failed list keeps them and says so, so the
      // member can see what may have changed and try again; only a first failure hides the panel.
      setStored((before) =>
        before?.documentId === documentId && before.state.status === 'ready'
          ? { documentId, state: { ...before.state, refreshError: (err as Error).message } }
          : { documentId, state: { status: 'unavailable' } },
      );
    }
  }, [documentId]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  const state: DocumentSharesState = !canShareDocuments
    ? { status: 'unavailable' }
    : stored?.documentId === documentId
      ? stored.state
      : { status: 'loading' };
  return { state, refresh };
}

interface SharePanelProps {
  documentId: string;
  shares: DocumentShare[] | null;
  /** The last refresh failed; `shares` may be out of date, so changes wait for a good list. */
  refreshError: string | null;
  refresh: () => Promise<void>;
  trigger: ReactNode;
  triggerLabel: string;
  copy: (text: string, successMessage: string) => Promise<void>;
  onCopyEmbedLink: () => void;
  onCopyEmbedCode: () => void;
}

const ACCESS_ICON: Record<GeneralAccess, ReactNode> = {
  // The avatar does not size icons; 14px matches the icons in Button.
  restricted: <Lock className="size-3.5" />,
  workspace: <Building2 className="size-3.5" />,
  public: <Globe className="size-3.5" />,
};

export function SharePanel({
  documentId,
  shares,
  refreshError,
  refresh,
  trigger,
  triggerLabel,
  copy,
  onCopyEmbedLink,
  onCopyEmbedCode,
}: SharePanelProps) {
  const t = useLocale();
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const access = generalAccess(shares ?? []);
  const link = generalShare(shares ?? []);
  const guests = guestLinks(shares ?? []);
  // General links a change of access was meant to take back but did not (a revoke failed).
  const leftovers = sharesReplacedBy(shares ?? [], access);
  const editable = !!shares && !refreshError && !busy;

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      await refresh();
      setBusy(false);
    }
  };

  const addGuest = (event: FormEvent) => {
    event.preventDefault();
    const address = email.trim().toLowerCase();
    if (!isEmail(address)) {
      setError(t.slide.shareInvalidEmail);
      return;
    }
    void run(async () => {
      const share = await createShare(documentId, 'emails', [address]);
      setEmail('');
      await copy(share.url, format(t.slide.toastGuestLinkCopied, { email: address }));
    });
  };

  const changeAccess = (next: GeneralAccess) => {
    if (next === access || !shares) return;
    void run(async () => {
      if (next !== 'restricted') await createShare(documentId, next);
      // Take back what is live now, not what the panel last saw, and try every one.
      await revokeShares(sharesReplacedBy(await listShares(documentId), next));
    });
  };

  const accessLabels: Record<GeneralAccess, string> = {
    restricted: t.slide.shareAccessRestricted,
    workspace: t.slide.shareAccessWorkspace,
    public: t.slide.shareAccessPublic,
  };
  const accessHints: Record<GeneralAccess, string> = {
    restricted: t.slide.shareAccessRestrictedHint,
    workspace: t.slide.shareAccessWorkspaceHint,
    public: t.slide.shareAccessPublicHint,
  };
  const guestStatus = (guest: ShareGuest) =>
    guest.invitation === 'sent'
      ? t.slide.shareGuestSent
      : guest.invitation === 'pending'
        ? t.slide.shareGuestPending
        : t.slide.shareGuestFailed;

  return (
    <Popover onOpenChange={(open) => (open ? void refresh() : setError(null))}>
      <PopoverTrigger
        type="button"
        aria-label={triggerLabel}
        title={triggerLabel}
        className={buttonVariants({ variant: 'ghost', size: 'icon-sm' })}
      >
        {trigger}
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80">
        <PopoverHeader>
          <PopoverTitle>{t.slide.share}</PopoverTitle>
          <PopoverDescription>{t.slide.shareDescription}</PopoverDescription>
        </PopoverHeader>

        <form className="mt-3 flex gap-1.5" onSubmit={addGuest} noValidate>
          <Input
            type="email"
            value={email}
            onChange={(event) => {
              setEmail(event.target.value);
              setError(null);
            }}
            placeholder={t.slide.shareEmailPlaceholder}
            aria-label={t.slide.shareEmailPlaceholder}
            disabled={!editable}
          />
          <Button type="submit" variant="outline" disabled={!editable}>
            {t.slide.shareAdd}
          </Button>
        </form>
        {error && (
          <p role="alert" className="mt-1.5 text-[12px] text-destructive">
            {error}
          </p>
        )}
        {refreshError && (
          <div className="mt-1.5 flex items-center justify-between gap-2">
            <p role="alert" className="text-[12px] text-destructive">
              {refreshError}
            </p>
            <Button variant="outline" size="sm" disabled={busy} onClick={() => void refresh()}>
              {t.common.tryAgain}
            </Button>
          </div>
        )}

        {guests.length > 0 && (
          <ul className="mt-2 flex flex-col">
            {guests.map((share) => (
              <li key={share.id} className="flex items-start gap-2 py-1.5">
                <Avatar size="sm">
                  <AvatarFallback>
                    {share.guests[0]?.email.slice(0, 1).toUpperCase()}
                  </AvatarFallback>
                </Avatar>
                <ul className="min-w-0 flex-1">
                  {share.guests.map((guest) => (
                    <li key={guest.email}>
                      <div className="truncate text-[13px]">{guest.email}</div>
                      <div className="text-[12px] text-muted-foreground">{guestStatus(guest)}</div>
                    </li>
                  ))}
                </ul>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t.slide.shareCopyGuestLink}
                  title={t.slide.shareCopyGuestLink}
                  onClick={() =>
                    void copy(
                      share.url,
                      format(t.slide.toastGuestLinkCopied, {
                        email: share.guests.map((guest) => guest.email).join(', '),
                      }),
                    )
                  }
                >
                  <Copy />
                </Button>
                {/* Removes this link, so every guest on it loses access. */}
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t.slide.shareRemoveGuest}
                  title={t.slide.shareRemoveGuest}
                  disabled={!editable}
                  onClick={() => void run(() => revokeShare(share.id))}
                >
                  <X />
                </Button>
              </li>
            ))}
          </ul>
        )}

        <Separator className="my-3" />

        <div className="flex items-start gap-2">
          <Avatar size="sm">
            <AvatarFallback>{ACCESS_ICON[access]}</AvatarFallback>
          </Avatar>
          <div className="min-w-0 flex-1">
            <Select
              items={accessLabels}
              value={access}
              onValueChange={(next) => changeAccess(next as GeneralAccess)}
              disabled={!editable}
            >
              <SelectTrigger size="sm" aria-label={t.slide.shareAccess}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="start">
                <SelectItem value="restricted">{accessLabels.restricted}</SelectItem>
                <SelectItem value="workspace">{accessLabels.workspace}</SelectItem>
                <SelectItem value="public">{accessLabels.public}</SelectItem>
              </SelectContent>
            </Select>
            <p className="mt-1 text-[12px] text-muted-foreground">{accessHints[access]}</p>
            {leftovers.length > 0 && (
              <div className="mt-1.5 flex items-center justify-between gap-2">
                <p className="text-[12px] text-destructive">{t.slide.shareOlderLinkLive}</p>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!editable}
                  onClick={() => void run(() => revokeShares(leftovers))}
                >
                  {t.slide.shareRemoveOlderLink}
                </Button>
              </div>
            )}
          </div>
        </div>

        <Separator className="my-3" />

        <div className="flex items-center justify-between">
          <DropdownMenu>
            <DropdownMenuTrigger className={buttonVariants({ variant: 'ghost', size: 'sm' })}>
              <Code />
              {t.slide.shareEmbed}
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="min-w-[200px]">
              <DropdownMenuGroup>
                <DropdownMenuItem onClick={onCopyEmbedLink}>
                  <AppWindow />
                  {t.slide.copyEmbedLink}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={onCopyEmbedCode}>
                  <Code />
                  {t.slide.copyEmbedCode}
                </DropdownMenuItem>
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          {link && (
            <Button
              disabled={busy}
              onClick={() => void copy(link.url, t.slide.toastCopyLinkSuccess)}
            >
              <Link2 />
              {t.slide.copyLink}
            </Button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
