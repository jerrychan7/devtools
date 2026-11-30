// The hinge and the display cutout, as Blink hands them to Chrome's overlay: a drawHighlight with
// one path each, in viewport coordinates (inspector_overlay_agent.cc, Hinge::Draw and
// DisplayCutout::Draw).
import type { Protocol } from 'devtools-protocol';

type RGBA = Protocol.DOM.RGBA;
type Path = (string | number)[];

const color = (c: RGBA) => `rgba(${c.r},${c.g},${c.b},${c.a ?? 1})`;

/** A drawHighlight's argument with one path, filled and maybe outlined. */
const highlight = (path: Path, fillColor: string, outline?: RGBA) => ({
  paths: [
    {
      path,
      fillColor,
      ...(outline && (outline.a ?? 1) > 0 ? { outlineColor: color(outline) } : {}),
    },
  ],
  showRulers: false,
  showExtensionLines: false,
  showAccessibilityInfo: true,
  colorFormat: 'hex',
});

/** The hinge, its rectangle in whole pixels already: dark gray unless given a color. */
export function hingeHighlight(config: Protocol.Overlay.HingeConfig) {
  const { x, y, width, height } = config.rect;
  const path = ['M', x, y, 'L', x + width, y, 'L', x + width, y + height, 'L', x, y + height, 'Z'];
  return highlight(path, config.contentColor ? color(config.contentColor) : 'rgba(38,38,38,1)', config.outlineColor);
}

/**
 * The cutout, black unless given a color. Chrome takes its numbers in whole pixels; a circle is
 * four cubic curves around cx, cy, the rectangle unused; the other shapes are the rectangle with
 * quadratic corners, the upper radius at the top and the lower at the bottom (a pill's border
 * radius for both, a rectangle's own radii if given), each at most half its shorter side.
 */
export function cutoutHighlight(config: Protocol.Overlay.DisplayCutoutConfig) {
  const int = (n: number | undefined) => Math.trunc(n ?? 0);
  const fill = config.contentColor ? color(config.contentColor) : 'rgba(0,0,0,1)';
  if (config.shape === 'circle') {
    const [cx, cy, r] = [int(config.cx), int(config.cy), int(config.radius)];
    const k = r * 0.5522847498;
    return highlight(
      [
        ['M', cx + r, cy],
        ['C', cx + r, cy + k, cx + k, cy + r, cx, cy + r],
        ['C', cx - k, cy + r, cx - r, cy + k, cx - r, cy],
        ['C', cx - r, cy - k, cx - k, cy - r, cx, cy - r],
        ['C', cx + k, cy - r, cx + r, cy - k, cx + r, cy],
        ['Z'],
      ].flat(),
      fill
    );
  }
  const [left, top, width, height] = [
    int(config.rect.x),
    int(config.rect.y),
    int(config.rect.width),
    int(config.rect.height),
  ];
  const [right, bottom] = [left + width, top + height];
  const max = Math.min(width, height) / 2;
  const pill = config.shape === 'pill';
  const u = Math.min(int(pill ? config.borderRadius : config.upperRadius), max);
  const l = Math.min(int(pill ? config.borderRadius : config.lowerRadius), max);
  return highlight(
    [
      ['M', left + u, top],
      ['L', right - u, top],
      ['Q', right, top, right, top + u],
      ['L', right, bottom - l],
      ['Q', right, bottom, right - l, bottom],
      ['L', left + l, bottom],
      ['Q', left, bottom, left, bottom - l],
      ['L', left, top + u],
      ['Q', left, top, left + u, top],
      ['Z'],
    ].flat(),
    fill
  );
}
