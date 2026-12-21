// A node's highlight as Blink hands it to Chrome's overlay, whose drawHighlight draws it
// (InspectorHighlight in inspector_highlight.cc, Chrome 159): the content, padding, border and
// margin boxes as paths, which the overlay fills each minus the one inside it; an SVG shape's own
// quads; a text node's line boxes, united; and the label's element info (BuildElementInfo,
// BuildTextNodeInfo, AppendStyleInfo), with the contrast of a lone text child (InspectorContrast).
import type { Protocol } from 'devtools-protocol';
import { documentOf, isElement, isText, styleOf } from '../../../core/realm';
import { boxModel } from '../../dom/dom';
import { svgHighlightQuads, textHighlightBox } from '../../dom/box-model';
import { backgroundsBehind } from '../../css/color';
import type { DrawCall } from '../drawing';
import type { FrameAccessibility } from './frame';

type RGBA = Protocol.DOM.RGBA;
type Quad = number[];

/** A config's color as Blink parses it (ParseColor): none is transparent, the alpha in 255ths. */
function parse(c: RGBA | undefined): [number, number, number, number] {
  if (!c) return [0, 0, 0, 0];
  const a = c.a === undefined ? 1 : Math.min(Math.max(c.a, 0), 1);
  return [c.r, c.g, c.b, Math.trunc(a * 255)];
}

/** A color as Blink serializes it for the overlay (Color::SerializeAsCSSColor). */
export function blinkColor(c: RGBA | undefined): string {
  const [r, g, b, a] = parse(c);
  return a === 255 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${Number((a / 255).toFixed(6))})`;
}

/** Whether a color is Blink's Color::kTransparent, which leaves an outline out: transparent black only. */
const isTransparent = (c: RGBA | undefined) => parse(c).every(v => v === 0);

/** A quad as Blink's path. */
export const quadPath = (q: Quad) => ['M', q[0], q[1], 'L', q[2], q[3], 'L', q[4], q[5], 'L', q[6], q[7], 'Z'];

/** A path of the highlight (AppendQuad): its fill, its outline when not transparent, its name. */
export function quadEntry(q: Quad, fill: RGBA | undefined, outline?: RGBA, name?: string) {
  return {
    path: quadPath(q),
    fillColor: blinkColor(fill),
    ...(isTransparent(outline) ? {} : { outlineColor: blinkColor(outline) }),
    ...(name ? { name } : {}),
  };
}

/** What a highlight's colors are taken from: a config's, and the content box's outline (frames'). */
export interface BoxColors {
  contentColor?: RGBA | undefined;
  paddingColor?: RGBA | undefined;
  borderColor?: RGBA | undefined;
  marginColor?: RGBA | undefined;
  contentOutlineColor?: RGBA | undefined;
}

/** A highlight's config as the node's highlight reads it: highlightFrame's sets the outline too. */
export type HighlightColors = Omit<Protocol.Overlay.HighlightConfig, keyof BoxColors> & BoxColors;

/** Whether `el` has a layout object, as the page can tell: a box, or text in one. */
function hasLayout(node: Element | Text): boolean {
  if (isText(node)) return textHighlightBox(node) !== null;
  if (!node.isConnected) return false;
  return node.getClientRects().length > 0 || svgHighlightQuads(node) !== null;
}

/** Whether `el` is skipped by content-visibility (a display lock): hidden, or auto off screen. */
function isLocked(el: Element): boolean {
  const style = styleOf(el);
  // An inline box takes no containment: no lock.
  if (style.display === 'inline' || style.display === 'contents') return false;
  const cv = style.getPropertyValue('content-visibility');
  if (cv === 'hidden') return true;
  if (cv !== 'auto' || !el.checkVisibility({ contentVisibilityAuto: true })) return false;
  const child = el.firstElementChild;
  return !!child && child.checkVisibility() && !child.checkVisibility({ contentVisibilityAuto: true });
}

/** The flat tree's parent of a node, its slot or host included. */
function parentOf(node: Node): Element | null {
  const slot = isElement(node) || isText(node) ? node.assignedSlot : null;
  if (slot) return slot;
  const parent = node.parentNode;
  if (!parent) return null;
  if (parent.nodeType === 11) return (parent as ShadowRoot).host ?? null;
  return isElement(parent) ? parent : null;
}

/** How content-visibility hides a node, as Chrome tells its overlay (DetermineContentVisibilityState). */
export type Visibility = 'none' | 'isLocked' | 'isLockedAncestor';

/**
 * The node Chrome highlights for `node`: the highest ancestor that locks it, if any, else itself;
 * with how content-visibility hides it.
 */
export function visibleNode(node: Element | Text): { node: Element | Text; visibility: Visibility } {
  let highest: Element | null = null;
  for (let p = parentOf(node); p; p = parentOf(p)) if (isLocked(p)) highest = p;
  if (highest) return { node: highest, visibility: 'isLockedAncestor' };
  return { node, visibility: isElement(node) && isLocked(node) ? 'isLocked' : 'none' };
}

/** The four boxes' paths of a node (AppendNodeHighlight); an SVG shape's quads; none without a box. */
export function boxPaths(node: Element | Text, colors: BoxColors) {
  if (!hasLayout(node)) return [];
  if (isText(node)) {
    const box = textHighlightBox(node);
    if (!box) return [];
    return [
      quadEntry(box.quad, colors.contentColor, colors.contentOutlineColor, 'content'),
      quadEntry(box.quad, colors.paddingColor, undefined, 'padding'),
      quadEntry(box.quad, colors.borderColor, undefined, 'border'),
      quadEntry(box.quad, colors.marginColor, undefined, 'margin'),
    ];
  }
  const svg = svgHighlightQuads(node);
  if (svg) return svg.map(q => quadEntry(q, colors.contentColor, colors.contentOutlineColor));
  const model = boxModel(node);
  return [
    quadEntry(model.content, colors.contentColor, colors.contentOutlineColor, 'content'),
    quadEntry(model.padding, colors.paddingColor, undefined, 'padding'),
    quadEntry(model.border, colors.borderColor, undefined, 'border'),
    quadEntry(model.margin, colors.marginColor, undefined, 'margin'),
  ];
}

/** A float as Blink's String::Number writes it: six significant digits at most. */
const number = (n: number) => String(Number(n.toPrecision(6)));

/** A LayoutUnit as it writes itself: in 64ths of a pixel, all of them. */
const layoutUnit = (n: number) => String(Math.round(n * 64) / 64);

/**
 * Whether Blink deems an element keyboard focusable (Element::IsKeyboardFocusable), as the page
 * can tell: in the sequential focus order, and not disabled or inert.
 */
function keyboardFocusable(el: Element): boolean {
  const tabIndex = Reflect.get(el, 'tabIndex');
  if (typeof tabIndex !== 'number' || tabIndex < 0) return false;
  if (el.matches(':disabled') || el.closest('[inert]')) return false;
  return true;
}

const REPLACED: Record<string, string> = {
  img: 'LayoutImage',
  video: 'LayoutVideo',
  audio: 'LayoutMedia',
  canvas: 'LayoutHTMLCanvas',
  iframe: 'LayoutIFrame',
  embed: 'LayoutEmbeddedContent',
  object: 'LayoutEmbeddedContent',
  br: 'LayoutBR',
  textarea: 'LayoutTextControlMultiLine',
};

const SVG: Record<string, string> = {
  rect: 'LayoutSVGRect',
  circle: 'LayoutSVGEllipse',
  ellipse: 'LayoutSVGEllipse',
  path: 'LayoutSVGPath',
  line: 'LayoutSVGPath',
  polyline: 'LayoutSVGPath',
  polygon: 'LayoutSVGPath',
  text: 'LayoutSVGText',
  image: 'LayoutSVGImage',
  foreignObject: 'LayoutSVGForeignObject',
  svg: 'LayoutSVGViewportContainer',
};

/**
 * The name of an element's layout object (LayoutObject::GetName) as its display tells it, which
 * the label shows as a grid or flex icon: the common ones only (the page cannot see the tree).
 */
function layoutObjectName(el: Element, style: CSSStyleDeclaration): string {
  if (el.namespaceURI === 'http://www.w3.org/2000/svg')
    return el.localName === 'svg' && !(el as SVGElement).ownerSVGElement
      ? 'LayoutSVGRoot'
      : (SVG[el.localName] ?? 'LayoutSVGContainer');
  const display = style.display.split(' ');
  if (display.includes('flex') || display.includes('inline-flex')) return 'LayoutFlexibleBox';
  if (display.includes('grid') || display.includes('inline-grid')) return 'LayoutGrid';
  const replaced = REPLACED[el.localName];
  if (replaced) return replaced;
  if (el.localName === 'input')
    return ['text', 'search', 'email', 'url', 'tel', 'password', 'number'].includes(Reflect.get(el, 'type') as string)
      ? 'LayoutTextControlSingleLine'
      : 'LayoutBlockFlow';
  if (display.includes('table') || display.includes('inline-table')) return 'LayoutTable';
  if (display.includes('table-cell')) return 'LayoutTableCell';
  if (display.includes('table-row')) return 'LayoutTableRow';
  if (display.includes('list-item')) return 'LayoutListItem';
  if (display[0] === 'inline' && display.length === 1) return 'LayoutInline';
  return 'LayoutBlockFlow';
}

/** The canvas that reads colors of other notations. */
let context: OffscreenCanvasRenderingContext2D | null | undefined;

/** An sRGB color's channels from its computed value, 0–255 and an alpha; through a canvas for other notations. */
function channels(value: string): [number, number, number, number] | null {
  const m = /^rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)$/.exec(value);
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
  try {
    // One of our own, out of the page's document.
    context ??= new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true });
    if (!context) return null;
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = value;
    context.fillRect(0, 0, 1, 1);
    const [r = 0, g = 0, b = 0, a = 0] = context.getImageData(0, 0, 1, 1).data;
    return [r, g, b, a / 255];
  } catch {
    return null;
  }
}

/** Blink's 8-bit alpha of a computed one. */
const alpha8 = (a: number) => Math.round(a * 255);
const hex = (n: number) => Math.round(n).toString(16).toUpperCase().padStart(2, '0');
/** A color as Blink's ToHEXA writes it. */
const toHexa = ([r, g, b, a]: [number, number, number, number]) => `#${hex(r)}${hex(g)}${hex(b)}${hex(alpha8(a))}`;
/** A color as Blink's ToRGBAList gives it: floats, as Skia's, the alpha as the style has it. */
const toRgbaList = ([r, g, b, a]: [number, number, number, number]) => [
  Math.fround(r / 255),
  Math.fround(g / 255),
  Math.fround(b / 255),
  Math.fround(a),
];

/** Whether a computed color is in a legacy color space (rgb(), the named and hex ones). */
const isLegacy = (value: string) => /^rgba?\(/.test(value);

/** The label's styles (AppendStyleInfo), and the contrast of the text in the element. */
function styleInfo(el: Element, algorithm: Protocol.Overlay.ContrastAlgorithm) {
  const style = styleOf(el);
  const computed: Record<string, unknown> = {};
  const hasText = Array.from(el.childNodes).some(isText);
  const names = [
    ...(hasText ? ['color', 'font-family', 'font-size', 'line-height'] : []),
    'padding',
    'margin',
    'background-color',
  ];
  for (const name of names) {
    const value = style.getPropertyValue(name);
    if (name === 'color' || name === 'background-color') {
      const c = channels(value);
      if (!c) continue;
      computed[`${name}-unclamped-rgba`] = toRgbaList(c);
      if (!isLegacy(value)) computed[`${name}-css-text`] = value;
      computed[name] = toHexa(c);
    } else computed[name] = value;
  }
  const info: Record<string, unknown> = { style: computed };
  // Like Chrome's, only an element whose one child is a text node (InspectorContrast).
  const only = el.firstChild;
  if (!only || !isText(only) || only.nextSibling) return info;
  const backgrounds = backgroundsBehind(el, style);
  const background = backgrounds?.length === 1 ? channels(backgrounds[0] ?? '') : null;
  if (!background) return info;
  let textOpacity = 1;
  // Of the boxes under the text, the element's and its ancestors': not display: contents ones, which have none.
  for (let node: Element | null = el; node; node = parentOf(node)) {
    const own = styleOf(node);
    if (own.display !== 'contents') textOpacity *= Number(own.opacity) || 0;
  }
  info['contrast'] = {
    fontSize: style.fontSize,
    fontWeight: style.fontWeight,
    backgroundColor: toHexa(background),
    backgroundColorUnclampedRgba: toRgbaList(background),
    backgroundColorCssText: backgrounds?.[0] ?? '',
    contrastAlgorithm: algorithm,
    textOpacity: Math.fround(textOpacity),
  };
  return info;
}

/** The label's data (BuildElementInfo, BuildTextNodeInfo, AppendStyleInfo). */
function elementInfo(
  node: Element | Text,
  config: HighlightColors,
  accessibility: FrameAccessibility | null
): Record<string, unknown> {
  if (isText(node)) {
    const box = textHighlightBox(node);
    return {
      nodeWidth: layoutUnit(box?.width ?? 0),
      nodeHeight: layoutUnit(box?.height ?? 0),
      tagName: '#text',
    };
  }
  const el = node;
  const isXhtml = documentOf(el).contentType === 'application/xhtml+xml';
  // Only styled elements' (HTML, SVG, MathML), folded to lower case in quirks mode, as Blink keeps them.
  const styled = /^http:\/\/www\.w3\.org\/(1999\/xhtml|2000\/svg|1998\/Math\/MathML)$/.test(el.namespaceURI ?? '');
  const quirks = documentOf(el).compatMode === 'BackCompat';
  const classes = styled ? [...new Set(Array.from(el.classList, c => (quirks ? c.toLowerCase() : c)))] : [];
  const style = styleOf(el);
  const rect = el.getBoundingClientRect();
  return {
    tagName: isXhtml ? el.nodeName : el.nodeName.toLowerCase(),
    idValue: el.id,
    ...(classes.length ? { className: classes.map(c => `.${c}`).join('') } : {}),
    // The bounding client rect's, transforms and fractions included.
    nodeWidth: number(rect.width),
    nodeHeight: number(rect.height),
    isKeyboardFocusable: keyboardFocusable(el),
    accessibleName: accessibility?.name ?? '',
    accessibleRole: accessibility?.role ?? '',
    layoutObjectName: layoutObjectName(el, style),
    ...(config.showStyles ? styleInfo(el, config.contrastAlgorithm ?? 'aa') : {}),
  };
}

/** What a node's highlight draws besides its boxes: Chrome's grid, flex and container parts. */
export type Parts = Record<string, unknown>;

/** A node's highlight, as {@link nodeHighlightCall} draws it. */
export interface NodeHighlight {
  /** The node drawn ({@link visibleNode}'s), and how content-visibility hides it. */
  node: Element | Text;
  visibility: Visibility;
  config: HighlightColors;
  /** Whether the label goes with it, as the config's showInfo allows. */
  info: boolean;
  /** The label's accessible name and role; null when not to be had. */
  accessibility: FrameAccessibility | null;
  /** Its grid, flex and container data (gridInfo, flexInfo, …). */
  parts?: Parts;
}

/**
 * The drawHighlight call of a node's highlight (InspectorHighlight::AsProtocolValue). Without the
 * accessible name and role (accessibility.js not loaded, or not to be had), the label leaves out
 * its accessibility section, which would show them empty.
 */
export function nodeHighlightCall({
  node,
  visibility,
  config,
  info,
  accessibility,
  parts = {},
}: NodeHighlight): DrawCall {
  const showAccessibilityInfo = config.showAccessibilityInfo !== false;
  const withInfo = info && config.showInfo === true && hasLayout(node);
  const label = withInfo
    ? {
        ...elementInfo(node, config, accessibility),
        ...(visibility === 'none' ? {} : { [visibility]: true }),
        showAccessibilityInfo: showAccessibilityInfo && (isText(node) || accessibility !== null),
      }
    : null;
  const formats = ['rgb', 'hsl', 'hwb', 'hex'];
  return [
    'drawHighlight',
    {
      paths: boxPaths(node, config),
      showRulers: config.showRulers === true,
      showExtensionLines: config.showExtensionLines === true,
      showAccessibilityInfo,
      colorFormat: formats.includes(config.colorFormat ?? '') ? config.colorFormat : 'hex',
      ...(label && { elementInfo: label }),
      ...parts,
    },
  ];
}

/** The drawHighlight call of highlightRect's and highlightQuad's quad (QuadHighlightTool). */
export function quadHighlightCall(q: Quad, color: RGBA | undefined, outline: RGBA | undefined): DrawCall {
  return [
    'drawHighlight',
    {
      paths: [quadEntry(q, color, outline)],
      showRulers: false,
      showExtensionLines: false,
      showAccessibilityInfo: true,
      colorFormat: 'hex',
    },
  ];
}
