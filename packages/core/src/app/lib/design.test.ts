import { describe, expect, it } from 'vitest';
import { defaultDesign, designToCssVars } from './design.ts';

describe('designToCssVars', () => {
  it('fills missing design fields from defaultDesign instead of throwing', () => {
    expect(
      designToCssVars({
        palette: { bg: '#FAF7ED', text: '#073D37', accent: '#C9F47B' },
        fonts: { display: 'Georgia, serif', body: 'Arial, sans-serif' },
      }),
    ).toEqual({
      '--osd-bg': '#FAF7ED',
      '--osd-text': '#073D37',
      '--osd-accent': '#C9F47B',
      '--osd-font-display': 'Georgia, serif',
      '--osd-font-body': 'Arial, sans-serif',
      '--osd-size-hero': `${defaultDesign.typeScale.hero}px`,
      '--osd-size-body': `${defaultDesign.typeScale.body}px`,
      '--osd-radius': `${defaultDesign.radius}px`,
    });
  });

  it('handles nullish or empty design objects safely', () => {
    expect(designToCssVars(undefined)).toEqual(designToCssVars(defaultDesign));
    expect(designToCssVars({})).toEqual(designToCssVars(defaultDesign));
  });
});
