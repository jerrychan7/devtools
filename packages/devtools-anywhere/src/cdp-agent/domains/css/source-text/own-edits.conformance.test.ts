// The CSS domain's own edits go through the native CSSOM functions: not through functions the
// page put over them (nor our hooks), and not reported as the page's changes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Page } from 'puppeteer-core';
import { launch, setUpAndTearDown } from '../../../../../test-support/conformance.ts';
import type { Env } from '../../../../../test-support/conformance.ts';
import { PAGE_WAIT_LIMIT } from '../../../../../test-support/until.ts';

let env: Env | undefined;
let page: Page;

setUpAndTearDown(
  async () => {
    env = await launch();
    page = await env.browser.newPage();
    await page.goto(env.baseUrl + '/packages/devtools-anywhere/test-support/fixture.html');
    await page.evaluate(() => {
      const s = document.createElement('style');
      s.id = 'own';
      s.textContent = [
        ...Array.from({ length: 40 }, (_, i) => `.own${i} { top: ${i}px; }`),
        '@media screen { .m { top: 1px; } }',
        '@keyframes k { from { top: 0px; } }',
      ].join('\n');
      const constructed = new CSSStyleSheet();
      constructed.replaceSync('.c { top: 0px; }');
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, constructed];
      document.head.append(s);
    });
    await page.addScriptTag({ url: env.baseUrl + '/packages/devtools-anywhere/dist/devtools-anywhere.iife.js' });
  },
  () => env?.close()
);

test("the CSS domain's edits call none of the page's CSSOM functions, and report nothing", async () => {
  const seen = await page.evaluate(async limit => {
    const session = window.DevtoolsAnywhere.createCdpSession();
    const changed: string[] = [];
    const added: { styleSheetId: string; ownerNode?: number; length: number; isConstructed: boolean }[] = [];
    session.onMessage(m => {
      const msg = JSON.parse(m) as { method?: string; params?: { header?: (typeof added)[number] } };
      if (msg.method === 'CSS.styleSheetChanged') changed.push(msg.method);
      if (msg.method === 'CSS.styleSheetAdded' && msg.params?.header) added.push(msg.params.header);
    });
    const call = (method: string, params: object = {}) => session.call(method, params) as Promise<{ text?: string }>;
    await call('DOM.enable');
    await call('DOM.getDocument', { depth: -1 });
    await call('CSS.enable');
    await new Promise(r => setTimeout(r, 0));
    const sheet = (document.getElementById('own') as HTMLStyleElement).sheet as CSSStyleSheet;
    const styleSheetId = [...added].sort((a, b) => b.length - a.length)[0]?.styleSheetId as string;
    const constructedId = added.find(h => h.isConstructed)?.styleSheetId as string;
    const original = (await call('CSS.getStyleSheetText', { styleSheetId })).text ?? '';

    // The page's functions over the CSSOM's (and our hooks), counting their calls.
    let calls = 0;
    for (const [proto, name] of [
      [CSSStyleSheet.prototype, 'insertRule'],
      [CSSStyleSheet.prototype, 'deleteRule'],
      [CSSStyleSheet.prototype, 'replaceSync'],
      [CSSGroupingRule.prototype, 'insertRule'],
      [CSSGroupingRule.prototype, 'deleteRule'],
    ] as unknown as [Record<string, unknown>, string][]) {
      const f = proto[name] as (...args: unknown[]) => unknown;
      proto[name] = function (this: unknown, ...args: unknown[]) {
        calls++;
        return Reflect.apply(f, this, args);
      };
    }
    for (const [proto, name] of [
      [CSSStyleRule.prototype, 'selectorText'],
      [CSSStyleDeclaration.prototype, 'cssText'],
      [MediaList.prototype, 'mediaText'],
      [CSSKeyframeRule.prototype, 'keyText'],
    ] as [object, string][]) {
      const d = Object.getOwnPropertyDescriptor(proto, name) as PropertyDescriptor;
      Object.defineProperty(proto, name, {
        ...d,
        set(this: unknown, v: unknown) {
          calls++;
          d.set?.call(this, v);
        },
      });
    }

    // A rule changed in the middle: only it is replaced (the others stay the same objects).
    const first = sheet.cssRules[0];
    const middle = original.replace('.own20 { top: 20px; }', '.own20 { top: 21px; }\n.added { left: 0px; }');
    await call('CSS.setStyleSheetText', { styleSheetId, text: middle });
    const kept = sheet.cssRules[0] === first;
    // Back, then a style and a selector edited.
    await call('CSS.setStyleSheetText', { styleSheetId, text: original });
    const line = original.split('\n').indexOf('.own3 { top: 3px; }');
    await call('CSS.setStyleTexts', {
      edits: [
        {
          styleSheetId,
          range: { startLine: line, startColumn: 7, endLine: line, endColumn: 18 },
          text: ' left: 1px; ',
        },
      ],
    });
    await call('CSS.setRuleSelector', {
      styleSheetId,
      range: { startLine: line, startColumn: 0, endLine: line, endColumn: 5 },
      selector: '.mine',
    });
    // A media text, a keyframe key, a rule added, a constructed sheet's text.
    const lines = original.split('\n');
    const media = lines.findIndex(l => l.startsWith('@media'));
    await call('CSS.setMediaText', {
      styleSheetId,
      range: { startLine: media, startColumn: 7, endLine: media, endColumn: 13 },
      text: 'print',
    });
    const keyframes = lines.findIndex(l => l.startsWith('@keyframes'));
    await call('CSS.setKeyframeKey', {
      styleSheetId,
      range: { startLine: keyframes, startColumn: 15, endLine: keyframes, endColumn: 19 },
      keyText: '0%',
    });
    const before = lines.indexOf('.own5 { top: 5px; }');
    await call('CSS.addRule', {
      styleSheetId,
      ruleText: '.new {}',
      location: { startLine: before, startColumn: 0, endLine: before, endColumn: 0 },
    });
    await call('CSS.setStyleSheetText', { styleSheetId: constructedId, text: '.c { top: 1px; }' });
    const text = Array.from(sheet.cssRules, r => r.cssText);
    // Nothing reported for ours, told by order rather than by a wait: a change of the page made
    // after them is, and alone.
    const changes = async (count: number) => {
      for (let deadline = Date.now() + limit; changed.length < count && Date.now() < deadline;)
        await new Promise(r => setTimeout(r, 20));
      return { calls, changed: changed.length };
    };
    sheet.insertRule('.page {}');
    const page = await changes(1);
    // Its text no longer known: all the rules are replaced, natively too.
    await call('CSS.setStyleSheetText', { styleSheetId, text: original });
    const rules = sheet.cssRules.length;
    const constructed = document.adoptedStyleSheets.at(-1);
    constructed?.replaceSync('.c { top: 2px; }');
    return {
      kept,
      rules: text.length,
      third: text[3],
      at: text.slice(-2),
      page,
      after: { ...(await changes(2)), rules },
    };
  }, PAGE_WAIT_LIMIT);
  assert.deepEqual(seen, {
    kept: true,
    rules: 43,
    third: '.mine { left: 1px; }',
    at: ['@media print {\n  .m { top: 1px; }\n}', '@keyframes k { \n  0% { top: 0px; }\n}'],
    page: { calls: 1, changed: 1 },
    after: { calls: 2, changed: 2, rules: 42 },
  });
});
