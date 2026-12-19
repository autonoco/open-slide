import { describe, expect, it } from 'vitest';
import { applyEditBatch, type BatchEdit } from '../editing/batch-edit.ts';
import {
  coversEditorEdits,
  describeEditorActions,
  editorSourceRevision,
  resolveEditorTargets,
} from './editor-actions.ts';
import { injectLocTags } from './loc-tags-plugin.ts';

const source =
  "const Page = () => <h1 data-slide-edit-id='headline' style={{color:'white'}}>Before</h1>;";
const edit: BatchEdit = {
  line: 1,
  column: 19,
  ops: [
    { kind: 'set-text', value: 'After', prevText: 'Before' },
    { kind: 'set-style', key: 'color', value: 'gold' },
  ],
};

describe('committed editor actions', () => {
  it('broadcasts the persisted text and style with the old and new source revisions', () => {
    const saved = applyEditBatch(source, [edit]);
    expect(saved.results).toEqual([{ ok: true }]);
    expect(describeEditorActions('deck', source, saved.source, [edit], saved.results)).toEqual({
      slideId: 'deck',
      baseRevision: editorSourceRevision(source),
      revision: editorSourceRevision(saved.source),
      actions: [
        { target: 'headline', kind: 'set-text', before: 'Before', value: 'After' },
        { target: 'headline', kind: 'set-style', key: 'color', before: 'white', value: 'gold' },
      ],
    });
    expect(injectLocTags(saved.source, 'deck')).toContain(
      `data-slide-edit-slide="deck" data-slide-edit-revision="${editorSourceRevision(saved.source)}"`,
    );
  });

  it('keeps ambiguous targets and failed edits on the ordinary update path', () => {
    const duplicate = `${source}\nconst Other = () => <h2 data-slide-edit-id='headline'>Other</h2>;`;
    const saved = applyEditBatch(duplicate, [edit]);
    expect(
      describeEditorActions('deck', duplicate, saved.source, [edit], saved.results),
    ).toBeNull();
    expect(describeEditorActions('deck', source, saved.source, [edit], [{ ok: false }])).toBeNull();
    expect(injectLocTags(source)).not.toContain('data-slide-edit-revision');
  });

  it('resolves a stable target after source positions move and defers only fully covered edits', () => {
    const moved = `\n\n${source}`;
    const edits = resolveEditorTargets(moved, [{ ...edit, editorTarget: 'headline' }]);
    expect(edits?.[0]).toMatchObject({ line: 3, column: 19 });
    if (!edits) throw new Error('Missing stable target');
    const saved = applyEditBatch(moved, edits);
    const message = describeEditorActions('deck', moved, saved.source, edits, saved.results);
    if (!message) throw new Error('Missing saved actions');
    expect(coversEditorEdits(message, edits)).toBe(true);
    expect(
      coversEditorEdits(message, [
        ...edits,
        { line: 3, column: 19, ops: [{ kind: 'remove-element' }] },
      ]),
    ).toBe(false);
  });
});
