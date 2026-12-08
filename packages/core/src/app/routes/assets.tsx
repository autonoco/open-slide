import { useEffect } from 'react';
import { AssetView } from '../components/asset-view';
import { openHostedAssets } from '../lib/hosted-editor';

export function AssetsPage() {
  // A published build cannot list assets; reopen this page in the live editor.
  useEffect(() => {
    openHostedAssets();
  }, []);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <AssetView slideId={null} />
    </div>
  );
}
