// DOM.getBoxModel and DOM.getContentQuads against Chrome's under CSS zoom: on the root element
// (the page scrolled) and on an intermediate ancestor or the element itself, combined with
// transforms, a scroller, an inline element and same-origin iframes (zoomed inside or zoomed as an
// element).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Protocol } from 'devtools-protocol';
import { launch, openPage, setUpAndTearDown } from '../../../../test-support/conformance.ts';
import type { Env, Side, TestPage } from '../../../../test-support/conformance.ts';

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
        (body, zoomRoot) =>
          new Promise(resolve => {
            if (zoomRoot) document.documentElement.style.zoom = '1.5';
            document.body.style.minHeight = '2000px';
            document.body.insertAdjacentHTML('beforeend', body);
            const frame = document.getElementById('z-frame');
            if (!(frame instanceof HTMLIFrameElement)) return resolve(null);
            const done = () => {
              scrollTo(0, 25);
              const scroller = document.getElementById('z-scrolled')?.parentElement?.parentElement;
              if (scroller) scroller.scrollTop = 50;
              resolve(null);
            };
            if (frame.contentDocument?.readyState === 'complete' && frame.contentDocument.getElementById('z-deep'))
              done();
            else frame.onload = done;
          }),
        BODY,
        which === 'root'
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
    'z-deep',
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
