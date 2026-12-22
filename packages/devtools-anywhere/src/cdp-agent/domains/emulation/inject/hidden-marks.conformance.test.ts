// The marks the agent puts on the page's elements (forced colors, forced pseudo-classes) and the page's own mutation
// observers: they get the records Chrome gives them, which marks nothing, and none of a mark.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, openPage, sameOnBoth, setUpAndTearDown } from '../../../../../test-support/conformance.ts';
import type { Env, Side, TestPage } from '../../../../../test-support/conformance.ts';
import { frames } from '../../../../../test-support/waits.ts';

let env: Env | undefined;
let t: TestPage;

const FORCED = { features: [{ name: 'forced-colors', value: 'active' }] };
const CLEAR = { features: [] };
/** An element forced colors mark, which takes its gradient away. */
const GRADIENT = '<i style="background: linear-gradient(red, blue)">i</i>';

setUpAndTearDown(
  async () => {
    env = await launch();
    // `__MO`: the browser's own constructor, taken in each frame before the probe hooks it.
    t = await openPage(env, [], page =>
      page.evaluateOnNewDocument(() => Reflect.set(window, '__MO', window.MutationObserver))
    );
    // Two iframes: one whose window the page's probe hooks, and one that loads a probe itself.
    await t.page.evaluate(async () => {
      for (const [id, head] of [
        ['plain', ''],
        ['probed', '<script src="/packages/devtools-anywhere/dist/probe.iife.js"></script>'],
      ] as const) {
        const frame = document.createElement('iframe');
        frame.id = id;
        frame.srcdoc = `<!doctype html>${head}<p>${id}</p>`;
        const loaded = new Promise(resolve => frame.addEventListener('load', resolve, { once: true }));
        document.body.append(frame);
        await loaded;
      }
    });
  },
  () => env?.close()
);

/** What each observer got, by name, and the marks the browser's own observers saw meanwhile. */
interface Got {
  records: Record<string, string[]>;
  /** Callbacks called with no record: the browser calls none. */
  empty: number;
  marks: number;
}

/**
 * Has observers of every kind watch the page and the two iframes while `side` starts forced colors, the page changes
 * its elements, some of them marked, and forced colors end.
 */
async function observed(side: Side): Promise<Got> {
  await t.page.evaluate(() => {
    const MARK = 'data-devtools-anywhere-forced-colors';
    const got: Got = { records: {}, empty: 0, marks: 0 };
    const all = { attributes: true, attributeOldValue: true, childList: true, characterData: true, subtree: true };
    const observers: MutationObserver[] = [];
    const text = (r: MutationRecord) =>
      `${r.type} ${r.target.nodeName} ${r.attributeName ?? `+${r.addedNodes.length} -${r.removedNodes.length}`}`;
    const watch = (name: string, Observer: typeof MutationObserver, root: Node, options: MutationObserverInit) => {
      const list: string[] = (got.records[name] = []);
      const observer = new Observer(function (this: unknown, records, self) {
        if (!records.length) got.empty++;
        if (this !== self || self !== observer) list.push('called on another observer');
        list.push(...records.map(text));
      });
      observer.observe(root, options);
      observers.push(observer);
      return observer;
    };
    const windows: [string, Window & typeof globalThis][] = [['page', window]];
    for (const id of ['plain', 'probed'])
      windows.push([
        id,
        (document.getElementById(id) as HTMLIFrameElement).contentWindow as Window & typeof globalThis,
      ]);
    for (const [name, win] of windows) {
      const body = win.document.body;
      watch(name, win.MutationObserver, body, all);
      watch(`${name}, subclass`, class extends win.MutationObserver {}, body, all);
      watch(`${name}, filter`, win.MutationObserver, body, { subtree: true, attributeFilter: [MARK, 'title'] });
      const native = Reflect.get(win, '__MO') as typeof MutationObserver;
      const seen = new native(records => {
        got.marks += records.filter(r => r.attributeName === MARK).length;
      });
      seen.observe(body, all);
      observers.push(seen);
    }
    Reflect.set(window, '__got', { got, observers, windows });
  });
  try {
    await side.send('Emulation.setEmulatedMedia', FORCED);
    await frames(t.page, 2);
    await t.page.evaluate(html => {
      const { windows } = Reflect.get(window, '__got') as { windows: [string, Window][] };
      for (const [, win] of windows) {
        const box = win.document.createElement('div');
        box.id = 'box';
        win.document.body.append(box);
        box.title = 'before';
        box.insertAdjacentHTML('beforeend', html);
        box.title = 'after';
      }
    }, GRADIENT);
    await frames(t.page, 2);
    // Marked by now: the page changes it, and adds a clone of it, which carries the mark.
    await t.page.evaluate(() => {
      const { windows } = Reflect.get(window, '__got') as { windows: [string, Window][] };
      for (const [, win] of windows) {
        const box = win.document.getElementById('box');
        const el = box?.firstElementChild;
        if (!box || !el) throw new Error('no box');
        el.setAttribute('title', 'marked');
        box.append(el.cloneNode(true));
        el.textContent = 'text';
      }
    });
    await frames(t.page, 2);
    await side.send('Emulation.setEmulatedMedia', CLEAR);
    await frames(t.page, 2);
    return await t.page.evaluate(() => (Reflect.get(window, '__got') as { got: Got }).got);
  } finally {
    await side.send('Emulation.setEmulatedMedia', CLEAR);
    await t.page.evaluate(() => {
      const { observers, windows } = Reflect.get(window, '__got') as {
        observers: MutationObserver[];
        windows: [string, Window][];
      };
      for (const observer of observers) observer.disconnect();
      for (const [, win] of windows) win.document.getElementById('box')?.remove();
    });
  }
}

test("the page's observers get its own changes in order, and no record of the marks", async () => {
  const chrome = await observed(t.chrome);
  const ours = await observed(t.ours);
  assert.equal(chrome.marks, 0);
  assert.ok(ours.marks > 0, 'the elements are marked');
  assert.deepEqual({ ...ours, marks: 0 }, chrome);
  assert.ok(chrome.records['probed']?.length, 'the observers get the changes of the page');
});

test('takeRecords() gives the changes of the page, and no mark', async () => {
  const take = async (side: Side) => {
    await side.send('Emulation.setEmulatedMedia', FORCED);
    try {
      return await t.page.evaluate(async html => {
        const MARK = 'data-devtools-anywhere-forced-colors';
        const box = document.createElement('div');
        document.body.append(box);
        const text = (r: MutationRecord) => `${r.type} ${r.attributeName}`;
        const options = { attributes: true, subtree: true };
        let told = (): void => {};
        // Observers are called in the order they were made in: the agent's, which marks the element, then `first`,
        // while the record of the mark still waits for `mine`.
        const first = new MutationObserver(() => told());
        const mine = new MutationObserver(() => {});
        first.observe(box, { childList: true });
        mine.observe(box, options);
        try {
          return await new Promise<{ taken: string[]; marked: boolean }>(resolve => {
            told = () => {
              box.title = 'mine';
              resolve({
                taken: mine.takeRecords().map(text),
                marked: !!box.firstElementChild?.hasAttribute(MARK),
              });
            };
            box.insertAdjacentHTML('beforeend', html);
          });
        } finally {
          first.disconnect();
          mine.disconnect();
          box.remove();
        }
      }, GRADIENT);
    } finally {
      await side.send('Emulation.setEmulatedMedia', CLEAR);
    }
  };
  const chrome = await take(t.chrome);
  const ours = await take(t.ours);
  assert.deepEqual(chrome, { taken: ['attributes title'], marked: false });
  assert.deepEqual(ours, { taken: ['attributes title'], marked: true });
});

test("the page's observers get no record of a forced pseudo-class", async () => {
  await sameOnBoth(t, async side => {
    await side.send('DOM.enable');
    await side.send('CSS.enable');
    const { root } = await side.send('DOM.getDocument', { depth: 0 });
    const { nodeId } = await side.send('DOM.querySelector', { nodeId: root.nodeId, selector: 'body' });
    await t.page.evaluate(() => {
      const names: (string | null)[] = [];
      const observer = new MutationObserver(records => names.push(...records.map(r => r.attributeName)));
      observer.observe(document.body, { attributes: true });
      Reflect.set(window, '__names', { names, observer });
    });
    try {
      await side.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['hover'] });
      await t.page.evaluate(() => (document.body.title = 'mine'));
      await side.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] });
      await frames(t.page, 1);
      const names = await t.page.evaluate(() => (Reflect.get(window, '__names') as { names: string[] }).names);
      assert.deepEqual(names, ['title']);
      return names;
    } finally {
      await t.page.evaluate(() => {
        (Reflect.get(window, '__names') as { observer: MutationObserver }).observer.disconnect();
        document.body.removeAttribute('title');
      });
      await side.send('CSS.disable');
      await side.send('DOM.disable');
    }
  });
});

test("MutationObserver is as the browser's to the page, in the page and in an iframe", async () => {
  const shapes = await t.page.evaluate(async () => {
    const shape = async (win: Window & typeof globalThis, Observer: typeof MutationObserver) => {
      const { prototype } = Observer;
      const thrown = (fn: () => unknown) => {
        try {
          fn();
          return 'nothing';
        } catch (e) {
          return [String(e), e instanceof win.TypeError].join();
        }
      };
      const descriptor = (of: object, name: string) => {
        const { writable, enumerable, configurable } = Object.getOwnPropertyDescriptor(of, name) ?? {};
        return [writable, enumerable, configurable].join();
      };
      class Sub extends Observer {}
      const sub = new Sub(() => {});
      // An error the callback throws goes to the window it is of.
      const errors: string[] = [];
      const listen = (name: string) => (e: ErrorEvent) => {
        errors.push(`${name}: ${e.message}`);
        e.preventDefault();
      };
      const [onTop, onWin] = [listen('top'), listen('window')];
      window.addEventListener('error', onTop);
      if (win !== window) win.addEventListener('error', onWin);
      const throws = win.Function('throw new Error("thrown")') as MutationCallback;
      const observer = new Observer(throws);
      observer.observe(win.document.body, { attributes: true });
      win.document.body.title = 'x';
      win.document.body.removeAttribute('title');
      await new Promise(resolve => setTimeout(resolve));
      observer.disconnect();
      window.removeEventListener('error', onTop);
      win.removeEventListener('error', onWin);
      return {
        name: Observer.name,
        length: Observer.length,
        text: [Observer, prototype.takeRecords].map(String),
        names: Object.getOwnPropertyNames(Observer).sort(),
        constructor: descriptor(prototype, 'constructor'),
        takeRecords: [descriptor(prototype, 'takeRecords'), prototype.takeRecords.name, prototype.takeRecords.length],
        global: descriptor(win, 'MutationObserver'),
        sub: [sub instanceof Sub, sub instanceof Observer, Object.getPrototypeOf(sub) === Sub.prototype],
        errors,
        thrown: [
          thrown(() => Reflect.construct(Observer, [])),
          thrown(() => Reflect.construct(Observer, [3])),
          thrown(() => Reflect.apply(Observer, undefined, [() => {}])),
          thrown(() => Reflect.apply(prototype.takeRecords, {}, [])),
        ],
      };
    };
    const inner = (document.getElementById('plain') as HTMLIFrameElement).contentWindow as Window & typeof globalThis;
    const out = [];
    for (const win of [window, inner]) {
      const native = Reflect.get(win, '__MO') as typeof MutationObserver;
      out.push({
        hooked: win.MutationObserver !== native,
        own: win.MutationObserver.prototype.constructor === win.MutationObserver,
        alias: Reflect.get(win, 'WebKitMutationObserver') === win.MutationObserver,
        ours: await shape(win, win.MutationObserver),
        native: await shape(win, native),
      });
    }
    return out;
  });
  assert.equal(shapes.length, 2);
  for (const { hooked, own, alias, ours, native } of shapes) {
    assert.deepEqual({ hooked, own, alias }, { hooked: true, own: true, alias: true });
    assert.deepEqual(ours, native);
    assert.equal(native.errors.length, 1);
  }
});
