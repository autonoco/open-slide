export type AssetUsage = { slideId: string; count: number; manual?: true };

export type AssetRemovalPlan = {
  revision: string;
  usages: AssetUsage[];
  totalCount: number;
};

export type AssetRemovalResult = {
  error?: string;
  plan?: AssetRemovalPlan;
  changedSlides?: string[];
  pendingPublication?: string;
};
