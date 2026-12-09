import { parseFontFamilies } from './css';

type Platform = 'mac' | 'win' | 'other';

export type PptxTarget = 'powerpoint' | 'google-slides';

const GENERIC = new Set([
  'system-ui',
  '-apple-system',
  'blinkmacsystemfont',
  'ui-sans-serif',
  'ui-serif',
  'ui-monospace',
  'ui-rounded',
  'sans-serif',
  'serif',
  'monospace',
  'cursive',
  'fantasy',
  'math',
  'emoji',
  'fangsong',
]);

const GENERIC_MAP: Record<Platform, Record<string, string>> = {
  mac: {
    system: 'Helvetica Neue',
    sans: 'Helvetica',
    serif: 'Times New Roman',
    mono: 'Menlo',
    cursive: 'Apple Chancery',
    fantasy: 'Papyrus',
  },
  win: {
    system: 'Segoe UI',
    sans: 'Arial',
    serif: 'Times New Roman',
    mono: 'Consolas',
    cursive: 'Comic Sans MS',
    fantasy: 'Impact',
  },
  other: {
    system: 'Arial',
    sans: 'Arial',
    serif: 'Times New Roman',
    mono: 'Courier New',
    cursive: 'Comic Sans MS',
    fantasy: 'Impact',
  },
};

function detectPlatform(): Platform {
  if (typeof navigator === 'undefined') return 'other';
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const p = (nav.userAgentData?.platform ?? navigator.platform ?? '').toLowerCase();
  if (p.includes('mac') || p.includes('iphone') || p.includes('ipad')) return 'mac';
  if (p.includes('win')) return 'win';
  return 'other';
}

function mapGeneric(family: string, platform: Platform): string {
  return mapGenericTo(family, GENERIC_MAP[platform]);
}

function mapGenericTo(family: string, map: Record<string, string>): string {
  switch (family.toLowerCase()) {
    case 'system-ui':
    case '-apple-system':
    case 'blinkmacsystemfont':
    case 'ui-sans-serif':
    case 'ui-rounded':
      return map.system;
    case 'serif':
    case 'ui-serif':
    case 'fangsong':
      return map.serif;
    case 'monospace':
    case 'ui-monospace':
      return map.mono;
    case 'cursive':
      return map.cursive;
    case 'fantasy':
      return map.fantasy;
    case 'math':
      return 'Cambria Math';
    default:
      return map.sans;
  }
}

// Google Slides faces for generic keywords; Inter stands in for the platform UI face.
const GOOGLE_GENERIC: Record<string, string> = {
  system: 'Inter',
  sans: 'Arial',
  serif: 'Times New Roman',
  mono: 'Courier New',
  cursive: 'Comic Sans MS',
  fantasy: 'Impact',
};

// Faces Google Slides offers that are not Google Fonts families; each has only a
// regular and a bold weight there.
const GOOGLE_CORE_FACES = new Set([
  'arial',
  'comic sans ms',
  'courier new',
  'georgia',
  'impact',
  'times new roman',
  'trebuchet ms',
  'verdana',
]);

function isGoogleCoreFace(family: string): boolean {
  return GOOGLE_CORE_FACES.has(family.toLowerCase());
}

let webFonts: Set<string> | undefined;

// Families the deck loads itself. A loaded face that Google Slides lacks cannot be
// swapped silently, since the deck chose it on purpose.
function isWebFont(family: string): boolean {
  if (!webFonts) {
    webFonts = new Set();
    for (const face of document.fonts) {
      if (face.status === 'loaded') webFonts.add(face.family.replace(/["']/g, '').toLowerCase());
    }
  }
  return webFonts.has(family.toLowerCase());
}

const GOOGLE_FONTS_CSS = 'https://fonts.googleapis.com/css';
const GOOGLE_FONTS_STYLES =
  '100,200,300,400,500,600,700,800,900,100i,200i,300i,400i,500i,600i,700i,800i,900i';
const googleFontsCss = new Map<string, Promise<string | null>>();
const googleFonts = new Set<string>();

function googleFontsUrl(family: string): string {
  const name = encodeURIComponent(family).replace(/%20/g, '+');
  return `${GOOGLE_FONTS_CSS}?family=${name}:${GOOGLE_FONTS_STYLES}`;
}

let reachable: Promise<void> | undefined;

// A known family proves the API is reachable, so a failed request for another
// family means the API refused it rather than the network being down.
function assertGoogleFontsReachable(): Promise<void> {
  reachable ??= fetch(googleFontsUrl('Inter'))
    .then(
      (res) => {
        if (!res.ok) throw new Error(`Google Fonts answered ${res.status}`);
      },
      (err: unknown) => {
        throw new Error(`Google Fonts is unreachable: ${String(err)}`);
      },
    )
    .catch((err: unknown) => {
      reachable = undefined;
      throw err;
    });
  return reachable;
}

// The Google Fonts CSS API refuses a family it does not serve (a 400 without CORS
// headers, so the browser reports a failed fetch). Its families, with the core
// faces, are what Google Slides offers.
function fetchGoogleFontsCss(family: string): Promise<string | null> {
  const key = family.toLowerCase();
  let pending = googleFontsCss.get(key);
  if (!pending) {
    pending = assertGoogleFontsReachable().then(() =>
      fetch(googleFontsUrl(family)).then(
        async (res) => {
          if (!res.ok) throw new Error(`Google Fonts answered ${res.status} for "${family}"`);
          googleFonts.add(key);
          return res.text();
        },
        () => null,
      ),
    );
    // Keep only served CSS: a refusal and a dropped connection look the same here.
    pending.then(
      (css) => {
        if (css === null) googleFontsCss.delete(key);
      },
      () => googleFontsCss.delete(key),
    );
    googleFontsCss.set(key, pending);
  }
  return pending;
}

async function googleFamilyFor(stack: string, css: Set<string>): Promise<string> {
  for (const family of parseFontFamilies(stack)) {
    if (!family) continue;
    if (GENERIC.has(family.toLowerCase())) {
      const mapped = mapGenericTo(family, GOOGLE_GENERIC);
      if (isGoogleCoreFace(mapped)) return mapped;
      const text = await fetchGoogleFontsCss(mapped);
      if (!text) throw new Error(`Google Fonts does not serve "${mapped}"`);
      css.add(text);
      return mapped;
    }
    if (isGoogleCoreFace(family) && isFontAvailable(family)) return family;
    const text = await fetchGoogleFontsCss(family);
    if (text) {
      css.add(text);
      return family;
    }
    if (isFontAvailable(family) && isWebFont(family)) {
      throw new Error(
        `Google Slides has no "${family}": it is not a Google Fonts family. Use a Google Fonts family to export for Google Slides.`,
      );
    }
  }
  return GOOGLE_GENERIC.sans;
}

// SVG text is rasterized, and a raster cannot use the document's web fonts.
function hasText(el: Element): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  for (const node of el.childNodes) {
    if (node.nodeType === Node.TEXT_NODE && node.textContent?.trim()) return true;
  }
  return false;
}

/**
 * Google Slides renders only its core faces and Google Fonts families, so text is
 * measured in the face the export will write: loads each stack's first Google
 * family from Google Fonts and pins every element rendered in another face to it.
 * Returns a function that removes the loaded styles.
 */
export async function prepareGoogleFonts(frames: HTMLElement[]): Promise<() => void> {
  webFonts = undefined;
  // Read every element before pinning any: a pinned parent changes what its
  // children inherit.
  const elements = frames
    .flatMap((f) => [f, ...f.querySelectorAll('*')])
    .filter(hasText)
    .map((el) => {
      const cs = getComputedStyle(el);
      return { el, stack: cs.fontFamily, face: `${cs.fontStyle} ${cs.fontWeight} 16px` };
    });
  const css = new Set<string>();
  const targets = new Map<string, string>();
  for (const { stack } of elements) {
    if (!targets.has(stack)) targets.set(stack, await googleFamilyFor(stack, css));
  }
  const style = document.createElement('style');
  style.textContent = [...css].join('\n');
  document.head.appendChild(style);
  try {
    const loads = new Set<string>();
    for (const { el, stack, face } of elements) {
      const target = targets.get(stack) ?? GOOGLE_GENERIC.sans;
      const first = parseFontFamilies(stack).find(
        (f) => f && (GENERIC.has(f.toLowerCase()) || isFontAvailable(f)),
      );
      const generic = first ? GENERIC.has(first.toLowerCase()) : true;
      if (generic || first?.toLowerCase() !== target.toLowerCase()) {
        el.style.setProperty('font-family', `"${target}"`, 'important');
      }
      if (googleFonts.has(target.toLowerCase())) loads.add(`${face} "${target}"`);
    }
    await Promise.all([...loads].map((font) => document.fonts.load(font)));
  } catch (err) {
    style.remove();
    throw err;
  }
  return () => style.remove();
}

function genericFor(family: string, target: PptxTarget): string {
  return target === 'google-slides'
    ? mapGenericTo(family, GOOGLE_GENERIC)
    : mapGeneric(family, detectPlatform());
}

const PROBE_TEXT = 'mmmmmmmmmmlliWWwwIIi@#0123';
const availability = new Map<string, boolean>();
const resolved = new Map<string, string>();
let probeCtx: CanvasRenderingContext2D | null | undefined;

function probe(): CanvasRenderingContext2D | null {
  if (probeCtx === undefined) {
    probeCtx = document.createElement('canvas').getContext('2d');
  }
  return probeCtx;
}

function widthWith(ctx: CanvasRenderingContext2D, font: string): number {
  ctx.font = `72px ${font}`;
  return ctx.measureText(PROBE_TEXT).width;
}

export function isFontAvailable(family: string): boolean {
  const cached = availability.get(family);
  if (cached !== undefined) return cached;
  const ctx = probe();
  let available = false;
  if (ctx) {
    const quoted = `"${family.replace(/"/g, '')}"`;
    for (const base of ['monospace', 'serif', 'sans-serif']) {
      if (Math.abs(widthWith(ctx, `${quoted}, ${base}`) - widthWith(ctx, base)) > 0.01) {
        available = true;
        break;
      }
    }
  }
  availability.set(family, available);
  return available;
}

/**
 * PowerPoint needs one concrete family name, so pick the first entry of the CSS
 * stack that the browser can actually render, mapping generic keywords to the
 * target's default face.
 */
export function resolveFontFamily(stack: string, target: PptxTarget = 'powerpoint'): string {
  const key = `${target}\u0000${stack}`;
  const cached = resolved.get(key);
  if (cached) return cached;
  let result: string | null = null;
  for (const family of parseFontFamilies(stack)) {
    if (!family) continue;
    if (GENERIC.has(family.toLowerCase())) {
      result = genericFor(family, target);
      break;
    }
    if (target === 'google-slides') {
      if (!isGoogleCoreFace(family) && !googleFonts.has(family.toLowerCase())) continue;
    } else if (!isFontAvailable(family)) {
      continue;
    }
    result = family;
    break;
  }
  const out = result ?? genericFor('sans-serif', target);
  // Google families are confirmed per export, so only the PowerPoint answer is stable.
  if (target === 'powerpoint') resolved.set(key, out);
  return out;
}

const WEIGHT_NAMES: Record<number, string> = {
  100: 'Thin',
  200: 'ExtraLight',
  300: 'Light',
  500: 'Medium',
  600: 'SemiBold',
  800: 'ExtraBold',
  900: 'Black',
};

/**
 * Google Slides reads the weight from the typeface name ("Inter Light" imports as
 * Inter at 300); PPTX itself only carries a bold flag. Regular and bold keep the
 * plain family name, as do the core faces, which have no other weights.
 */
export function googleTypeface(
  family: string,
  weight: number,
): { typeface: string; bold: boolean } {
  if (isGoogleCoreFace(family)) return { typeface: family, bold: weight >= 600 };
  const rounded = Math.min(900, Math.max(100, Math.round(weight / 100) * 100));
  const name = WEIGHT_NAMES[rounded];
  if (name) return { typeface: `${family} ${name}`, bold: false };
  return { typeface: family, bold: rounded === 700 };
}
