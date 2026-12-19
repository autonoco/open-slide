export type DesignPalette = {
  bg: string;
  text: string;
  accent: string;
};

export type DesignFonts = {
  display: string;
  body: string;
};

export type DesignTypeScale = {
  hero: number;
  body: number;
};

export type DesignSystem = {
  palette: DesignPalette;
  fonts: DesignFonts;
  typeScale: DesignTypeScale;
  radius: number;
};

export function designToCssVars(
  d: Partial<DesignSystem> | null | undefined,
): Record<string, string> {
  const palette = d?.palette;
  const fonts = d?.fonts;
  const typeScale = d?.typeScale;
  const radius =
    typeof d?.radius === 'number' && Number.isFinite(d.radius) ? d.radius : defaultDesign.radius;
  return {
    '--osd-bg': palette?.bg ?? defaultDesign.palette.bg,
    '--osd-text': palette?.text ?? defaultDesign.palette.text,
    '--osd-accent': palette?.accent ?? defaultDesign.palette.accent,
    '--osd-font-display': fonts?.display ?? defaultDesign.fonts.display,
    '--osd-font-body': fonts?.body ?? defaultDesign.fonts.body,
    '--osd-size-hero': `${typeScale?.hero ?? defaultDesign.typeScale.hero}px`,
    '--osd-size-body': `${typeScale?.body ?? defaultDesign.typeScale.body}px`,
    '--osd-radius': `${radius}px`,
  };
}

export function cssVarsToString(vars: Record<string, string>): string {
  return Object.entries(vars)
    .map(([k, v]) => `  ${k}: ${v};`)
    .join('\n');
}

export const defaultDesign: DesignSystem = {
  palette: {
    bg: '#f7f5f0',
    text: '#1a1814',
    accent: '#6d4cff',
  },
  fonts: {
    display: 'Georgia, "Times New Roman", serif',
    body: '-apple-system, BlinkMacSystemFont, "Inter", system-ui, sans-serif',
  },
  typeScale: {
    hero: 168,
    body: 36,
  },
  radius: 12,
};
