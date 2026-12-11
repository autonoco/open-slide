import { AppWindow, Building2, Code, Copy, Globe, Link2, Lock, X } from 'lucide-react';
import { type FormEvent, type ReactNode, useCallback, useEffect, useState } from 'react';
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
  guestRows,
  isEmail,
  listShares,
  revokeShare,
  type ShareGuest,
  sharesReplacedBy,
} from '@/lib/document-shares';
import { format, useLocale } from '@/lib/use-locale';

export type DocumentSharesState =
  | { status: 'unavailable' }
  | { status: 'loading' }
  | { status: 'ready'; shares: DocumentShare[] };

/**
 * The deck's live links, when the host offers sharing to this viewer. `unavailable` is every other
 * case (no host routes, a share viewer, signed out): the toolbar then keeps its copy menu.
 */
export function useDocumentShares(documentId: string) {
  const [state, setState] = useState<DocumentSharesState>(
    canShareDocuments ? { status: 'loading' } : { status: 'unavailable' },
  );
  const refresh = useCallback(async () => {
    if (!canShareDocuments) return;
    try {
      const shares = await listShares(documentId);
      setState({ status: 'ready', shares });
    } catch {
      setState({ status: 'unavailable' });
    }
  }, [documentId]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  return { state, refresh };
}

interface SharePanelProps {
  documentId: string;
  shares: DocumentShare[] | null;
  refresh: () => Promise<void>;
  trigger: ReactNode;
  triggerLabel: string;
  copy: (text: string, successMessage: string) => Promise<void>;
  onCopyEmbedLink: () => void;
  onCopyEmbedCode: () => void;
}

const ACCESS_ICON: Record<GeneralAccess, ReactNode> = {
  restricted: <Lock />,
  workspace: <Building2 />,
  public: <Globe />,
};

export function SharePanel({
  documentId,
  shares,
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
  const guests = guestRows(shares ?? []);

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
      for (const share of sharesReplacedBy(shares, next)) await revokeShare(share.id);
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
            disabled={busy || !shares}
          />
          <Button type="submit" variant="outline" disabled={busy || !shares}>
            {t.slide.shareAdd}
          </Button>
        </form>
        {error && (
          <p role="alert" className="mt-1.5 text-[12px] text-destructive">
            {error}
          </p>
        )}

        {guests.length > 0 && (
          <ul className="mt-2 flex flex-col">
            {guests.map(({ share, guest }) => (
              <li key={`${share.id}:${guest.email}`} className="flex items-center gap-2 py-1.5">
                <Avatar size="sm">
                  <AvatarFallback>{guest.email.slice(0, 1).toUpperCase()}</AvatarFallback>
                </Avatar>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px]">{guest.email}</div>
                  <div className="text-[12px] text-muted-foreground">{guestStatus(guest)}</div>
                </div>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t.slide.shareCopyGuestLink}
                  title={t.slide.shareCopyGuestLink}
                  onClick={() =>
                    void copy(
                      share.url,
                      format(t.slide.toastGuestLinkCopied, { email: guest.email }),
                    )
                  }
                >
                  <Copy />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t.slide.shareRemoveGuest}
                  title={t.slide.shareRemoveGuest}
                  disabled={busy}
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
              disabled={busy || !shares}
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
