import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { changedSlideIds } from './slides';

export const GLOBAL_ASSET_SCOPE = '@global';

export type AssetEntry = {
  name: string;
  size: number;
  createdAt: number;
  mtime: number;
  mime: string;
  url: string;
  unused: boolean;
};

export type UploadOptions = { overwrite?: boolean };

export async function listAssets(slideId: string): Promise<AssetEntry[]> {
  const res = await fetch(`/__assets/${slideId}`);
  if (!res.ok) throw new Error(`GET /__assets/${slideId} ${res.status}`);
  const data = (await res.json()) as { assets?: AssetEntry[] };
  return data.assets ?? [];
}

export async function uploadAsset(
  slideId: string,
  file: File,
  opts: UploadOptions = {},
): Promise<Response> {
  const qs = opts.overwrite ? '?overwrite=1' : '';
  return fetch(`/__assets/${slideId}/${encodeURIComponent(file.name)}${qs}`, {
    method: 'POST',
    headers: {
      'content-type': file.type || 'application/octet-stream',
      'content-length': String(file.size),
    },
    body: file,
  });
}

async function renameAsset(slideId: string, from: string, to: string): Promise<Response> {
  return fetch(`/__assets/${slideId}/${encodeURIComponent(from)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: to }),
  });
}

async function deleteAsset(slideId: string, name: string): Promise<Response> {
  return fetch(`/__assets/${slideId}/${encodeURIComponent(name)}`, { method: 'DELETE' });
}

export type AssetUsage = { slideId: string; count: number; manual?: true };

export async function listAssetUsages(slideId: string, name: string): Promise<AssetUsage[]> {
  const res = await fetch(`/__assets/${slideId}/${encodeURIComponent(name)}/usages`);
  if (!res.ok) throw new Error(`GET asset usages failed (${res.status})`);
  const data = (await res.json()) as { usages: AssetUsage[] };
  return data.usages;
}

export async function revertAssetUsage(
  slideId: string,
  assetPath: string,
): Promise<{ ok: boolean; status: number; error?: string }> {
  const res = await fetch('/__edit/revert-asset', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ slideId, assetPath }),
  });
  const error = res.ok ? undefined : (await res.json().catch(() => null))?.error;
  return { ok: res.ok, status: res.status, error };
}

export async function uploadWithAutoRename(
  slideId: string,
  file: File,
): Promise<{ ok: boolean; status: number; entry: AssetEntry | null }> {
  // Vite's default `assetsInclude` matches asset extensions case-sensitively,
  // so `<img src="./assets/foo.JPG" />` (which the placeholder edit rewrites
  // into a real `import`) fails to parse. Lowercase the extension so the
  // import path is always one Vite recognizes.
  let uploaded = lowercaseExtension(file);
  let res = await uploadAsset(slideId, uploaded);
  if (res.status === 409) {
    const list = await listAssets(slideId);
    const taken = new Set(list.map((a) => a.name));
    uploaded = renamedCopy(uploaded, taken);
    res = await uploadAsset(slideId, uploaded);
  }
  if (!res.ok) return { ok: false, status: res.status, entry: null };
  const body = (await res.json().catch(() => null)) as Partial<AssetEntry> | null;
  const now = Date.now();
  const entry: AssetEntry = {
    name: body?.name ?? uploaded.name,
    size: body?.size ?? uploaded.size,
    createdAt: body?.createdAt ?? now,
    mtime: body?.mtime ?? now,
    mime: body?.mime ?? uploaded.type ?? 'application/octet-stream',
    url: body?.url ?? `/__assets/${slideId}/${encodeURIComponent(uploaded.name)}`,
    unused: body?.unused ?? false,
  };
  return { ok: true, status: res.status, entry };
}

function lowercaseExtension(file: File): File {
  const dot = file.name.lastIndexOf('.');
  if (dot <= 0) return file;
  const ext = file.name.slice(dot);
  const lower = ext.toLowerCase();
  if (ext === lower) return file;
  return new File([file], file.name.slice(0, dot) + lower, {
    type: file.type,
    lastModified: file.lastModified,
  });
}

export function renamedCopy(file: File, taken: Set<string>): File {
  const dot = file.name.lastIndexOf('.');
  const stem = dot > 0 ? file.name.slice(0, dot) : file.name;
  const ext = dot > 0 ? file.name.slice(dot) : '';
  let i = 1;
  let next = `${stem}-${i}${ext}`;
  while (taken.has(next)) {
    i += 1;
    next = `${stem}-${i}${ext}`;
  }
  return new File([file], next, { type: file.type, lastModified: file.lastModified });
}

export type SvglItem = {
  id: number;
  title: string;
  category: string | string[];
  route: string | { light: string; dark: string };
  url: string;
};

export async function searchSvgl(query: string, signal?: AbortSignal): Promise<SvglItem[]> {
  const q = query.trim();
  const params = new URLSearchParams();
  if (q) params.set('q', q);
  else params.set('limit', '24');
  const res = await fetch(`/__svgl/search?${params.toString()}`, { signal });
  // svgl returns 404 when a search has no matches — treat it as an empty list,
  // not an error.
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`svgl ${res.status}`);
  return (await res.json()) as SvglItem[];
}

export function svgProxyUrl(routeUrl: string): string {
  return `/__svgl/svg?u=${encodeURIComponent(routeUrl)}`;
}

export async function fetchSvgAsFile(routeUrl: string, filename: string): Promise<File> {
  const res = await fetch(svgProxyUrl(routeUrl));
  if (!res.ok) throw new Error(`svgl route ${res.status}`);
  const blob = await res.blob();
  return new File([blob], filename, { type: 'image/svg+xml' });
}

export type GoogleFontItem = {
  family: string;
  category: string;
  // Weight keys from the Google Fonts catalog, e.g. ['400', '400i', '700'].
  variants: string[];
};

export async function searchGoogleFonts(
  query: string,
  signal?: AbortSignal,
): Promise<GoogleFontItem[]> {
  const q = query.trim();
  const params = new URLSearchParams();
  if (q) params.set('q', q);
  else params.set('limit', '30');
  const res = await fetch(`/__gfonts/search?${params.toString()}`, { signal });
  if (!res.ok) throw new Error(`gfonts ${res.status}`);
  return (await res.json()) as GoogleFontItem[];
}

export async function fetchFontAsFile(
  family: string,
  variant: string,
  filenameBase: string,
): Promise<File> {
  const params = new URLSearchParams({ family, variant });
  const res = await fetch(`/__gfonts/download?${params.toString()}`);
  if (!res.ok) throw new Error(`gfonts download ${res.status}`);
  const ext = res.headers.get('x-font-ext') || 'ttf';
  const blob = await res.blob();
  return new File([blob], `${filenameBase}.${ext}`, { type: blob.type || 'font/ttf' });
}

export type UseAssetsResult = {
  assets: AssetEntry[];
  loading: boolean;
  available: boolean;
  upload: (file: File, opts?: UploadOptions) => Promise<{ ok: boolean; status: number }>;
  rename: (from: string, to: string) => Promise<{ ok: boolean; status: number }>;
  remove: (name: string) => Promise<{ ok: boolean; status: number }>;
  refresh: () => Promise<void>;
};

const EMPTY_ASSETS: AssetEntry[] = [];
const NOOP_RESULT = { ok: false, status: 0 } as const;

export function useAssets(slideId: string): UseAssetsResult {
  const available = import.meta.env.DEV;
  const [snapshot, setSnapshot] = useState<{ scope: string; assets: AssetEntry[] } | null>(null);
  const activeScope = useRef<{ id: string; request: number } | null>(null);
  const assets = snapshot?.scope === slideId ? snapshot.assets : EMPTY_ASSETS;
  const loading = available && snapshot?.scope !== slideId;

  const refresh = useCallback(async () => {
    const scope = activeScope.current;
    if (!scope || scope.id !== slideId) return;
    const request = ++scope.request;
    try {
      const next = await listAssets(slideId);
      if (activeScope.current === scope && scope.request === request) {
        setSnapshot({ scope: slideId, assets: next });
      }
    } catch (error) {
      if (activeScope.current === scope && scope.request === request) {
        setSnapshot((previous) =>
          previous?.scope === slideId ? previous : { scope: slideId, assets: [] },
        );
      }
      throw error;
    }
  }, [slideId]);

  useEffect(() => {
    if (!available) return;
    activeScope.current = { id: slideId, request: 0 };
    setSnapshot(null);
    refresh().catch(() => {});
    return () => {
      activeScope.current = null;
    };
  }, [slideId, refresh]);

  useEffect(() => {
    if (!available || !import.meta.hot) return;
    const assetHandler = (data: { slideId?: string } | undefined) => {
      if (!data || data.slideId === slideId) {
        refresh().catch(() => {});
      }
    };
    const slideHandler = (data: unknown) => {
      const changedIds = changedSlideIds(data);
      if (slideId === GLOBAL_ASSET_SCOPE ? changedIds.length > 0 : changedIds.includes(slideId)) {
        refresh().catch(() => {});
      }
    };
    const bundledHandler = (event: Event) => slideHandler((event as CustomEvent<unknown>).detail);
    window.addEventListener('open-slide:bundled-slide-changed', bundledHandler);
    import.meta.hot.on('open-slide:assets-changed', assetHandler);
    import.meta.hot.on('open-slide:slide-changed', slideHandler);
    return () => {
      window.removeEventListener('open-slide:bundled-slide-changed', bundledHandler);
      import.meta.hot?.off('open-slide:assets-changed', assetHandler);
      import.meta.hot?.off('open-slide:slide-changed', slideHandler);
    };
  }, [slideId, refresh]);

  const refreshAfterMutation = useCallback(async () => {
    try {
      await refresh();
    } catch (error) {
      toast.warning(String(error));
    }
  }, [refresh]);

  const upload = useCallback(
    async (file: File, opts?: UploadOptions) => {
      if (!available) return NOOP_RESULT;
      const res = await uploadAsset(slideId, file, opts);
      if (res.ok) await refreshAfterMutation();
      return { ok: res.ok, status: res.status };
    },
    [slideId, refreshAfterMutation],
  );

  const rename = useCallback(
    async (from: string, to: string) => {
      if (!available) return NOOP_RESULT;
      const res = await renameAsset(slideId, from, to);
      if (res.ok) await refreshAfterMutation();
      return { ok: res.ok, status: res.status };
    },
    [slideId, refreshAfterMutation],
  );

  const remove = useCallback(
    async (name: string) => {
      if (!available) return NOOP_RESULT;
      const res = await deleteAsset(slideId, name);
      if (res.ok) await refreshAfterMutation();
      return { ok: res.ok, status: res.status };
    },
    [slideId, refreshAfterMutation],
  );

  return { assets, loading, available, upload, rename, remove, refresh };
}
