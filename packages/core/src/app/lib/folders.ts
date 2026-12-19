import buildManifest from 'virtual:open-slide/folders';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import type { SlidePublicationResult } from './editor-action-protocol';
import type { Folder, FolderIcon, FoldersManifest } from './sdk';
import { offerSlidePublication } from './slide-publication';

const EMPTY: FoldersManifest = { folders: [], assignments: {} };

async function getManifest(): Promise<FoldersManifest> {
  // In dev the manifest is mutable: read live from the plugin endpoint so
  // edits made in the sidebar reflect immediately. In a static build there
  // is no server, so fall back to the bundled snapshot from the virtual
  // module (populated at build time from slides/.folders.json).
  if (import.meta.env.DEV) {
    const res = await fetch('/__folders');
    if (!res.ok) throw new Error(`GET /__folders ${res.status}`);
    const raw = (await res.json()) as Partial<FoldersManifest>;
    return {
      folders: raw.folders ?? [],
      assignments: raw.assignments ?? {},
    };
  }
  return {
    folders: buildManifest.folders ?? [],
    assignments: buildManifest.assignments ?? {},
  };
}

async function send(method: string, path: string, body?: unknown): Promise<Response> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const res = await fetch(path, init);
  if (!res.ok) throw new Error(`${method} ${path} ${res.status}`);
  return res;
}

async function request(method: string, path: string, body?: unknown): Promise<void> {
  await send(method, path, body);
}

async function requestJson<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await send(method, path, body);
  return (await res.json()) as T;
}

function isFolderIcon(value: unknown): value is FolderIcon {
  if (!value || typeof value !== 'object') return false;
  const icon = value as { type?: unknown; value?: unknown };
  return (icon.type === 'emoji' || icon.type === 'color') && typeof icon.value === 'string';
}

function asFolder(value: unknown): Folder {
  const folder = value as Partial<Folder> | null;
  if (
    !folder ||
    typeof folder.id !== 'string' ||
    typeof folder.name !== 'string' ||
    !isFolderIcon(folder.icon)
  ) {
    throw new Error('malformed folder response');
  }
  return folder as Folder;
}

async function patchSlideName(slideId: string, name: string): Promise<void> {
  const reply = await requestJson<SlidePublicationResult>('PATCH', `/__slides/${slideId}`, {
    name,
  });
  offerSlidePublication(slideId, 'Title saved. Publication is pending.', reply);
}

async function duplicateSlideReq(slideId: string, newId?: string): Promise<string> {
  const body = await requestJson<{ slideId?: unknown; folderAssignmentFailed?: boolean }>(
    'POST',
    `/__slides/${slideId}/duplicate`,
    newId === undefined ? undefined : { newId },
  );
  if (typeof body.slideId !== 'string') throw new Error('duplicate response missing slideId');
  if (body.folderAssignmentFailed) {
    toast.warning(`Created ${body.slideId} without its folder. Move it from All slides.`);
  }
  return body.slideId;
}

type RetryableRetirement = {
  slideId: string;
  retirementRevision: string;
  kind: 'cleanup' | 'deletion';
};
type Retirement =
  | RetryableRetirement
  | { slideId: string; retirementRevision?: string; kind: 'unavailable' };

const retirementReads = new Set<Set<string>>();
const retirementRetries = new Set<string>();
const retirementNotices = new Map<string, RetryableRetirement>();
let startedRetirementRead = 0;
let appliedRetirementRead = 0;

function retirementKey(slideId: string, revision: string) {
  return `retirement:${slideId}:${revision}`;
}

function invalidateRetirementReads(slideId: string, revision: string) {
  for (const stale of retirementReads) {
    stale.add(retirementKey(slideId, revision));
    stale.add(retirementKey(slideId, 'unavailable'));
  }
}

function dismissRetirementNotice(
  slideId: string,
  revision: string,
  kind: RetryableRetirement['kind'],
) {
  const visible = retirementNotices.get(slideId);
  if (visible?.retirementRevision === revision && visible.kind === kind) {
    retirementNotices.delete(slideId);
  }
  toast.dismiss(`${retirementKey(slideId, revision)}:${kind}`);
}

async function showPendingRetirements() {
  const stale = new Set<string>();
  const read = ++startedRetirementRead;
  retirementReads.add(stale);
  try {
    const { retirements } = await requestJson<{ retirements: Retirement[] }>(
      'GET',
      '/__slides/retirements',
    );
    if (read < appliedRetirementRead) return;
    const listedSlides = new Set(retirements.map(({ slideId }) => slideId));
    appliedRetirementRead = read;
    for (const { slideId, retirementRevision, kind } of retirementNotices.values()) {
      if (!listedSlides.has(slideId) && !stale.has(retirementKey(slideId, retirementRevision))) {
        invalidateRetirementReads(slideId, retirementRevision);
        dismissRetirementNotice(slideId, retirementRevision, kind);
      }
    }
    for (const retirement of retirements) {
      const key = retirementKey(retirement.slideId, retirement.retirementRevision ?? 'unavailable');
      const visible = retirementNotices.get(retirement.slideId);
      if (
        stale.has(key) ||
        (visible && stale.has(retirementKey(visible.slideId, visible.retirementRevision)))
      ) {
        continue;
      }
      if (retirement.kind === 'unavailable') {
        toast.warning(
          `Could not inspect retired slide "${retirement.slideId}". Reopen the editor to try again.`,
          {
            id: retirementKey(retirement.slideId, 'unavailable'),
          },
        );
      } else {
        showRetirementNotice(retirement);
      }
    }
  } catch {
    // A dev server from before split-source editing has no retirement endpoint.
  } finally {
    retirementReads.delete(stale);
  }
}

async function deleteSlideReq(slideId: string, retirementRevision?: string) {
  const path = `/__slides/${encodeURIComponent(slideId)}`;
  const target = retirementRevision
    ? `${path}?retirement=${encodeURIComponent(retirementRevision)}`
    : path;
  const res = await fetch(target, { method: 'DELETE' });
  const result = (await res.json()) as {
    error?: string;
    retirementPending?: boolean;
    cleanupPending?: boolean;
    retirementSlideId?: string;
    retirementRevision?: string;
  };
  const retiredId = result.retirementSlideId ?? slideId;
  if (res.status === 503 && result.retirementPending && result.retirementRevision) {
    invalidateRetirementReads(retiredId, result.retirementRevision);
    showRetirementNotice({
      slideId: retiredId,
      kind: 'deletion',
      retirementRevision: result.retirementRevision,
    });
    return;
  }
  if (retirementRevision && (res.ok || res.status === 409)) {
    invalidateRetirementReads(slideId, retirementRevision);
    dismissRetirementNotice(slideId, retirementRevision, 'deletion');
  }
  if (!res.ok) throw new Error(result.error ?? `DELETE ${path} ${res.status}`);
  if (result.cleanupPending && result.retirementRevision) {
    invalidateRetirementReads(retiredId, result.retirementRevision);
    showRetirementNotice({
      slideId: retiredId,
      kind: 'cleanup',
      retirementRevision: result.retirementRevision,
    });
  }
}

function showRetirementNotice(retirement: RetryableRetirement) {
  const { slideId, retirementRevision, kind } = retirement;
  const visible = retirementNotices.get(slideId);
  if (visible && (visible.retirementRevision !== retirementRevision || visible.kind !== kind)) {
    invalidateRetirementReads(slideId, visible.retirementRevision);
    dismissRetirementNotice(slideId, visible.retirementRevision, visible.kind);
  }
  retirementNotices.set(slideId, retirement);
  const key = retirementKey(slideId, retirementRevision);
  const id = `${key}:${kind}`;
  const cleaning = kind === 'cleanup';
  toast.warning(
    cleaning
      ? 'Slide deleted. Its retired files are still on disk.'
      : 'Slide taken offline. Finish deletion to release its files and folder assignment.',
    {
      id,
      duration: Infinity,
      action: {
        label: cleaning ? 'Retry cleanup' : 'Retry deletion',
        onClick: async (event) => {
          event.preventDefault();
          if (retirementRetries.has(key)) return;
          retirementRetries.add(key);
          try {
            if (!cleaning) {
              await deleteSlideReq(slideId, retirementRevision);
              return;
            }
            const path = `/__slides/${encodeURIComponent(slideId)}/retired?revision=${encodeURIComponent(retirementRevision)}`;
            const res = await fetch(path, { method: 'DELETE' });
            if (!res.ok && res.status !== 409 && res.status !== 404) {
              throw new Error(`Cleanup failed (HTTP ${res.status}).`);
            }
            invalidateRetirementReads(slideId, retirementRevision);
            dismissRetirementNotice(slideId, retirementRevision, kind);
            if (!res.ok) await showPendingRetirements();
          } catch (error) {
            toast.error(String((error as Error).message));
            await showPendingRetirements();
          } finally {
            retirementRetries.delete(key);
          }
        },
      },
    },
  );
}

async function postFolder(name: string, icon: FolderIcon): Promise<Folder> {
  return asFolder(await requestJson('POST', '/__folders', { name, icon }));
}

async function patchFolder(
  id: string,
  patch: { name?: string; icon?: FolderIcon },
): Promise<Folder> {
  return asFolder(await requestJson('PATCH', `/__folders/${id}`, patch));
}

async function deleteFolder(id: string): Promise<void> {
  await request('DELETE', `/__folders/${id}`);
}

async function putAssign(slideId: string, folderId: string | null): Promise<void> {
  await request('PUT', '/__folders/assign', { slideId, folderId });
}

async function putReorder(ids: string[]): Promise<void> {
  await request('PUT', '/__folders/reorder', { ids });
}

export type UseFoldersResult = {
  manifest: FoldersManifest;
  loading: boolean;
  create: (name: string, icon: FolderIcon) => Promise<Folder>;
  update: (id: string, patch: { name?: string; icon?: FolderIcon }) => Promise<void>;
  remove: (id: string) => Promise<void>;
  reorder: (ids: string[]) => Promise<void>;
  assign: (slideId: string, folderId: string | null) => Promise<void>;
  renameSlide: (slideId: string, name: string) => Promise<void>;
  duplicateSlide: (slideId: string, newId?: string) => Promise<string>;
  deleteSlide: (slideId: string) => Promise<void>;
};

export function useFolders(): UseFoldersResult {
  const [manifest, setManifest] = useState<FoldersManifest>(EMPTY);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    const m = await getManifest();
    setManifest(m);
  }, []);

  useEffect(() => {
    let cancelled = false;
    getManifest()
      .then((m) => {
        if (!cancelled) {
          setManifest(m);
          setLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (import.meta.env.DEV) void showPendingRetirements();
  }, []);

  useEffect(() => {
    if (!import.meta.hot) return;
    const handler = () => {
      refresh().catch(() => {});
    };
    import.meta.hot.on('open-slide:files-changed', handler);
    return () => {
      import.meta.hot?.off('open-slide:files-changed', handler);
    };
  }, [refresh]);

  const create = useCallback(
    async (name: string, icon: FolderIcon) => {
      const folder = await postFolder(name, icon);
      await refresh();
      return folder;
    },
    [refresh],
  );

  const update = useCallback(
    async (id: string, patch: { name?: string; icon?: FolderIcon }) => {
      await patchFolder(id, patch);
      await refresh();
    },
    [refresh],
  );

  const remove = useCallback(
    async (id: string) => {
      await deleteFolder(id);
      await refresh();
    },
    [refresh],
  );

  const reorder = useCallback(
    async (ids: string[]) => {
      const prev = manifest;
      const byId = new Map(prev.folders.map((f) => [f.id, f]));
      const next = ids.map((id) => byId.get(id)).filter((f): f is Folder => Boolean(f));
      if (next.length !== prev.folders.length) return;
      setManifest({ ...prev, folders: next });
      try {
        await putReorder(ids);
      } catch (err) {
        setManifest(prev);
        throw err;
      }
    },
    [manifest],
  );

  const assign = useCallback(
    async (slideId: string, folderId: string | null) => {
      await putAssign(slideId, folderId);
      await refresh();
    },
    [refresh],
  );

  const renameSlide = useCallback(
    async (slideId: string, name: string) => {
      await patchSlideName(slideId, name);
      await refresh();
    },
    [refresh],
  );

  const duplicateSlide = useCallback(
    async (slideId: string, newId?: string) => {
      const duplicatedId = await duplicateSlideReq(slideId, newId);
      await refresh().catch(() =>
        toast.warning('The copy was saved. Reload to refresh the folders.'),
      );
      return duplicatedId;
    },
    [refresh],
  );

  const deleteSlide = useCallback(
    async (slideId: string) => {
      try {
        await deleteSlideReq(slideId);
      } catch (error) {
        await showPendingRetirements();
        throw error;
      }
      await refresh();
    },
    [refresh],
  );

  return {
    manifest,
    loading,
    create,
    update,
    remove,
    reorder,
    assign,
    renameSlide,
    duplicateSlide,
    deleteSlide,
  };
}
