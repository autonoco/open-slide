import { parseSource } from './babel-walk.ts';
import {
  applySplices,
  type EditOp,
  findElementForEdit,
  findJsxByStart,
  planEdit,
  type Splice,
} from './edit-ops.ts';
import { isStructureOp, pageRootOffset, planStructure, type StructureOp } from './structure-ops.ts';

export type BatchEdit = {
  editorTarget?: string;
  line?: number;
  column?: number;
  // Addresses the page's root JSX instead of a location; `insert-element` only.
  page?: number;
  ops?: Array<EditOp | StructureOp>;
  dependsOn?: number;
};
export type BatchEditResult = {
  ok: boolean;
  error?: string;
  created?: { line: number; column: number };
  jsx?: string;
};

type TrackedEdit = {
  offset: number | null;
  textProp?: string;
  ops: Array<EditOp | StructureOp>;
  dependsOn?: number;
  error?: string;
};

function rebaseOffset(offset: number, splices: Splice[], target: number): number | null {
  let shift = 0;
  for (const splice of splices) {
    if (offset < splice.from) break;
    if (offset >= splice.to) {
      shift += splice.text.length - (splice.to - splice.from);
    } else if (offset === splice.from && offset === target) {
      return offset + shift;
    } else {
      return null;
    }
  }
  return offset + shift;
}

function validStructureOp(edit: BatchEdit, op: StructureOp): boolean {
  if (edit.ops?.length !== 1) return false;
  if (op.kind === 'insert-element') return typeof op.jsx === 'string';
  if (edit.page !== undefined) return false;
  if (op.kind === 'copy-element') return true;
  if (op.jsx !== undefined && typeof op.jsx !== 'string') return false;
  return (
    op.style === undefined ||
    (typeof op.style === 'object' &&
      op.style !== null &&
      Object.entries(op.style).every(
        ([key, value]) => /^[A-Za-z][A-Za-z0-9]*$/.test(key) && typeof value === 'string',
      ))
  );
}

function locationOf(source: string, offset: number): { line: number; column: number } {
  const before = source.slice(0, offset);
  return { line: before.split('\n').length, column: offset - before.lastIndexOf('\n') - 1 };
}

export function applyEditBatch(
  source: string,
  edits: BatchEdit[],
): {
  source: string;
  results: BatchEditResult[];
  // The source as it stood before the first element was duplicated or
  // inserted, so that step alone can be undone.
  structureBase?: string;
} {
  const ast = parseSource(source);
  type Target = { offset: number; textProp?: string; scopedCallSite?: boolean };
  const targets = new Map<number, Target>();
  const textTargets = new Map<string, Target>();
  const scopedTargets = new Map<string, Map<number, Target>>();
  const tracked: TrackedEdit[] = edits.map((edit, index) => {
    const structure = edit?.ops?.find(isStructureOp);
    const paged = edit?.page !== undefined;
    if (
      !edit ||
      (paged
        ? !Number.isInteger(edit.page) ||
          (edit.page ?? -1) < 0 ||
          structure?.kind !== 'insert-element'
        : !Number.isInteger(edit.line) || (edit.line ?? 0) < 1) ||
      !Number.isInteger(edit.column ?? 0) ||
      (edit.column ?? 0) < 0 ||
      !Array.isArray(edit.ops) ||
      (structure && !validStructureOp(edit, structure)) ||
      (edit.dependsOn !== undefined &&
        (!Number.isInteger(edit.dependsOn) || edit.dependsOn < 0 || edit.dependsOn >= index))
    ) {
      return { offset: null, ops: [], error: 'invalid edit' };
    }
    if (!edit.ops.length) return { offset: null, ops: [], dependsOn: edit.dependsOn };
    if (!ast) return { offset: null, ops: edit.ops, error: 'could not parse source' };
    if (structure) {
      const offset = paged
        ? pageRootOffset(ast, edit.page ?? 0)
        : (findJsxByStart(ast, edit.line ?? 0, edit.column ?? 0)?.start ?? null);
      return {
        offset,
        ops: edit.ops,
        ...(offset === null
          ? {
              error: paged
                ? 'this page has no container to add elements to'
                : 'no JSX element at location',
            }
          : {}),
      };
    }
    const ops = edit.ops as EditOp[];
    const scopedText = ops.find((op) => op.kind === 'set-text');
    const scopeKey =
      scopedText?.kind === 'set-text' ? JSON.stringify(scopedText.sourceScopes ?? []) : '[]';
    const location = `${edit.line}:${edit.column ?? 0}:${scopeKey}:`;
    const textOp = ops.find((op) => 'prevText' in op && op.prevText !== undefined);
    const prevText = textOp && 'prevText' in textOp ? textOp.prevText : undefined;
    const sharedKey = `${edit.line}:${edit.column ?? 0}:${prevText}`;
    const associations = scopedText ? undefined : scopedTargets.get(sharedKey);
    if (edit.dependsOn === undefined && associations && associations.size > 1) {
      return {
        offset: null,
        ops,
        error: 'multiple scoped targets match the current value',
      };
    }
    const associated =
      (edit.dependsOn === undefined ? undefined : targets.get(edit.dependsOn)) ??
      associations?.values().next().value ??
      (prevText === undefined ? undefined : textTargets.get(`${location}${prevText}`));
    if (associated?.scopedCallSite && ops.some((op) => op.kind !== 'set-text')) {
      return {
        offset: null,
        ops,
        error: 'cannot apply formatting to a scoped component call site',
      };
    }
    const resolved = associated
      ? null
      : findElementForEdit(ast, edit.line ?? 0, edit.column ?? 0, ops);
    const offset = associated?.offset ?? resolved?.element.start ?? null;
    const textProp = associated?.textProp ?? resolved?.textProp;
    if (offset !== null) {
      const target = {
        offset,
        textProp,
        scopedCallSite: associated?.scopedCallSite ?? resolved?.scopedCallSite,
      };
      targets.set(index, target);
      for (const op of ops) {
        if (op.kind !== 'set-text') continue;
        textTargets.set(`${location}${op.value}`, target);
        if (target.scopedCallSite && op.prevText !== undefined) {
          scopedTargets.get(`${edit.line}:${edit.column ?? 0}:${op.prevText}`)?.delete(offset);
        }
        if (op.sourceScopes?.length) {
          const key = `${edit.line}:${edit.column ?? 0}:${op.value}`;
          const matches = scopedTargets.get(key) ?? new Map<number, Target>();
          matches.set(offset, target);
          scopedTargets.set(key, matches);
        }
      }
    }
    return {
      offset,
      textProp,
      ops,
      dependsOn: edit.dependsOn,
      ...(offset === null ? { error: 'no JSX element at location' } : {}),
    };
  });
  let next = source;
  let structureBase: string | undefined;
  const results: BatchEditResult[] = [];
  const created = new Map<number, number | null>();
  for (const edit of tracked) {
    if (edit.dependsOn !== undefined && !results[edit.dependsOn]?.ok) {
      results.push({ ok: false, error: 'an earlier edit for this text failed' });
      continue;
    }
    if (edit.error) {
      results.push({ ok: false, error: edit.error });
      continue;
    }
    if (!edit.ops.length) {
      results.push({ ok: true });
      continue;
    }
    if (edit.offset === null) {
      results.push({ ok: false, error: 'target was removed by an earlier edit' });
      continue;
    }
    const structure = edit.ops.find(isStructureOp);
    let plan: ReturnType<typeof planStructure>;
    if (structure) {
      plan = planStructure(next, edit.offset, structure);
    } else {
      const { line, column } = locationOf(next, edit.offset);
      plan = planEdit(next, line, column, edit.ops as EditOp[], true, edit.textProp);
    }
    if (!plan.ok) {
      results.push({ ok: false, error: plan.error });
      continue;
    }
    const result = plan.splices.length
      ? applySplices(next, plan.splices)
      : { ok: true as const, source: next };
    if (!result.ok) {
      results.push({ ok: false, error: result.error });
      continue;
    }
    const target = edit.offset;
    const splices = [...plan.splices].sort((a, b) => a.from - b.from || a.to - b.to);
    for (const pending of tracked) {
      if (pending.offset !== null) pending.offset = rebaseOffset(pending.offset, splices, target);
    }
    for (const [index, offset] of created) {
      if (offset !== null) created.set(index, rebaseOffset(offset, splices, -1));
    }
    if (structure && plan.splices.length) structureBase ??= next;
    next = result.source;
    if (plan.created !== undefined) created.set(results.length, plan.created);
    results.push({ ok: true, ...(plan.jsx === undefined ? {} : { jsx: plan.jsx }) });
  }
  for (const [index, offset] of created) {
    if (offset !== null) results[index].created = locationOf(next, offset);
  }
  return { source: next, results, ...(structureBase === undefined ? {} : { structureBase }) };
}
