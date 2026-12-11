import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import path from 'node:path';
import * as t from '@babel/types';
import type { ViteDevServer } from 'vite';
import {
  EDITOR_ACTION_EVENT,
  EDITOR_ACTION_STYLE_KEYS,
  EDITOR_ACTION_TARGET_ATTR,
  type EditorAction,
  type EditorActionRelay,
  type EditorActionStyleKey,
  type EditorActions,
} from '../app/lib/editor-action-protocol.ts';
import { parseSource, walkJsx } from '../editing/babel-walk.ts';
import type { BatchEdit, BatchEditResult } from '../editing/batch-edit.ts';

export const EDITOR_RELAY_TIMEOUT_MS = 1000;

const sequences = new WeakMap<ViteDevServer, number>();

export async function broadcastEditorActions(
  server: ViteDevServer,
  update: EditorActions,
  { relay, alreadyPublished }: { relay?: EditorActionRelay; alreadyPublished: boolean },
): Promise<EditorActions | undefined> {
  if (relay && !update.editorClientId) return undefined;
  const sequence = (sequences.get(server) ?? 0) + 1;
  sequences.set(server, sequence);
  const message = { ...update, sequence };
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (relay) {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error('editor action relay timed out');
          reject(error);
          controller.abort(error);
        }, EDITOR_RELAY_TIMEOUT_MS);
      });
      await Promise.race([relay(message, controller.signal), timeout]);
    } else {
      server.ws.send(EDITOR_ACTION_EVENT, message);
    }
    return message;
  } catch (error) {
    server.config.logger.error(
      `[open-slide] Editor action delivery failed for ${update.slideId}: ${String(error)}`,
    );
    // Single-root saves write to the served file. The author can
    // still use the HTTP receipt even if the WebSocket could not deliver.
    return alreadyPublished ? message : undefined;
  } finally {
    clearTimeout(timer);
  }
}

export function actionOrigin(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value) ? value : undefined;
}

export function editorSlideInstance(slidesRoot: string, slideId: string): string | undefined {
  const directory = statSync(path.join(slidesRoot, slideId), {
    bigint: true,
    throwIfNoEntry: false,
  });
  if (directory?.isDirectory()) return `${directory.dev}:${directory.ino}:${directory.birthtimeNs}`;
}

export function editorSourceRevision(source: string, instance?: string): string {
  const hash = createHash('sha256');
  if (instance) hash.update(instance).update('\0');
  return hash.update(source).digest('hex');
}

export function editorActionTarget(element: t.JSXElement): string | null {
  const { attributes, name } = element.openingElement;
  if (!t.isJSXIdentifier(name) || !/^[a-z]/.test(name.name)) return null;
  if (attributes.some((attr) => t.isJSXSpreadAttribute(attr))) return null;
  const tags = attributes.filter(
    (attr) =>
      t.isJSXAttribute(attr) && t.isJSXIdentifier(attr.name, { name: EDITOR_ACTION_TARGET_ATTR }),
  );
  const tag = tags[0];
  if (tags.length !== 1 || !t.isJSXAttribute(tag) || !t.isStringLiteral(tag.value)) return null;
  return /^[a-zA-Z0-9_-]{1,80}$/.test(tag.value.value) ? tag.value.value : null;
}

function indexTargets(source: string) {
  const byId = new Map<string, t.JSXElement | null>();
  const byLocation = new Map<string, string>();
  walkJsx(parseSource(source), (node) => {
    if (!t.isJSXElement(node) || !node.loc) return;
    const id = editorActionTarget(node);
    if (!id) return;
    byId.set(id, byId.has(id) ? null : node);
    byLocation.set(`${node.loc.start.line}:${node.loc.start.column}`, id);
  });
  return { byId, byLocation };
}

export function resolveEditorTargets(source: string, edits: BatchEdit[]): BatchEdit[] | null {
  if (!edits.some((edit) => edit?.editorTarget !== undefined)) return edits;
  const { byId } = indexTargets(source);
  const resolved: BatchEdit[] = [];
  for (const edit of edits) {
    const id = edit?.editorTarget;
    if (id === undefined) return null;
    const target = byId.get(id);
    if (!target?.loc) return null;
    const { line, column } = target.loc.start;
    const ops = edit.ops?.map((op) =>
      op.kind === 'set-text' && staticText(target) !== undefined
        ? { ...op, sourceScopes: undefined }
        : op,
    );
    resolved.push({ ...edit, line, column, ops });
  }
  return resolved;
}

function staticText(element: t.JSXElement): string | undefined {
  if (element.children.length !== 1) return;
  const child = element.children[0];
  if (t.isJSXText(child) && !/[\r\n\t]/.test(child.value)) return child.value;
  if (t.isJSXExpressionContainer(child) && t.isStringLiteral(child.expression)) {
    if (!/[\r\n\t]/.test(child.expression.value)) return child.expression.value;
  }
}

function staticStyle(element: t.JSXElement, key: EditorActionStyleKey): string | undefined {
  const attr = element.openingElement.attributes.find(
    (candidate) =>
      t.isJSXAttribute(candidate) && t.isJSXIdentifier(candidate.name, { name: 'style' }),
  );
  if (!attr) return '';
  if (!t.isJSXAttribute(attr) || !t.isJSXExpressionContainer(attr.value)) return;
  const style = attr.value.expression;
  if (!t.isObjectExpression(style)) return;
  for (const prop of [...style.properties].reverse()) {
    if (!t.isObjectProperty(prop) || prop.computed) return;
    const name = t.isIdentifier(prop.key)
      ? prop.key.name
      : t.isStringLiteral(prop.key)
        ? prop.key.value
        : '';
    if (name !== key) continue;
    if (t.isStringLiteral(prop.value)) return prop.value.value;
    if (t.isNumericLiteral(prop.value)) {
      const unitless = key === 'fontWeight' || key === 'opacity';
      return prop.value.value === 0 || unitless
        ? String(prop.value.value)
        : `${prop.value.value}px`;
    }
    if (t.isNullLiteral(prop.value)) return '';
    return;
  }
  return '';
}

function isEditorActionStyleKey(key: string): key is EditorActionStyleKey {
  return EDITOR_ACTION_STYLE_KEYS.some((supported) => supported === key);
}

export function describeEditorActions(
  slideId: string,
  source: string,
  updated: string,
  edits: BatchEdit[],
  results: BatchEditResult[],
  instance?: string,
): EditorActions | null {
  if (!source.includes(EDITOR_ACTION_TARGET_ATTR) || source === updated) return null;
  const original = indexTargets(source);
  const saved = indexTargets(updated);
  const actions = new Map<string, EditorAction>();
  for (const [index, edit] of edits.entries()) {
    if (!results[index]?.ok || edit.dependsOn !== undefined) continue;
    const target = original.byLocation.get(`${edit.line}:${edit.column ?? 0}`);
    if (!target) continue;
    const oldElement = original.byId.get(target);
    const newElement = saved.byId.get(target);
    if (!oldElement || !newElement) continue;
    for (const op of edit.ops ?? []) {
      if (op.kind === 'set-text') {
        const before = staticText(oldElement);
        const value = staticText(newElement);
        if (before !== undefined && value !== undefined && value !== before && value === op.value) {
          actions.set(`${target}:text`, { target, kind: 'set-text', before, value });
        }
      } else if (op.kind === 'set-style' && isEditorActionStyleKey(op.key)) {
        const before = staticStyle(oldElement, op.key);
        const value = staticStyle(newElement, op.key);
        if (before !== undefined && value !== undefined && value !== before) {
          actions.set(`${target}:style:${op.key}`, {
            target,
            kind: 'set-style',
            key: op.key,
            before,
            value,
          });
        }
      }
    }
  }
  if (!actions.size) return null;
  return {
    slideId,
    baseRevision: editorSourceRevision(source, instance),
    revision: editorSourceRevision(updated, instance),
    actions: [...actions.values()],
  };
}

export function coversEditorEdits(message: EditorActions, edits: BatchEdit[]): boolean {
  return edits.every(
    (edit) =>
      edit.ops?.length &&
      edit.ops.every((op) =>
        message.actions.some(
          (action) =>
            action.target === edit.editorTarget &&
            ((op.kind === 'set-text' && action.kind === op.kind && action.value === op.value) ||
              (op.kind === 'set-style' && action.kind === op.kind && action.key === op.key)),
        ),
      ),
  );
}
