import path from 'node:path';
import * as t from '@babel/types';
import type { Plugin } from 'vite';
import {
  EDITOR_ACTION_REVISION_ATTR,
  EDITOR_ACTION_SLIDE_ATTR,
} from '../app/lib/editor-action-protocol.ts';
import { tryParse, walkJsx } from '../editing/babel-walk.ts';
import { pageLayoutOfSource, SLIDE_ID_RE } from '../editing/slide-ops.ts';
import { editorActionTarget, editorSlideInstance, editorSourceRevision } from './editor-actions.ts';

// Inject `data-slide-loc="<line>:<col>"` onto every host JSX element in
// slide source files so the inspector can map a click straight to a
// source location, sidestepping HMR-stale `_debugSource` on fibers.

// Capitalized components that explicitly forward `data-slide-loc` to a
// host root, so the inspector can target them like a host element.
const FORWARDING_COMPONENTS = new Set(['ImagePlaceholder']);

function isTaggableJsxName(name: t.JSXOpeningElement['name']): name is t.JSXIdentifier {
  if (!t.isJSXIdentifier(name)) return false;
  return /^[a-z]/.test(name.name) || FORWARDING_COMPONENTS.has(name.name);
}

function alreadyTagged(opening: t.JSXOpeningElement): boolean {
  return opening.attributes.some(
    (attr) =>
      t.isJSXAttribute(attr) && t.isJSXIdentifier(attr.name) && attr.name.name === 'data-slide-loc',
  );
}

export function injectLocTags(
  code: string,
  slideId?: string,
  revision = slideId && editorSourceRevision(code),
): string | null {
  const ast = tryParse(code);
  if (!ast) return null;

  const insertions: { offset: number; text: string }[] = [];
  walkJsx(ast, (node) => {
    if (!t.isJSXElement(node) || !node.loc) return;
    const opening = node.openingElement;
    const name = opening.name;
    if (!isTaggableJsxName(name)) return;
    let text = alreadyTagged(opening)
      ? ''
      : ` data-slide-loc="${node.loc.start.line}:${node.loc.start.column}"`;
    if (revision) {
      if (editorActionTarget(node)) text += ` ${EDITOR_ACTION_SLIDE_ATTR}="${slideId}"`;
      text += ` ${EDITOR_ACTION_REVISION_ATTR}="${revision}"`;
    }
    if (text) insertions.push({ offset: name.end ?? 0, text });
  });

  if (insertions.length === 0) return null;
  insertions.sort((a, b) => b.offset - a.offset);
  let next = code;
  for (const ins of insertions) {
    next = next.slice(0, ins.offset) + ins.text + next.slice(ins.offset);
  }
  return next;
}

export type LocTagsPluginOptions = {
  userCwd: string;
  slidesDir?: string;
  editorActionBroadcasts?: boolean;
};

// Vite normally hands `id` to plugins with forward slashes, but other
// plugins or virtual modules can pass through Windows-style paths.
// Compare both sides in POSIX shape so the match doesn't depend on
// which separator the caller happened to use.
function isSlideSourceFile(id: string, slidesRootPosix: string): boolean {
  const filePath = id.split(/[?#]/)[0].replace(/\\/g, '/');
  if (!filePath.startsWith(`${slidesRootPosix}/`)) return false;
  if (!/\.(tsx|jsx)$/.test(filePath)) return false;
  if (filePath.endsWith('.d.ts') || /\.test\.(tsx|jsx)$/.test(filePath)) return false;
  const rel = filePath.slice(slidesRootPosix.length + 1);
  return rel.includes('/');
}

export function locTagsPlugin(opts: LocTagsPluginOptions): Plugin {
  const slidesRoot = path.resolve(opts.userCwd, opts.slidesDir ?? 'slides').replace(/\\/g, '/');
  return {
    name: 'open-slide:loc-tags',
    apply: (_config, { command }) =>
      command === 'serve' || process.env.VITE_BUTTONS_WORKER_EDITOR === 'true',
    // Must run before @vitejs/plugin-react so the JSX transform
    // sees our injected attributes.
    enforce: 'pre',
    transform(code, id) {
      if (!isSlideSourceFile(id, slidesRoot)) return null;
      const [slideId, entry, ...rest] = id
        .split(/[?#]/)[0]
        .replace(/\\/g, '/')
        .slice(slidesRoot.length + 1)
        .split('/');
      const broadcast =
        opts.editorActionBroadcasts &&
        !rest.length &&
        /^index\.[jt]sx?$/.test(entry) &&
        SLIDE_ID_RE.test(slideId);
      const instance = broadcast ? editorSlideInstance(slidesRoot, slideId) : undefined;
      const revision = broadcast ? editorSourceRevision(code, instance) : undefined;
      const next = injectLocTags(code, broadcast ? slideId : undefined, revision);
      if (revision) {
        const editor = {
          revision,
          layout: editorSourceRevision(pageLayoutOfSource(code), instance),
        };
        return {
          code: `${next ?? code}\nexport const __openSlideEditor = ${JSON.stringify(editor)};\n`,
          map: null,
        };
      }
      return next === null ? null : { code: next, map: null };
    },
  };
}
