import { useCallback } from 'react';
import {
  EDITOR_ACTION_REVISION_ATTR,
  EDITOR_ACTION_TARGET_ATTR,
  EDITOR_ACTION_VISIBLE_REVISION_ATTR,
  type EditorActions,
  type EditorSaveDelivery,
} from '../editor-action-protocol';
import { hasWorkerEditor } from '../hosted-editor';
import { acknowledgeEditorActions, editorActionClientId } from '../replay-editor-actions';
import { offerSlidePublication } from '../slide-publication';

export type EditOp =
  | { kind: 'set-style'; key: string; value: string | null; prevText?: string }
  | {
      kind: 'set-text';
      value: string;
      prevText?: string;
      sourceScopes?: { line: number; column: number }[];
    }
  | {
      kind: 'set-text-range-style';
      start: number;
      end: number;
      key: string;
      value: string | null;
      prevText?: string;
    }
  | { kind: 'set-attr-asset'; attr: string; assetPath: string; previewUrl: string }
  | { kind: 'replace-placeholder-with-image'; assetPath: string }
  | { kind: 'remove-element' };

export type StructureOp =
  | { kind: 'duplicate-element'; style?: Record<string, string>; jsx?: string }
  | { kind: 'insert-element'; jsx: string; assetPath?: string }
  | { kind: 'copy-element' };

export type Edit = { line: number; column: number; ops: EditOp[]; dependsOn?: number };

// `page` addresses a page's root instead of a source location.
export type StructureEdit =
  | { line: number; column: number; ops: [StructureOp] }
  | { page: number; ops: [Extract<StructureOp, { kind: 'insert-element' }>] };

export type SourceLocation = { line: number; column: number };

export type EditResult = { ok: boolean; error?: string; created?: SourceLocation; jsx?: string };

export type BatchOptions = {
  // Plans the edits and reports their results without writing the file.
  dryRun?: boolean;
  // Writes nothing unless every edit applies.
  atomic?: boolean;
};

export type BatchResponse = {
  results: EditResult[];
  undoToken?: string;
  aborted?: boolean;
  editorActions?: EditorActions;
};

function isPlainEdit(edit: Edit | StructureEdit): edit is Edit {
  return 'line' in edit && edit.ops.every((op) => !STRUCTURE_KINDS.has(op.kind));
}

const STRUCTURE_KINDS = new Set<string>(['duplicate-element', 'insert-element', 'copy-element']);

export class NoOpEditError extends Error {
  constructor() {
    super(
      'Edit completed but the source file did not change — the target JSX may already match, or the target element may not be directly editable here.',
    );
    this.name = 'NoOpEditError';
  }
}

const revisionSelector = `[${EDITOR_ACTION_REVISION_ATTR}]`;

export function compiledEditorRevision(anchor?: HTMLElement | null): string | undefined {
  const source =
    anchor?.closest(revisionSelector) ??
    document.querySelector(`[data-inspector-root] ${revisionSelector}`);
  return source?.getAttribute(EDITOR_ACTION_REVISION_ATTR) ?? undefined;
}

function editAddresses<T extends Edit | StructureEdit>(edits: T[]) {
  const root = document.querySelector('[data-inspector-root]');
  const baseRevision = compiledEditorRevision();
  if (!root || !baseRevision) return { edits, baseRevision };
  const targets = edits.map((edit) =>
    'line' in edit
      ? root.querySelector(
          `[${EDITOR_ACTION_TARGET_ATTR}][data-slide-loc="${edit.line}:${edit.column}"]`,
        )
      : null,
  );
  const revisions = targets.map(
    (target) =>
      target?.getAttribute(EDITOR_ACTION_VISIBLE_REVISION_ATTR) ??
      target?.getAttribute(EDITOR_ACTION_REVISION_ATTR),
  );
  if (!revisions[0] || !revisions.every((revision) => revision === revisions[0]))
    return { edits, baseRevision };
  return {
    baseRevision: revisions[0],
    edits: edits.map((edit, index) => ({
      ...edit,
      editorTarget: targets[index]?.getAttribute(EDITOR_ACTION_TARGET_ATTR),
    })),
  };
}

export function useEditor(slideId: string) {
  const applyEdit = useCallback(
    async (line: number, column: number, ops: EditOp[]) => {
      if (hasWorkerEditor) {
        const { saveWorkerEdits } = await import('./worker-editor');
        await saveWorkerEdits(slideId, [{ line, column, ops }]);
        return;
      }
      const address = editAddresses([{ line, column, ops }]);
      const res = await fetch('/__edit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          slideId,
          ...address.edits[0],
          baseRevision: address.baseRevision,
          editorClientId: address.baseRevision ? editorActionClientId() : undefined,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as EditorSaveDelivery & {
        error?: string;
        changed?: boolean;
      };
      if (!res.ok) {
        throw new Error(body.error ?? `POST /__edit → ${res.status}`);
      }
      if (body.changed === false) {
        throw new NoOpEditError();
      }
      acknowledgeEditorActions(body.editorActions);
      if (body.published === false)
        offerSlidePublication(slideId, 'Edits saved. Publication is pending.');
    },
    [slideId],
  );

  // Batch many element edits into one file write and one HMR tick.
  // Returns one result per input edit so callers can keep failed
  // edits buffered while clearing the ones that landed.
  const applyBatch = useCallback(
    async (edits: Array<Edit | StructureEdit>, options?: BatchOptions): Promise<BatchResponse> => {
      if (edits.length === 0) return { results: [] };
      if (hasWorkerEditor) {
        // Published editing replays plain edits against the saved source; it
        // has no undo tokens for structural changes or dry runs.
        if (options?.dryRun || edits.some((edit) => !isPlainEdit(edit)))
          throw new Error('Adding or duplicating elements is not available in published editing.');
        const { saveWorkerEdits } = await import('./worker-editor');
        return { results: await saveWorkerEdits(slideId, edits as Edit[]) };
      }
      const address = editAddresses(edits);
      const res = await fetch('/__edit/batch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          slideId,
          ...address,
          ...options,
          editorClientId: address.baseRevision ? editorActionClientId() : undefined,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as Partial<BatchResponse> &
        EditorSaveDelivery & { error?: string };
      if (!res.ok) {
        throw new Error(body.error ?? `POST /__edit/batch → ${res.status}`);
      }
      acknowledgeEditorActions(body.editorActions);
      if (body.published === false)
        offerSlidePublication(slideId, 'Edits saved. Publication is pending.');
      return {
        results: body.results ?? [],
        undoToken: body.undoToken,
        aborted: body.aborted,
        editorActions: body.editorActions,
      };
    },
    [slideId],
  );

  const applyEdits = useCallback(
    async (edits: Edit[]): Promise<EditResult[]> => (await applyBatch(edits)).results,
    [applyBatch],
  );

  const restoreStructure = useCallback(
    async (token: string, direction: 'undo' | 'redo') => {
      const res = await fetch('/__edit/restore', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ slideId, token, direction }),
      });
      if (res.ok) {
        const body = (await res.json().catch(() => ({}))) as EditorSaveDelivery;
        if (body.published === false)
          offerSlidePublication(slideId, 'Edits saved. Publication is pending.');
        return;
      }
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body.error ?? `POST /__edit/restore → ${res.status}`);
    },
    [slideId],
  );

  return { applyEdit, applyEdits, applyBatch, restoreStructure };
}
