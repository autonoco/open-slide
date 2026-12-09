import { strFromU8 } from 'fflate';
import { describe, expect, it } from 'vitest';
import { googleTypeface } from './fonts';
import { buildPptxFiles } from './ooxml';
import type { Paragraph, RunStyle, TextNode } from './scene';

const style: RunStyle = {
  font: 'Inter',
  sizePx: 40,
  weight: 400,
  bold: false,
  italic: false,
  underline: false,
  strike: false,
  color: { r: 0, g: 0, b: 0, a: 1 },
  letterSpacingPx: 0,
  baselineShift: null,
  shadow: null,
  outline: null,
};

function paragraph(over: Partial<Paragraph> = {}, runStyle: RunStyle = style): Paragraph {
  return {
    align: 'l',
    lineSpacingPx: 48,
    endSizePx: 40,
    normalLineHeight: 1.21,
    bullet: null,
    marginLeftPx: 0,
    indentPx: 0,
    lines: [{ runs: [{ text: 'Revenue', style: runStyle }], sizePx: 40 }],
    ...over,
  };
}

function text(over: Partial<TextNode> = {}): TextNode {
  return {
    kind: 'text',
    name: 'Text',
    box: { x: 100, y: 10, w: 100, h: 80 },
    rotationDeg: 0,
    flipV: false,
    paragraphs: [paragraph()],
    ...over,
  };
}

function slideXml(nodes: TextNode[], target?: 'google-slides'): string[] {
  const files = buildPptxFiles(
    { images: [], slides: [{ background: null, notes: null, nodes }] },
    target ? { target } : {},
  );
  return strFromU8(files['ppt/slides/slide1.xml']).match(/<p:sp>.*?<\/p:sp>/g) ?? [];
}

describe('google-slides target', () => {
  it('leaves the default PowerPoint output unchanged', () => {
    const [shape] = slideXml([text()]);
    expect(shape).toContain('<a:off x="635000" y="63500"/><a:ext cx="635000" cy="508000"/>');
    expect(shape).toContain('<a:bodyPr wrap="none"');
    expect(shape).toContain('<a:lnSpc><a:spcPts val="2400"/></a:lnSpc>');
    expect(shape).toContain('<a:latin typeface="Inter"/>');
  });

  it('widens text boxes by at least 0.6 em, anchored by alignment', () => {
    const shapes = slideXml(
      (['l', 'ctr', 'r'] as const).map((align) => text({ paragraphs: [paragraph({ align })] })),
      'google-slides',
    );
    // 8% of 100px is 8px, below 0.6 em of 40px, so each box gains 24px.
    const xs = [635000, 558800, 482600];
    shapes.forEach((shape, i) => {
      expect(shape).toContain(`<a:off x="${xs[i]}" y="63500"/><a:ext cx="787400" cy="508000"/>`);
      expect(shape).toContain('<a:bodyPr wrap="square"');
    });
  });

  it('widens wide boxes by 8%', () => {
    const [shape] = slideXml([text({ box: { x: 100, y: 10, w: 1000, h: 80 } })], 'google-slides');
    expect(shape).toContain('<a:off x="635000" y="63500"/><a:ext cx="6858000" cy="508000"/>');
  });

  it('keeps the aligned edge of rotated text in place', () => {
    const [shape] = slideXml(
      [text({ box: { x: 100, y: 10, w: 500, h: 80 }, rotationDeg: 90 })],
      'google-slides',
    );
    // 40px of slack moves the center 20px down the rotated text axis.
    expect(shape).toContain(
      '<a:xfrm rot="5400000"><a:off x="508000" y="190500"/><a:ext cx="3429000" cy="508000"/>',
    );
  });

  it('writes line spacing as a percentage of the face normal line height', () => {
    const [shape] = slideXml([text()], 'google-slides');
    // 48px over 40px × 1.21 is 99.17% of normal.
    expect(shape).toContain('<a:lnSpc><a:spcPct val="99174"/></a:lnSpc>');
  });

  it('keeps point spacing when the face was not measured', () => {
    const [shape] = slideXml(
      [text({ paragraphs: [paragraph({ normalLineHeight: Number.NaN })] })],
      'google-slides',
    );
    expect(shape).toContain('<a:lnSpc><a:spcPts val="2400"/></a:lnSpc>');
  });

  it('puts the weight in the typeface name', () => {
    const runs = [300, 400, 700, 800].map((weight) =>
      text({ paragraphs: [paragraph({}, { ...style, weight, bold: weight >= 600 })] }),
    );
    const shapes = slideXml(runs, 'google-slides');
    expect(shapes[0]).toContain('<a:latin typeface="Inter Light"/>');
    expect(shapes[0]).not.toContain('b="1"');
    expect(shapes[1]).toContain('<a:latin typeface="Inter"/>');
    expect(shapes[1]).not.toContain('b="1"');
    expect(shapes[2]).toContain('<a:latin typeface="Inter"/>');
    expect(shapes[2]).toContain('b="1"');
    expect(shapes[3]).toContain('<a:latin typeface="Inter ExtraBold"/>');
    expect(shapes[3]).not.toContain('b="1"');
  });
});

describe('googleTypeface', () => {
  it('rounds to the nearest named weight', () => {
    expect(googleTypeface('Unbounded', 250)).toEqual({ typeface: 'Unbounded Light', bold: false });
    expect(googleTypeface('Unbounded', 450)).toEqual({
      typeface: 'Unbounded Medium',
      bold: false,
    });
    expect(googleTypeface('Unbounded', 950)).toEqual({ typeface: 'Unbounded Black', bold: false });
    expect(googleTypeface('Unbounded', 50)).toEqual({ typeface: 'Unbounded Thin', bold: false });
  });

  it('keeps core faces on the bold flag', () => {
    expect(googleTypeface('Arial', 300)).toEqual({ typeface: 'Arial', bold: false });
    expect(googleTypeface('Courier New', 600)).toEqual({ typeface: 'Courier New', bold: true });
  });
});
