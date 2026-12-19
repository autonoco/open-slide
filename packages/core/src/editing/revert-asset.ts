import * as t from '@babel/types';
import { parseSource, walkAll, walkJsx } from './babel-walk.ts';
import {
  type ApplyEditResult,
  applySplices,
  findImports,
  findJsxAttr,
  formatJsxAttrValue,
  type ImportInfo,
  readJsxStringAttr,
  type Splice,
  spliceRange,
} from './edit-ops.ts';

type ImgSrcUse = { element: t.JSXElement; identNode: t.Identifier };

function collectImgSrcUses(ast: t.File, identifier: string): ImgSrcUse[] {
  const uses: ImgSrcUse[] = [];
  walkJsx(ast, (n) => {
    if (!t.isJSXElement(n)) return;
    const opening = n.openingElement;
    if (!t.isJSXIdentifier(opening.name) || opening.name.name !== 'img') return;
    const src = findJsxAttr(opening, 'src');
    if (!src?.value) return;
    if (!t.isJSXExpressionContainer(src.value)) return;
    const expr = src.value.expression;
    if (!t.isIdentifier(expr) || expr.name !== identifier) return;
    uses.push({ element: n, identNode: expr });
  });
  return uses;
}

function readStyleNumericDim(opening: t.JSXOpeningElement, key: 'width' | 'height'): number | null {
  const style = findJsxAttr(opening, 'style');
  if (!style?.value) return null;
  if (!t.isJSXExpressionContainer(style.value)) return null;
  const obj = style.value.expression;
  if (!t.isObjectExpression(obj)) return null;
  for (const prop of obj.properties) {
    if (!t.isObjectProperty(prop)) continue;
    if (prop.computed) continue;
    const k = prop.key;
    const keyName = t.isIdentifier(k) ? k.name : t.isStringLiteral(k) ? k.value : null;
    if (keyName !== key) continue;
    const v = prop.value;
    if (t.isNumericLiteral(v) && Number.isFinite(v.value)) return v.value;
    return null;
  }
  return null;
}

function buildPlaceholderReplacement(
  local: string,
  hint: string,
  width: number | null,
  height: number | null,
): string {
  const parts: string[] = [`hint=${formatJsxAttrValue(hint)}`];
  if (width != null) parts.push(`width={${width}}`);
  if (height != null) parts.push(`height={${height}}`);
  return `<${local} ${parts.join(' ')} />`;
}

function planPlaceholderBinding(ast: t.File): { local: string; splice?: Splice } {
  const readKind = (n: t.ImportDeclaration | t.ImportSpecifier) => n.importKind === 'type';
  const imports = findImports(ast);
  let valueImport: ImportInfo | null = null;
  for (const imp of imports) {
    if (imp.source !== '@open-slide/core') continue;
    const declIsTypeOnly = readKind(imp.node);
    for (const spec of imp.node.specifiers) {
      if (!t.isImportSpecifier(spec)) continue;
      const imported = spec.imported;
      const name = t.isIdentifier(imported) ? imported.name : imported.value;
      if (name === 'ImagePlaceholder' && !declIsTypeOnly && !readKind(spec)) {
        let shadowed = false;
        walkAll(ast, (node) => {
          if (
            node !== spec.local &&
            node !== spec.imported &&
            t.isIdentifier(node) &&
            node.name === spec.local.name
          ) {
            shadowed = true;
          }
        });
        if (!shadowed) return { local: spec.local.name };
      }
    }
    if (!declIsTypeOnly && !valueImport) valueImport = imp;
  }
  const used = new Set<string>();
  walkAll(ast, (node) => {
    if (t.isIdentifier(node)) used.add(node.name);
  });
  let local = 'ImagePlaceholder';
  for (let suffix = 2; used.has(local); suffix++) local = `ImagePlaceholder${suffix}`;
  const specifier = local === 'ImagePlaceholder' ? local : `ImagePlaceholder as ${local}`;
  if (valueImport) {
    const node = valueImport.node;
    const lastSpec = node.specifiers[node.specifiers.length - 1];
    if (lastSpec && t.isImportSpecifier(lastSpec)) {
      const insertAt = lastSpec.end ?? 0;
      return { local, splice: { from: insertAt, to: insertAt, text: `, ${specifier}` } };
    }
    if (lastSpec && t.isImportDefaultSpecifier(lastSpec)) {
      const insertAt = lastSpec.end ?? 0;
      return { local, splice: { from: insertAt, to: insertAt, text: `, { ${specifier} }` } };
    }
  }
  return {
    local,
    splice: { from: 0, to: 0, text: `import { ${specifier} } from '@open-slide/core';\n` },
  };
}

type AssetImport = string | ((specifier: string) => boolean);

function matchesAssetImport(specifier: string, asset: AssetImport): boolean {
  return typeof asset === 'function'
    ? asset(specifier)
    : specifier === asset || specifier.startsWith(`${asset}?`);
}

export function managedAssetImports(source: string): string[] {
  const ast = parseSource(source);
  if (!ast) return [];
  return findImports(ast)
    .filter((item) => item.node.importKind !== 'type')
    .map((item) => item.source)
    .filter((specifier) => specifier.startsWith('@assets/') || specifier.startsWith('./assets/'));
}

export function hasAssetImport(source: string, assetPath: AssetImport): boolean {
  const ast = parseSource(source);
  if (!ast) return typeof assetPath === 'function' ? true : source.includes(assetPath);
  return findImports(ast).some((item) => matchesAssetImport(item.source, assetPath));
}

export function findAssetUsages(source: string, assetPath: AssetImport): number {
  const ast = parseSource(source);
  if (!ast) return 0;
  let count = 0;
  for (const item of findImports(ast)) {
    if (item.defaultIdent && matchesAssetImport(item.source, assetPath)) {
      count += collectImgSrcUses(ast, item.defaultIdent).length;
    }
  }
  return count;
}

export function findReferencedAssets(source: string, assetPaths: readonly string[]): Set<string> {
  const referenced = new Set<string>();
  if (assetPaths.length === 0) return referenced;
  const ast = parseSource(source);
  if (!ast) return referenced;
  const wanted = new Set(assetPaths);
  const identToPath = new Map<string, string>();
  const importLocals = new Set<t.Identifier>();
  for (const imp of findImports(ast)) {
    if (!imp.defaultIdent) continue;
    const matched = wanted.has(imp.source)
      ? imp.source
      : assetPaths.find((assetPath) => matchesAssetImport(imp.source, assetPath));
    if (!matched) continue;
    identToPath.set(imp.defaultIdent, matched);
    for (const spec of imp.node.specifiers) {
      if (t.isImportDefaultSpecifier(spec) && spec.local.name === imp.defaultIdent) {
        importLocals.add(spec.local);
      }
    }
  }
  if (identToPath.size === 0) return referenced;
  walkAll(ast, (n) => {
    if (!t.isIdentifier(n)) return;
    const p = identToPath.get(n.name);
    if (!p) return;
    if (importLocals.has(n)) return;
    referenced.add(p);
  });
  return referenced;
}

export function applyRevertAsset(source: string, assetPath: AssetImport): ApplyEditResult {
  const ast = parseSource(source);
  if (!ast) return { ok: false, status: 422, error: 'could not parse source' };

  const matches = findImports(ast).filter((item) => matchesAssetImport(item.source, assetPath));
  if (!matches.length) return { ok: true, source };
  const [target] = matches;
  if (matches.length !== 1 || !target.defaultIdent || target.node.specifiers.length !== 1) {
    return { ok: false, status: 422, error: 'Remove this asset import from the slide source.' };
  }
  const identifier = target.defaultIdent;

  const importLocal = (() => {
    for (const spec of target.node.specifiers) {
      if (t.isImportDefaultSpecifier(spec) && spec.local.name === identifier) return spec.local;
    }
    return null;
  })();

  const imgUses = collectImgSrcUses(ast, identifier);
  const allowed = new Set<t.Identifier>(imgUses.map((u) => u.identNode));
  if (importLocal) allowed.add(importLocal);

  let foreign = false;
  walkAll(ast, (n) => {
    if (t.isIdentifier(n) && n.name === identifier && !allowed.has(n)) foreign = true;
    if (t.isJSXOpeningElement(n)) {
      let name = n.name;
      while (t.isJSXMemberExpression(name)) name = name.object;
      if (
        t.isJSXIdentifier(name) &&
        name.name === identifier &&
        (t.isJSXMemberExpression(n.name) || !t.react.isCompatTag(name.name))
      ) {
        foreign = true;
      }
    }
  });
  if (foreign) {
    return {
      ok: false,
      status: 422,
      error: `cannot revert: '${identifier}' is referenced outside <img src={${identifier}}>`,
    };
  }

  const splices: Splice[] = [];
  const binding = imgUses.length ? planPlaceholderBinding(ast) : null;

  for (const use of imgUses) {
    const opening = use.element.openingElement;
    const hint = readJsxStringAttr(opening, 'alt') ?? '';
    const width = readStyleNumericDim(opening, 'width');
    const height = readStyleNumericDim(opening, 'height');
    splices.push(
      spliceRange(
        use.element,
        buildPlaceholderReplacement(binding?.local ?? 'ImagePlaceholder', hint, width, height),
      ),
    );
  }

  const importNode = target.node;
  const importFrom = importNode.start ?? 0;
  let importTo = importNode.end ?? 0;
  if (source[importTo] === '\n') importTo += 1;
  splices.push({ from: importFrom, to: importTo, text: '' });

  if (binding?.splice) splices.push(binding.splice);

  return applySplices(source, splices);
}
