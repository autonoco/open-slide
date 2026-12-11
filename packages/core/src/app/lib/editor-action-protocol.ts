export const EDITOR_ACTION_EVENT = 'open-slide:editor-actions';
export const EDITOR_ACTION_APPLIED_EVENT = 'open-slide:editor-actions-applied';
export const EDITOR_ACTION_ACK_EVENT = 'open-slide:editor-actions-acknowledged';
export const EDITOR_ACTION_CLIENT_ATTR = 'data-open-slide-editor-client';
export const EDITOR_ACTION_SOCKET_PATH = '/__editor-actions-socket';
export const EDITOR_ACTION_ACCESS_PATH = '/__editor-actions-access';
export const EDITOR_ACTION_TARGET_ATTR = 'data-slide-edit-id';
export const EDITOR_ACTION_SLIDE_ATTR = 'data-slide-edit-slide';
export const EDITOR_ACTION_REVISION_ATTR = 'data-slide-edit-revision';
export const EDITOR_ACTION_VISIBLE_REVISION_ATTR = 'data-slide-edit-visible-revision';

export const EDITOR_ACTION_STYLE_KEYS = [
  'backgroundColor',
  'color',
  'fontSize',
  'fontStyle',
  'fontWeight',
  'letterSpacing',
  'opacity',
  'textAlign',
] as const;

export type EditorActionStyleKey = (typeof EDITOR_ACTION_STYLE_KEYS)[number];

export type EditorAction =
  | { target: string; kind: 'set-text'; before: string; value: string }
  | {
      target: string;
      kind: 'set-style';
      key: EditorActionStyleKey;
      before: string;
      value: string;
    };

export type EditorActions = {
  slideId: string;
  editorClientId?: string;
  sequence?: number;
  baseRevision: string;
  revision: string;
  actions: EditorAction[];
};

export type SlidePublicationResult =
  | { published?: never; publicationOrder?: never; publicationRevision?: never }
  | { published: true; publicationOrder: number; publicationRevision?: never }
  | { published: false; publicationOrder: number; publicationRevision: string };

export type EditorSaveDelivery = SlidePublicationResult & { editorActions?: EditorActions };

export type EditorActionRelay = (update: EditorActions, signal: AbortSignal) => Promise<void>;
