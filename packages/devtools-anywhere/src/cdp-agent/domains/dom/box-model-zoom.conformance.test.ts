// DOM.getBoxModel and DOM.getContentQuads against Chrome's under CSS zoom: on the root element
// (the page scrolled) and on an intermediate ancestor or the element itself, combined with
// transforms, a scroller, an inline element and same-origin iframes (zoomed inside or zoomed as an
// element).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Protocol } from 'devtools-protocol';
import { launch, openPage, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, Side, TestPage } from '../../../../test-support/conformance.ts';
import { PAGE_WAIT_LIMIT } from '../../../../test-support/until.ts';

let env: Env | undefined;
const pages: Record<'root' | 'inner', TestPage | undefined> = { root: undefined, inner: undefined };

// The same elements on both pages; on `root` the root element is zoomed, on `inner` only the
// ancestors and elements that say so.
const BODY = `<div style="position:absolute;left:20px;top:20px">
  <div id="z-plain" style="width:100px;height:30px;padding:5px;border:3px solid;margin:4px"></div>
  <div style="zoom:2;padding:1px"><div id="z-mid" style="width:33px;height:11px;padding:3px;border:1px solid;margin:2px"></div></div>
  <div id="z-own" style="zoom:0.8;width:70px;height:20px;padding:7px;border:5px solid;margin:3px"></div>
  <div style="zoom:1.25"><div id="z-turned" style="width:40px;height:20px;padding:2px;border:3px solid;margin:5px;transform:rotate(20deg)"></div></div>
  <div style="transform:rotate(-10deg)"><div style="zoom:1.5"><div id="z-under-turn" style="width:40px;height:20px;padding:4px;border:2px solid;margin:3px"></div></div></div>
  <div style="zoom:1.3;height:60px;width:120px;overflow:auto;border:2px solid"><div style="height:300px"><div id="z-scrolled" style="margin-top:120px;width:50px;height:10px;padding:3px;border:1px solid"></div></div></div>
  <div style="zoom:1.5;width:120px"><span id="z-inline" style="padding:2px;border:1px solid">some words that wrap over lines</span></div>
  <div style="zoom:1.25"><svg id="z-svg" width="100" height="60" viewBox="0 0 50 30" style="padding:2px;border:3px solid;margin:4px"><rect id="z-svg-rect" x="5" y="4" width="20" height="10" stroke="black" stroke-width="2"/></svg></div>
  <div style="zoom:1.25;transform:rotate(10deg);width:150px"><svg id="z-svg-turned" width="100" height="60" style="padding:2px;border:3px solid"><rect id="z-svg-turned-rect" x="5" y="4" width="20" height="10"/></svg></div>
  <div style="position:relative;zoom:1.5;border:4px solid;padding:3px;width:120px;height:80px;overflow:auto"><div style="height:200px"><div id="z-in-positioned" style="margin-top:30px;width:30px;height:10px;padding:2px;border:1px solid;transform:rotate(15deg)"></div></div></div>
  <div id="z-self-turned" style="zoom:1.5;width:40px;height:20px;padding:2px;border:3px solid;margin:4px;transform:rotate(25deg) translate(5px,3px);transform-origin:20% 70%"></div>
  <div style="zoom:1.25;perspective:200px;perspective-origin:30% 40%;width:150px;height:80px"><div id="z-3d" style="width:60px;height:40px;margin:10px;transform:rotateY(35deg)"><span id="z-text-host">text</span></div></div>
  <div id="z-fixed" style="position:fixed;left:300px;top:40px;zoom:1.2;width:50px;height:20px;border:2px solid;padding:3px;transform:rotate(10deg)"></div>
  <div style="container-type:size;width:200px;height:10px"><div id="z-fixed-cs" style="position:fixed;left:30px;top:20px;zoom:1.2;width:40px;height:15px;border:2px solid;transform:rotate(10deg)"></div></div>
  <div style="container-type:inline-size;width:200px;height:10px"><div id="z-fixed-cqi" style="position:fixed;left:30px;top:20px;zoom:1.2;width:40px;height:15px;border:2px solid;transform:rotate(10deg)"></div></div>
  <div style="content-visibility:auto;width:200px;height:10px"><div id="z-fixed-cv" style="position:fixed;left:30px;top:20px;zoom:1.2;width:40px;height:15px;border:2px solid;transform:rotate(10deg)"></div></div>
  <div style="will-change:contain;width:200px;height:10px"><div id="z-fixed-wc" style="position:fixed;left:30px;top:20px;zoom:1.2;width:40px;height:15px;border:2px solid;transform:rotate(10deg)"></div></div>
  <iframe id="z-frame-turned" style="zoom:1.2;transform:rotate(6deg);width:160px;height:80px;border:3px solid" srcdoc="<body style='margin:4px'><div id='z-deep-turned' style='width:30px;height:12px;padding:2px;border:2px solid'></div></body>"></iframe>
  <iframe id="z-frame" style="zoom:1.2;width:200px;height:120px;border:4px solid;padding:3px" srcdoc="<html style='zoom:1.5'><body style='margin:5px'><div id='z-deep' style='width:40px;height:12px;padding:2px;border:3px solid;margin:4px'></div></body></html>"></iframe>
</div>`;

setUpAndTearDown(
  async () => {
    env = await launch();
    for (const which of ['root', 'inner'] as const) {
      const t = await openPage(env, []);
      pages[which] = t;
      await t.page.setViewport({ width: 800, height: 600 });
      await t.page.evaluate(
        (body, zoomRoot, limit) =>
          new Promise(resolve => {
            if (zoomRoot) document.documentElement.style.zoom = '1.5';
            document.body.style.minHeight = '2000px';
            document.body.insertAdjacentHTML('beforeend', body);
            const done = () => {
              scrollTo(0, 25);
              for (const [id, top] of [
                ['z-scrolled', 50],
                ['z-in-positioned', 20],
              ] as const) {
                const scroller = document.getElementById(id)?.parentElement?.parentElement;
                if (scroller) scroller.scrollTop = top;
              }
              resolve(null);
            };
            // Each iframe's document is in place once its element is.
            const loaded = () =>
              (
                [
                  ['z-frame', 'z-deep'],
                  ['z-frame-turned', 'z-deep-turned'],
                ] as const
              ).every(([frame, inner]) => {
                const el = document.getElementById(frame);
                return el instanceof HTMLIFrameElement && el.contentDocument?.getElementById(inner);
              });
            // A document that never comes in place fails the cases in it, not the setup.
            const until = Date.now() + limit;
            const wait = () => (loaded() || Date.now() > until ? done() : setTimeout(wait, 20));
            wait();
          }),
        BODY,
        which === 'root',
        PAGE_WAIT_LIMIT
      );
    }
  },
  () => env?.close()
);

function find(node: Protocol.DOM.Node, id: string): Protocol.DOM.Node | null {
  if (node.attributes?.some((v, i) => i % 2 === 0 && v === 'id' && node.attributes?.[i + 1] === id)) return node;
  for (const child of [...(node.children ?? []), ...(node.contentDocument ? [node.contentDocument] : [])]) {
    const hit = find(child, id);
    if (hit) return hit;
  }
  return null;
}

async function backendId(side: Side, id: string) {
  const { root } = await side.send('DOM.getDocument', { depth: -1, pierce: true });
  const node = find(root, id);
  assert.ok(node, id);
  return node.backendNodeId;
}

const close = (ours: number[], chrome: number[], what: string) => {
  assert.equal(ours.length, chrome.length, what);
  ours.forEach((v, i) => assert.ok(Math.abs(v - (chrome[i] ?? NaN)) <= 0.5, `${what}[${i}]: ${v} vs ${chrome[i]}`));
};

for (const which of ['root', 'inner'] as const)
  for (const id of [
    'z-plain',
    'z-mid',
    'z-own',
    'z-turned',
    'z-under-turn',
    'z-scrolled',
    'z-inline',
    'z-svg',
    'z-svg-rect',
    'z-svg-turned',
    'z-svg-turned-rect',
    'z-in-positioned',
    'z-self-turned',
    'z-3d',
    'z-fixed',
    'z-fixed-cs',
    'z-fixed-cqi',
    'z-fixed-cv',
    'z-fixed-wc',
    'z-deep',
    'z-deep-turned',
  ]) {
    test(`getBoxModel and getContentQuads match Chrome under zoom (${which}): ${id}`, async () => {
      const t = pages[which];
      assert.ok(t);
      const ours = await t.ours.send('DOM.getBoxModel', { backendNodeId: await backendId(t.ours, id) });
      const chrome = await t.chrome.send('DOM.getBoxModel', { backendNodeId: await backendId(t.chrome, id) });
      for (const box of ['border', 'padding', 'content', 'margin'] as const)
        close(ours.model[box], chrome.model[box], box);
      assert.equal(ours.model.width, chrome.model.width, 'width');
      assert.equal(ours.model.height, chrome.model.height, 'height');
      const oq = await t.ours.send('DOM.getContentQuads', { backendNodeId: await backendId(t.ours, id) });
      const cq = await t.chrome.send('DOM.getContentQuads', { backendNodeId: await backendId(t.chrome, id) });
      assert.equal(oq.quads.length, cq.quads.length, 'quads');
      oq.quads.forEach((q, i) => close(q, cq.quads[i] ?? [], 'quad'));
    });
  }

// Hit testing goes through the same frame mapping (pointInFrame): the point on screen at the
// center of a node in a zoomed iframe finds that node, as in Chrome.
for (const which of ['root', 'inner'] as const)
  test(`getNodeForLocation finds a node in a zoomed iframe (${which})`, async () => {
    const t = pages[which];
    assert.ok(t);
    // Where the node's center is on screen: the iframe's content box, then the node's place in its
    // document scaled by the iframe's zoom. The iframe sits below the viewport: brought into it,
    // and the page scrolled back afterwards for the other cases.
    const scrolled = await t.page.evaluate(() => scrollY);
    const point = await t.page.evaluate(() => {
      const frame = document.getElementById('z-frame');
      if (!(frame instanceof HTMLIFrameElement)) return null;
      frame.scrollIntoView({ block: 'center' });
      const el = frame.contentDocument?.getElementById('z-deep');
      if (!el) return null;
      const zoom = frame.currentCSSZoom;
      const style = getComputedStyle(frame);
      const f = frame.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      const inset = (side: string) =>
        (parseFloat(style.getPropertyValue(`border-${side}-width`)) +
          parseFloat(style.getPropertyValue(`padding-${side}`))) *
        zoom;
      return {
        // DOM.getNodeForLocation takes document coordinates: the page's scrolling added.
        x: Math.round(scrollX + f.left + inset('left') + (r.left + r.width / 2) * zoom),
        y: Math.round(scrollY + f.top + inset('top') + (r.top + r.height / 2) * zoom),
      };
    });
    assert.ok(point);
    const name = async (side: Side, backendNodeId: number) => {
      const { node } = await side.send('DOM.describeNode', { backendNodeId });
      const at = node.attributes?.indexOf('id') ?? -1;
      return at < 0 ? node.nodeName : node.attributes?.[at + 1];
    };
    const chrome = await t.chrome.send('DOM.getNodeForLocation', point);
    const ours = await t.ours.send('DOM.getNodeForLocation', point);
    try {
      assert.equal(await name(t.chrome, chrome.backendNodeId), 'z-deep');
      assert.equal(await name(t.ours, ours.backendNodeId), 'z-deep');
    } finally {
      await t.page.evaluate(y => scrollTo(0, y), scrolled);
    }
  });

// A text node's quads (its line boxes) under a zoomed perspective and a 3D rotation. Chrome is
// asked first: our 3D measurement switches transforms off for a moment with an animation, and until
// the next frame Chrome maps text through that animation's state.
for (const which of ['root', 'inner'] as const)
  test(`getContentQuads of a text node matches Chrome under zoom (${which})`, async () => {
    const t = pages[which];
    assert.ok(t);
    const text = async (side: Side) => {
      const { root } = await side.send('DOM.getDocument', { depth: -1, pierce: true });
      const node = find(root, 'z-text-host')?.children?.[0];
      assert.equal(node?.nodeType, 3);
      return node.backendNodeId;
    };
    const chrome = await t.chrome.send('DOM.getContentQuads', { backendNodeId: await text(t.chrome) });
    const ours = await t.ours.send('DOM.getContentQuads', { backendNodeId: await text(t.ours) });
    assert.equal(ours.quads.length, chrome.quads.length, 'quads');
    ours.quads.forEach((q, i) => close(q, chrome.quads[i] ?? [], 'quad'));
  });
