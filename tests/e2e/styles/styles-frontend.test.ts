// The Styles pane of the DevTools frontend built from the official sources, against the in-page
// CDP agent: editing a value, unchecking and checking a property, adding and removing one,
// changing a selector and adding a rule, each checked in the page's computed style and in the
// style sheet's text. Skipped when the frontend has not been built.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ElementHandle, Frame, Page } from 'puppeteer-core';
import type { Env } from '../../support/browser.ts';
import {
  built,
  frontendHelpers,
  idle,
  openRealFrontend,
  skip,
  waitFor,
  setUpAndTearDown,
} from '../../support/real-frontend.ts';
import { WAIT_LIMIT } from '../../../packages/devtools-anywhere/test-support/until.ts';

let env: Env | undefined;
let page: Page;
let frontend: Frame;
const errors: string[] = [];
const { showView } = frontendHelpers(() => frontend);

// After the rule the first tests edit: an @container and the @keyframes of an animation.
const MORE =
  'body { container-type: inline-size }\n@container (min-width: 0px) { p.e2e { margin-right: 3px } }\n' +
  '#e2e { animation: kf 100s paused }\n@keyframes kf { from { opacity: 0.5 } to { opacity: 1 } }\n';
const CSS = '.e2e {\n  color: red;\n  padding: 1px;\n}\n' + MORE;

setUpAndTearDown(
  async () => {
    if (!built) return;
    ({ env, page, frontend } = await openRealFrontend(errors));
    await page.evaluate(css => {
      const s = document.createElement('style');
      s.id = 'e2e-style';
      s.textContent = css;
      document.head.appendChild(s);
      document.body.insertAdjacentHTML('beforeend', '<p class="e2e" id="e2e">styled</p>');
    }, CSS);
    await showView('elements');
    // Selects the paragraph in the Elements tree.
    await waitFor(() =>
      frontend.evaluate(() => {
        const find = (root: Document | ShadowRoot): Element | null => {
          for (const li of root.querySelectorAll('li'))
            if (li.textContent.startsWith('<p') && li.textContent.includes('styled')) return li;
          for (const el of root.querySelectorAll('*')) {
            const found = el.shadowRoot && find(el.shadowRoot);
            if (found) return found;
          }
          return null;
        };
        const li = find(document);
        li?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        return !!li;
      })
    );
  },
  () => env?.close()
);

/** The first element of the frontend, shadow DOM included, matching `selector` and `text`. */
async function find(selector: string, text?: string): Promise<ElementHandle<Element>> {
  return waitFor(async () => {
    const handle = await frontend.evaluateHandle(
      (selector, text) => {
        const walk = (root: Document | ShadowRoot): Element | null => {
          for (const el of root.querySelectorAll(selector))
            if (text === undefined || el.textContent?.trim() === text) return el;
          for (const el of root.querySelectorAll('*')) {
            const found = el.shadowRoot && walk(el.shadowRoot);
            if (found) return found;
          }
          return null;
        };
        return walk(document);
      },
      selector,
      text
    );
    return handle.asElement() as ElementHandle<Element> | null;
  });
}

/**
 * The computed `property` of #e2e, and the text of the sheet holding `.e2e`, from the frontend.
 * Read again while a step fails, for up to 15 s: the frontend may be refreshing its own nodes
 * then. The last failure is thrown.
 */
async function state(property: string) {
  const start = Date.now();
  for (;;) {
    try {
      return await readState(property);
    } catch (error) {
      if (Date.now() - start > WAIT_LIMIT) throw error;
      await new Promise(r => setTimeout(r, 100));
    }
  }
}

async function readState(property: string) {
  const computed = await page.evaluate(p => {
    const el = document.getElementById('e2e');
    return el ? getComputedStyle(el).getPropertyValue(p) : '';
  }, property);
  const text = await frontend.evaluate(async () => {
    // The built frontend has no type declarations; only this much of it is used.
    type Host = {
      InspectorFrontendHost: {
        InspectorFrontendHostInstance: {
          sendMessageToBackend(message: string): void;
          events: { addEventListener(type: string, listener: (event: { data: unknown }) => void): void };
        };
      };
      InspectorFrontendHostAPI: { Events: { DispatchMessage: string } };
    };
    const src = document.querySelector<HTMLScriptElement>('script[type=module]')?.src ?? '';
    const { InspectorFrontendHost, InspectorFrontendHostAPI }: Host = await (
      await import(src)
    ).modules['core/host/host.js']();
    const host = InspectorFrontendHost.InspectorFrontendHostInstance;
    // The session the frontend uses, asked directly, with ids out of the frontend's range.
    const pending = new Map<number, (result: unknown, error: unknown) => void>();
    host.events.addEventListener(InspectorFrontendHostAPI.Events.DispatchMessage, ({ data }) => {
      const msg: { id?: number; result?: unknown; error?: unknown } = typeof data === 'string' ? JSON.parse(data) : {};
      if (msg.id) pending.get(msg.id)?.(msg.result, msg.error);
    });
    let id = 9e8 + Math.floor(Math.random() * 1e6);
    // A failed step throws, naming it and the agent's error, rather than reading as an empty sheet.
    const call = (method: string, params: object) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        pending.set(++id, (result, error) =>
          result && typeof result === 'object'
            ? resolve({ ...result })
            : reject(new Error(`${method} failed: ${JSON.stringify(error)}`))
        );
        host.sendMessageToBackend(JSON.stringify({ id, method, params }));
      });
    // #e2e found by its id, not at a point of the page: a point moves with the margin the tests
    // add. Not by DOM.getDocument either, which would reset the frontend's own node ids.
    const { result } = await call('Runtime.evaluate', { expression: "document.getElementById('e2e')" });
    const objectId = result && typeof result === 'object' ? Reflect.get(result, 'objectId') : undefined;
    const { nodeId } = await call('DOM.requestNode', { objectId });
    // The sheet of the rule matching #e2e with `.e2e` in its selector.
    const { matchedCSSRules } = await call('CSS.getMatchedStylesForNode', { nodeId });
    const rules = Array.isArray(matchedCSSRules) ? matchedCSSRules : [];
    const rule: unknown = rules
      .map(m => (m && typeof m === 'object' ? Reflect.get(m, 'rule') : null))
      .find(r => r && typeof r === 'object' && JSON.stringify(Reflect.get(r, 'selectorList')).includes('.e2e'));
    const styleSheetId = rule && typeof rule === 'object' ? Reflect.get(rule, 'styleSheetId') : undefined;
    if (!styleSheetId) throw new Error('no rule with .e2e matches #e2e');
    const { text } = await call('CSS.getStyleSheetText', { styleSheetId });
    if (typeof text !== 'string') throw new Error('CSS.getStyleSheetText gave no text');
    return text;
  });
  return { computed, text };
}

/** The element matching `selector` in the Styles pane's section of the rule `rule`. */
// The section whose header (`head`) reads `rule` and that has one: the pane may show a rule twice.
async function inRule(rule: string, selector: string, head = '.selector'): Promise<ElementHandle<Element>> {
  return waitFor(async () => {
    const handle = await frontend.evaluateHandle(
      (rule, selector, head) => {
        const walk = (root: Document | ShadowRoot): Element | null => {
          for (const el of root.querySelectorAll(head))
            if (el.textContent?.trim() === rule) {
              const found = el.closest('.styles-section')?.querySelector(selector);
              if (found) return found;
            }
          for (const el of root.querySelectorAll('*')) {
            const found = el.shadowRoot && walk(el.shadowRoot);
            if (found) return found;
          }
          return null;
        };
        return walk(document);
      },
      rule,
      selector,
      head
    );
    return handle.asElement() as ElementHandle<Element> | null;
  });
}

/** Whether an editor of the Styles pane matching `selector` has the focus. */
const focused = (selector: string) =>
  frontend.evaluate(selector => {
    let active: Element | null = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    return active instanceof HTMLElement && active.isContentEditable && active.matches(selector);
  }, selector);

/** Whether an editor of the Styles pane has the focus. */
const editing = () => focused('*');

/**
 * Clicks `target` until its own editor has the focus: the editable element is `target`, holds
 * it or is in it, or, with `added`, is the empty name of a property being added. Not
 * any editor: the pane may keep the focus on the one a previous step left, and the keys meant
 * for the new one would go to it while that is still being opened (it opens later than the click:
 * the frontend is left to come to rest first).
 */
async function edit(target: () => Promise<ElementHandle<Element>>, added = false) {
  await waitFor(async () => {
    const el = await target();
    await el.click();
    await idle(frontend);
    return el.evaluate((el, added) => {
      let active: Element | null = el.ownerDocument.activeElement;
      while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
      if (!(active instanceof HTMLElement) || !active.isContentEditable) return false;
      if (added) return active.matches('.webkit-css-property') && !active.textContent?.trim();
      return active === el || active.contains(el) || el.contains(active);
    }, added);
  });
}

/**
 * Waits until the editor that has the focus matches `selector` and holds `text`, its suggestion's
 * greyed-out rest aside.
 */
const editorHolds = (text: string, selector = '*') =>
  waitFor(() =>
    frontend.evaluate(
      (text, selector) => {
        let active: Element | null = document.activeElement;
        while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
        if (!(active instanceof HTMLElement) || !active.isContentEditable || !active.matches(selector)) return false;
        const typed = active.cloneNode(true);
        if (typed instanceof Element) for (const el of typed.querySelectorAll('.auto-complete-text')) el.remove();
        return typed.textContent === text;
      },
      text,
      selector
    )
  );

/** Types `text` over what the editor that has the focus holds, all selected: each key once it shows the last. */
async function keys(text: string, selector?: string) {
  for (let i = 0; i < text.length; i++) {
    await page.keyboard.type(text.charAt(i));
    await editorHolds(text.slice(0, i + 1), selector);
  }
}

/** Types `text` into the editor that has the focus, and commits it. */
async function type(text: string) {
  await waitFor(editing);
  await keys(text);
  await page.keyboard.press('Enter');
  // Committing moves on to the next property's editor: leave it.
  await idle(frontend);
  await page.keyboard.press('Escape');
}

/**
 * Types `value` into the value editor that has the focus, and commits it once `property` computes
 * to `computed`: the value as typed was applied, and its edit answered, before it is committed. The
 * tests that hold those answers back cover committing earlier.
 */
async function typeValue(value: string, property: string, computed: string) {
  await waitFor(() => focused('.value'));
  await keys(value, '.value');
  await waitFor(() =>
    page.evaluate(
      (property, computed) => {
        const el = document.getElementById('e2e');
        return !!el && getComputedStyle(el).getPropertyValue(property) === computed;
      },
      property,
      computed
    )
  );
  // The answer to that edit has reached the pane.
  await idle(frontend);
  await page.keyboard.press('Enter');
  // Committing moves on to the next property's name, or a new one's: leave it.
  await waitFor(() => focused('.webkit-css-property'));
  await page.keyboard.press('Escape');
}

test('the Styles pane edits a value, as written in the sheet', { skip }, async () => {
  await edit(() => find('.webkit-css-property', 'color'));
  await page.keyboard.press('Tab');
  await typeValue('blue', 'color', 'rgb(0, 0, 255)');
  assert.equal((await state('color')).computed, 'rgb(0, 0, 255)');
  assert.equal((await state('color')).text, '.e2e {\n  color: blue;\n  padding: 1px;\n}\n' + MORE);
});

test('unchecking a property comments it out, checking it brings it back', { skip }, async () => {
  const box = async () => {
    const name = await find('.webkit-css-property', 'padding');
    const handle = await name.evaluateHandle(el => el.closest('li')?.querySelector('input[type=checkbox]'));
    return handle.asElement() as ElementHandle<Element>;
  };
  // Shown on hover only: clicked as a script would.
  await (await box()).evaluate(el => el instanceof HTMLElement && el.click());
  await waitFor(async () => (await state('padding-top')).computed === '0px');
  assert.match((await state('padding')).text, /\/\* padding: 1px; \*\//);
  // Shown on hover only: clicked as a script would.
  await (await box()).evaluate(el => el instanceof HTMLElement && el.click());
  await waitFor(async () => (await state('padding-top')).computed === '1px');
  assert.equal((await state('padding')).text, '.e2e {\n  color: blue;\n  padding: 1px;\n}\n' + MORE);
});

test('adding a property and removing it', { skip }, async () => {
  // A click past the last property starts a new one.
  await edit(() => inRule('.e2e', '.sidebar-pane-closing-brace'), true);
  // A colon, not Tab, ends the name: Tab would take the suggestion shown.
  await keys('margin', '.webkit-css-property');
  await page.keyboard.type(':');
  await typeValue('3px', 'margin-top', '3px');
  assert.equal((await state('margin-top')).computed, '3px');
  assert.match((await state('margin')).text, /margin: 3px;/);
  // An empty name removes it.
  await edit(() => find('.webkit-css-property', 'margin'));
  // Until the name is empty: the prompt may still be setting its text up when the first keys come.
  await waitFor(async () => {
    await page.keyboard.press('End');
    for (let i = 0; i < 'margin'.length; i++) await page.keyboard.press('Backspace');
    return frontend.evaluate(() => {
      let active: Element | null = document.activeElement;
      while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
      return active?.matches('.webkit-css-property') && !active.textContent?.trim();
    });
  });
  await page.keyboard.press('Enter');
  await waitFor(async () => (await state('margin-top')).computed !== '3px');
  assert.doesNotMatch((await state('margin')).text, /margin: 3px/);
});

/** Holds back the answers to CSS.setStyleTexts until released, as if the page were slow to give them. */
async function holdEdits() {
  const held = await frontend.evaluateHandle(async () => {
    // The built frontend has no type declarations; only this much of it is used.
    type Events = { dispatchEventToListeners(type: string, data: unknown): void };
    type Host = { InspectorFrontendHost: { InspectorFrontendHostInstance: { events: Events } } };
    const src = document.querySelector<HTMLScriptElement>('script[type=module]')?.src ?? '';
    const { InspectorFrontendHost }: Host = await (await import(src)).modules['core/host/host.js']();
    const { events } = InspectorFrontendHost.InspectorFrontendHostInstance;
    const edits = new Set<number>();
    const onSent = (e: MessageEvent) => {
      if (e.source !== window || typeof e.data !== 'string') return;
      const { id, method }: { id: number; method: string } = JSON.parse(e.data);
      if (method === 'CSS.setStyleTexts') edits.add(id);
    };
    parent.addEventListener('message', onSent);
    const answers: (() => void)[] = [];
    // Every answer from the page goes through this method of the host's events.
    const dispatch = events.dispatchEventToListeners;
    events.dispatchEventToListeners = (type, data) => {
      const answer = () => dispatch.call(events, type, data);
      if (typeof data === 'string' && edits.has(JSON.parse(data).id)) answers.push(answer);
      else answer();
    };
    return {
      count: () => answers.length,
      release() {
        parent.removeEventListener('message', onSent);
        events.dispatchEventToListeners = dispatch;
        for (const answer of answers) answer();
      },
    };
  });
  return {
    /** Until the page has applied an edit whose answer is held. */
    arrived: () => waitFor(() => held.evaluate(held => held.count() > 0)),
    release: () => held.evaluate(held => held.release()),
  };
}

/**
 * Waits until the suggestions shown, if any, are for `text`. They follow the text a little later,
 * and Enter and Tab accept the one selected: `black`, for `blue` typed over the list for `b`.
 */
const suggestionsFollow = (text: string) =>
  waitFor(() =>
    frontend.evaluate(text => {
      const walk = (root: Document | ShadowRoot): Element | null => {
        const found = root.querySelector('.suggest-box .selected .suggestion-title');
        if (found) return found;
        for (const el of root.querySelectorAll('*')) {
          const inside = el.shadowRoot && walk(el.shadowRoot);
          if (inside) return inside;
        }
        return null;
      };
      const selected = walk(document)?.textContent;
      return selected === undefined || (text !== '' && selected.startsWith(text));
    }, text)
  );

/**
 * Types `value` in the value editor that has the focus, its first letter's edit left unanswered:
 * the rest is typed once the page has applied that one.
 */
async function typeUnanswered(value: string) {
  await waitFor(() => focused('.value'));
  const held = await holdEdits();
  await keys(value.charAt(0), '.value');
  await held.arrived();
  for (let i = 1; i < value.length; i++) {
    await page.keyboard.type(value.charAt(i));
    await editorHolds(value.slice(0, i + 1), '.value');
  }
  await suggestionsFollow(value);
  return held;
}

/** Leaves the editor that has the focus with Escape, the first of which only closes its suggestions. */
const cancel = () =>
  waitFor(async () => {
    if (!(await editing())) return true;
    await page.keyboard.press('Escape');
    return false;
  });

/** The names and values the Styles pane shows in the section of the rule `.e2e`. */
const shown = async () =>
  (await inRule('.e2e', '.sidebar-pane-closing-brace')).evaluate(brace => {
    const lines: string[] = [];
    const walk = (root: Element | ShadowRoot) => {
      for (const li of root.querySelectorAll('li')) {
        const [name, value] = ['.webkit-css-property', '.value'].map(part =>
          li.querySelector(part)?.textContent.trim()
        );
        // A shorthand's longhands are not listed.
        if (name !== undefined && !li.closest('ol.children')) lines.push(`${name}: ${value}`);
      }
      for (const el of root.querySelectorAll('*')) if (el.shadowRoot) walk(el.shadowRoot);
    };
    const section = brace.closest('.styles-section');
    if (section) walk(section);
    return lines;
  });

const rule = (...declarations: string[]) => `.e2e {\n${declarations.map(d => `  ${d};\n`).join('')}}\n` + MORE;

test('Escape takes back a preview that is still unanswered', { skip }, async () => {
  await edit(() => find('.webkit-css-property', 'color'));
  await page.keyboard.press('Tab');
  const held = await typeUnanswered('green');
  await cancel();
  await held.release();
  await idle(frontend);
  assert.equal((await state('color')).text, rule('color: blue', 'padding: 1px'));
  assert.deepEqual(await shown(), ['color: blue', 'padding: 1px']);
});

test('Escape removes a new property whose preview is still unanswered', { skip }, async () => {
  await edit(() => inRule('.e2e', '.sidebar-pane-closing-brace'), true);
  await keys('margin', '.webkit-css-property');
  await page.keyboard.type(':');
  const held = await typeUnanswered('3px');
  await cancel();
  await held.release();
  await idle(frontend);
  assert.equal((await state('margin-top')).text, rule('color: blue', 'padding: 1px'));
  assert.deepEqual(await shown(), ['color: blue', 'padding: 1px']);
});

test('Tab commits a value whose preview is still unanswered, and the next one', { skip }, async () => {
  await edit(() => find('.webkit-css-property', 'color'));
  await page.keyboard.press('Tab');
  const color = await typeUnanswered('green');
  await page.keyboard.press('Tab');
  await color.release();
  // On to the name of the next property, and its value.
  await editorHolds('padding', '.webkit-css-property');
  await page.keyboard.press('Tab');
  const padding = await typeUnanswered('2px');
  await page.keyboard.press('Tab');
  await padding.release();
  await editorHolds('', '.webkit-css-property');
  await cancel();
  await idle(frontend);
  assert.equal((await state('color')).text, rule('color: green', 'padding: 2px'));
  assert.deepEqual(await shown(), ['color: green', 'padding: 2px']);
});

test('Enter commits a value whose preview is still unanswered', { skip }, async () => {
  await edit(() => find('.webkit-css-property', 'color'));
  await page.keyboard.press('Tab');
  const held = await typeUnanswered('blue');
  await page.keyboard.press('Enter');
  await held.release();
  await editorHolds('padding', '.webkit-css-property');
  await cancel();
  await idle(frontend);
  assert.equal((await state('color')).computed, 'rgb(0, 0, 255)');
  assert.equal((await state('color')).text, rule('color: blue', 'padding: 2px'));
  assert.deepEqual(await shown(), ['color: blue', 'padding: 2px']);
});

test('changing the selector writes it as typed', { skip }, async () => {
  await edit(() => find('.selector', '.e2e'));
  await type('.e2e,  #e2e');
  await waitFor(async () => (await state('color')).text.startsWith('.e2e,  #e2e {'));
  assert.equal((await state('color')).computed, 'rgb(0, 0, 255)');
});

test("editing an @container's condition", { skip }, async () => {
  await edit(() => find('.query-text', '(min-width: 0px)'));
  await type('(min-width: 99999px)');
  await waitFor(async () => (await state('margin-right')).computed === '0px');
  assert.match((await state('margin-right')).text, /@container \(min-width: 99999px\) \{/);
});

test('a new rule from the toolbar applies to the element', { skip }, async () => {
  await (await find('[aria-label="New style rule"]')).click();
  // The new rule's selector is being edited: keep it (Tab), then type a property.
  await waitFor(editing);
  await idle(frontend);
  await page.keyboard.press('Tab');
  await editorHolds('', '.webkit-css-property');
  await keys('outline-style', '.webkit-css-property');
  await page.keyboard.type(':');
  await typeValue('dotted', 'outline-style', 'dotted');
  assert.equal((await state('outline-style')).computed, 'dotted');
  assert.deepEqual(errors, []);
});
