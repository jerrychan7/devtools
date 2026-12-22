// Cross-origin iframes linked to their parent's agent: the handshake, whom it trusts, and the
// link's life. The pages are on two sites of the one server, out of process (launchOopif):
// the parent on localhost, the child on 127.0.0.1 (or oopif.test).
import { test } from 'node:test';
import { setUpAndTearDown } from '../../test-support/conformance.ts';
import assert from 'node:assert/strict';
import type { Frame, Page } from 'puppeteer-core';
import { fixtureUrl, launchOopif, THIRD_HOST } from '../../test-support/oopif/oopif.ts';
import { drawn, type Env } from '../../../../tests/support/browser.ts';

let env: Env | undefined;

setUpAndTearDown(
  async () => {
    env = await launchOopif();
  },
  () => env?.close()
);

/** The origin of a host of the test server. */
const originOf = (host: string) => {
  assert.ok(env);
  return new URL(fixtureUrl(env, '', host)).origin;
};

/**
 * Opens the parent page with `frameOrigins`, its iframe showing the child page on `childHost`
 * with `parentOrigins` (null for no attribute), and waits for both bundles. The parent records
 * its links in `__links`.
 */
async function open(
  frameOrigins: string | null,
  parentOrigins: string | null,
  childHost = '127.0.0.1',
  owner: 'iframe' | 'embed' = 'iframe'
): Promise<{ page: Page; child: Frame }> {
  assert.ok(env);
  const childUrl = new URL(fixtureUrl(env, 'frames/frame-link-child.html', childHost));
  if (parentOrigins !== null) childUrl.searchParams.set('parentOrigins', parentOrigins);
  const parentUrl = new URL(fixtureUrl(env, 'frames/frame-link-parent.html'));
  if (frameOrigins !== null) parentUrl.searchParams.set('frameOrigins', frameOrigins);
  parentUrl.searchParams.set('child', childUrl.href);
  if (owner !== 'iframe') parentUrl.searchParams.set('owner', owner);
  const page = await env.browser.newPage();
  await page.goto(parentUrl.href);
  const child = await childFrame(page);
  await child.waitForFunction(() => 'DevtoolsAnywhere' in window);
  if (frameOrigins !== null) await page.waitForFunction(() => 'DevtoolsAnywhere' in window);
  if (frameOrigins !== null) await recordLinks(page);
  return { page, child };
}

/** The child page's frame, once loaded. */
async function childFrame(page: Page): Promise<Frame> {
  const frame = await page.waitForFrame(f => f.url().split('?')[0]?.endsWith('frame-link-child.html') === true);
  await frame.waitForFunction(() => document.readyState === 'complete');
  return frame;
}

/** Reloads the child page and returns its frame once the new document has its bundle. */
async function reloadChild(page: Page, child: Frame): Promise<Frame> {
  // Marks the old document, and reloads once the evaluation has returned.
  await child.evaluate(() => {
    window.__pageScriptRan = true;
    setTimeout(() => location.reload());
  });
  const start = Date.now();
  for (;;) {
    for (const frame of page.frames()) {
      if (!frame.url().split('?')[0]?.endsWith('frame-link-child.html')) continue;
      const fresh = await frame
        .evaluate(() => !window.__pageScriptRan && 'DevtoolsAnywhere' in window)
        .catch(() => false);
      if (fresh) return frame;
    }
    if (Date.now() - start > 5000) throw new Error('the child did not reload');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

/** Has the parent record each link it gets in `__links`, and whether it has closed. */
async function recordLinks(page: Page): Promise<void> {
  await page.evaluate(() => {
    const links: { frameId: string; closed: boolean }[] = (window.__links = []);
    const record = (link: { frameId: string; onClose(listener: () => void): unknown }) => {
      const entry = { frameId: link.frameId, closed: false };
      links.push(entry);
      link.onClose(() => (entry.closed = true));
    };
    for (const link of window.__devtoolsAnywhereTest.childTargets.children()) record(link);
    window.__devtoolsAnywhereTest.childTargets.onChild(record);
  });
}

/** The parent's links so far. */
const links = (page: Page) => page.evaluate(() => window.__links ?? []);

/** Waits for the parent's `count`th link. */
const waitForLink = (page: Page, count = 1) =>
  page.waitForFunction(count => (window.__links?.length ?? 0) >= count, { timeout: 5000, polling: 50 }, count);

/** Whether the child page is linked to its parent. */
const childLinked = (child: Frame) =>
  child.evaluate(() => window.__devtoolsAnywhereTest.childTargets.parent !== undefined);

/** Waits for the child page to be linked to its parent, or unlinked. */
const waitForChildLinked = (child: Frame, linked = true) =>
  child.waitForFunction(
    linked => (window.__devtoolsAnywhereTest.childTargets.parent !== undefined) === linked,
    { timeout: 5000, polling: 50 },
    linked
  );

/** Sends a CDP command over the parent's open link and returns its result. */
const command = (page: Page, method: string, params: object = {}) =>
  page.evaluate(
    (method, params) =>
      new Promise<unknown>((resolve, reject) => {
        const link = [...window.__devtoolsAnywhereTest.childTargets.children()][0];
        if (!link) return reject(new Error('no link'));
        const id = Math.floor(Math.random() * 1e9);
        const off = link.onMessage(message => {
          const reply: { id?: number; result?: unknown; error?: unknown } = JSON.parse(message);
          if (reply.id !== id) return;
          off();
          resolve(reply.result ?? reply.error);
        });
        link.send(JSON.stringify({ id, method, params }));
      }),
    method,
    params
  );

/**
 * Waits until a handshake `from` may be making with the page is done: a hello, a ping and a welcome are
 * messages between the two windows, which come in the order they are posted, so each is there before the
 * answer to a message posted after it. Three round trips take a ping, its hello and its welcome.
 * `from` is an iframe of the page, or a popup it opened.
 */
async function handshaken(page: Page, from: Frame | Page): Promise<void> {
  await page.evaluate(() => {
    if (window.__echoes) return;
    window.__echoes = true;
    addEventListener('message', e => {
      if (e.data === 'echo') (e.source as Window | null)?.postMessage('echoed', '*');
    });
  });
  await from.evaluate(async () => {
    const other: Window = opener ?? parent;
    for (let i = 0; i < 3; i++)
      await new Promise<void>(resolve => {
        addEventListener('message', function echoed(e) {
          if (e.data !== 'echoed') return;
          removeEventListener('message', echoed);
          resolve();
        });
        other.postMessage('echo', '*');
      });
  });
}

test('linked when each trusts the other: the parent runs Runtime.evaluate in the child', async () => {
  const { page, child } = await open(originOf('127.0.0.1'), originOf('localhost'));
  try {
    await waitForLink(page);
    const [link] = await links(page);
    assert.match(link?.frameId ?? '', /\S/);
    await waitForChildLinked(child);
    // The child knows itself by the id the parent gave it, held in the parent's top frame.
    const ids = await child.evaluate(() => {
      const parent = window.__devtoolsAnywhereTest.childTargets.parent;
      return { frameId: parent?.frameId, parentFrameId: parent?.parentFrameId };
    });
    assert.equal(ids.frameId, link?.frameId);
    assert.match(ids.parentFrameId ?? '', /\S/);
    const result = await command(page, 'Runtime.evaluate', { expression: 'window.marker' });
    assert.deepEqual(result, { result: { type: 'string', value: `child of ${originOf('127.0.0.1')}` } });
  } finally {
    await page.close();
  }
});

test('a subdomain wildcard in the parent list links a child of that site', async () => {
  const port = new URL(originOf('localhost')).port;
  const { page, child } = await open(`http://*.test:${port}`, originOf('localhost'), THIRD_HOST);
  try {
    await waitForLink(page);
    await waitForChildLinked(child);
    const result = await command(page, 'Runtime.evaluate', { expression: 'location.hostname' });
    assert.deepEqual(result, { result: { type: 'string', value: THIRD_HOST } });
  } finally {
    await page.close();
  }
});

test('not linked when the parent does not trust the child origin', async () => {
  const { page, child } = await open(originOf(THIRD_HOST), originOf('localhost'));
  try {
    await handshaken(page, child);
    assert.deepEqual(await links(page), []);
    assert.equal(await childLinked(child), false);
  } finally {
    await page.close();
  }
});

test('not linked when the child does not trust the parent origin', async () => {
  const { page, child } = await open(originOf('127.0.0.1'), originOf(THIRD_HOST));
  try {
    await handshaken(page, child);
    assert.deepEqual(await links(page), []);
    assert.equal(await childLinked(child), false);
  } finally {
    await page.close();
  }
});

test('not linked when the child trusts no parent', async () => {
  const { page, child } = await open(originOf('127.0.0.1'), null);
  try {
    await handshaken(page, child);
    assert.deepEqual(await links(page), []);
    assert.equal(await childLinked(child), false);
  } finally {
    await page.close();
  }
});

test('a hello from a window that is not an iframe of the page, or made up by a script, is not answered', async () => {
  assert.ok(env);
  // The iframe does not say hello itself: it trusts no parent.
  const { page, child } = await open(originOf('127.0.0.1'), null);
  try {
    const hello = { type: 'devtools-anywhere:frame-hello', id: 'forged' };
    // A popup of the trusted origin, which is no frame of the page.
    const popupUrl = fixtureUrl(env, 'frames/frame-other.html', '127.0.0.1');
    const popupTarget = env.browser.waitForTarget(t => t.url() === popupUrl);
    await page.evaluate(url => void window.open(url), popupUrl);
    const popup = await (await popupTarget).page();
    assert.ok(popup);
    await popup.waitForFunction(() => document.readyState === 'complete');
    await popup.evaluate(hello => opener.postMessage(hello, '*'), hello);
    // An event a script made, as if from the iframe and of the trusted origin.
    await page.evaluate(
      (hello, origin) => {
        const iframe = document.querySelector('iframe');
        dispatchEvent(new MessageEvent('message', { data: hello, origin, source: iframe?.contentWindow ?? null }));
      },
      hello,
      originOf('127.0.0.1')
    );
    await handshaken(page, popup);
    await handshaken(page, child);
    assert.deepEqual(await links(page), []);
    await popup.close();
  } finally {
    await page.close();
  }
});

test('the iframe reloaded links again, with the same frame id; the old link closes', async () => {
  const { page, child } = await open(originOf('127.0.0.1'), originOf('localhost'));
  try {
    await waitForLink(page);
    await reloadChild(page, child);
    await waitForLink(page, 2);
    const [first, second] = await links(page);
    assert.equal(first?.closed, true);
    assert.equal(second?.closed, false);
    assert.equal(second?.frameId, first?.frameId);
    const result = await command(page, 'Runtime.evaluate', { expression: 'window.marker' });
    assert.deepEqual(result, { result: { type: 'string', value: `child of ${originOf('127.0.0.1')}` } });
  } finally {
    await page.close();
  }
});

test('removing the iframe closes its link, bye or not', async () => {
  const { page, child } = await open(originOf('127.0.0.1'), originOf('localhost'));
  try {
    await waitForLink(page);
    // The page's bye on pagehide is not what the parent goes by.
    await child.evaluate(() => (MessagePort.prototype.postMessage = () => {}));
    await page.evaluate(() => document.getElementById('child')?.remove());
    await page.waitForFunction(() => window.__links?.[0]?.closed === true, { timeout: 5000, polling: 50 });
    assert.equal(await page.evaluate(() => [...window.__devtoolsAnywhereTest.childTargets.children()].length), 0);
  } finally {
    await page.close();
  }
});

test('either end closing the link closes the other', async () => {
  const { page, child } = await open(originOf('127.0.0.1'), originOf('localhost'));
  try {
    await waitForLink(page);
    await waitForChildLinked(child);
    // The parent closes: the child hears its bye.
    await page.evaluate(() => [...window.__devtoolsAnywhereTest.childTargets.children()][0]?.close());
    await waitForChildLinked(child, false);
    // Linked again by a reload, then the child closes: the parent hears its bye.
    const reloaded = await reloadChild(page, child);
    await waitForLink(page, 2);
    await waitForChildLinked(reloaded);
    await reloaded.evaluate(() => window.__devtoolsAnywhereTest.childTargets.parent?.close());
    await page.waitForFunction(() => window.__links?.[1]?.closed === true, { timeout: 5000, polling: 50 });
  } finally {
    await page.close();
  }
});

test("stopping the links ends the targets kept for their iframe's next document too", async () => {
  // The probe links nothing; the test links with a stop function of its own.
  const { page, child } = await open(originOf(THIRD_HOST), originOf('localhost'));
  try {
    const gone = await page.evaluate(
      origin =>
        new Promise<number>((resolve, reject) => {
          const { childTargets } = window.__devtoolsAnywhereTest;
          const stop = window.DevtoolsAnywhere.linkFrames({ frameOrigins: origin });
          let ended = 0;
          childTargets.onGone(() => ended++);
          const timeout = setTimeout(() => reject(new Error('not linked')), 5000);
          childTargets.onChild(link => {
            clearTimeout(timeout);
            // Closed with its element still there: kept for the iframe's next document.
            link.close();
            stop();
            resolve(ended);
          });
        }),
      originOf('127.0.0.1')
    );
    assert.equal(gone, 1);
    await waitForChildLinked(child, false);
  } finally {
    await page.close();
  }
});

/** Whether the child page shows its F12 button: its global element's, hidden or not with it. */
const f12Shown = (child: Frame) =>
  child.evaluate(() => {
    const button = document.querySelector('devtools-anywhere')?.shadowRoot?.querySelector('.toggler');
    return button instanceof HTMLElement && button.checkVisibility();
  });

/** Waits for the child page to show its F12 button, or hide it. */
const waitForF12 = (child: Frame, shown: boolean) =>
  child.waitForFunction(
    shown => {
      const button = document.querySelector('devtools-anywhere')?.shadowRoot?.querySelector('.toggler');
      return button instanceof HTMLElement && button.checkVisibility() === shown;
    },
    { timeout: 5000, polling: 50 },
    shown
  );

test("the iframe's own F12 button is hidden while linked, and back once the link closes", async () => {
  const { page, child } = await open(originOf('127.0.0.1'), originOf('localhost'));
  try {
    await waitForChildLinked(child);
    await waitForF12(child, false);
    await page.evaluate(() => [...window.__devtoolsAnywhereTest.childTargets.children()][0]?.close());
    await waitForF12(child, true);
  } finally {
    await page.close();
  }
});

/** Takes the child page's global element out of its document and puts it back. */
const reinsert = (child: Frame) =>
  child.evaluate(() => {
    const el = document.querySelector('devtools-anywhere');
    if (!el) throw new Error('no element');
    el.remove();
    document.body.append(el);
    return true;
  });

test("the iframe's global element put back while linked stays hidden, and is back once the link closes", async () => {
  const { page, child } = await open(originOf('127.0.0.1'), originOf('localhost'));
  try {
    await waitForChildLinked(child);
    await waitForF12(child, false);
    await reinsert(child);
    await drawn(child);
    assert.equal(await f12Shown(child), false);
    await page.evaluate(() => [...window.__devtoolsAnywhereTest.childTargets.children()][0]?.close());
    await waitForF12(child, true);
  } finally {
    await page.close();
  }
});

test("the iframe's global element, out of its document when the link closes, is shown once put back", async () => {
  const { page, child } = await open(originOf('127.0.0.1'), originOf('localhost'));
  try {
    await waitForChildLinked(child);
    await waitForF12(child, false);
    await child.evaluate(() => {
      const el = document.querySelector('devtools-anywhere');
      if (!el) throw new Error('no element');
      el.remove();
      (window as unknown as { kept: Element }).kept = el;
      return true;
    });
    await page.evaluate(() => [...window.__devtoolsAnywhereTest.childTargets.children()][0]?.close());
    await waitForChildLinked(child, false);
    await child.evaluate(() => {
      document.body.append((window as unknown as { kept: Element }).kept);
      return true;
    });
    await waitForF12(child, true);
  } finally {
    await page.close();
  }
});

test('an iframe that trusts no parent keeps its F12 button', async () => {
  const { page, child } = await open(originOf('127.0.0.1'), null);
  try {
    await waitForF12(child, true);
    await handshaken(page, child);
    await drawn(child);
    assert.equal(await f12Shown(child), true);
  } finally {
    await page.close();
  }
});

/** Waits for the parent's `index`th link to close. */
const waitForClosed = (page: Page, index: number) =>
  page.waitForFunction(index => window.__links?.[index]?.closed === true, { timeout: 5000, polling: 50 }, index);

/** How many links the parent has open. */
const openLinks = (page: Page) =>
  page.evaluate(() => [...window.__devtoolsAnywhereTest.childTargets.children()].length);

test('moving the iframe closes its link; the document it loads there links again', async () => {
  const { page } = await open(originOf('127.0.0.1'), originOf('localhost'));
  try {
    await waitForLink(page);
    // Moved, the iframe loads its document again, in another window.
    await page.evaluate(() => {
      const iframe = document.getElementById('child');
      if (iframe) document.body.prepend(iframe);
    });
    await waitForClosed(page, 0);
    await waitForLink(page, 2);
    assert.equal((await links(page))[1]?.closed, false);
    assert.equal(await openLinks(page), 1);
  } finally {
    await page.close();
  }
});

test("removing the shadow host an iframe is in closes the iframe's link", async () => {
  const { page } = await open(originOf('127.0.0.1'), originOf('localhost'));
  try {
    await waitForLink(page);
    await page.evaluate(() => {
      const host = document.createElement('div');
      host.id = 'host';
      document.body.append(host);
      const iframe = document.getElementById('child');
      if (iframe) host.attachShadow({ mode: 'open' }).append(iframe);
    });
    // Its document linked again from the shadow tree.
    await waitForClosed(page, 0);
    await waitForLink(page, 2);
    await page.evaluate(() => document.getElementById('host')?.remove());
    await waitForClosed(page, 1);
    assert.equal(await openLinks(page), 0);
  } finally {
    await page.close();
  }
});

// Puppeteer turns the back/forward cache off, so these play the events a page restored from it
// gets: pagehide as it is left, then pageshow with persisted.
const backForward = () => {
  dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
  dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
};

test('the parent back from the back/forward cache links its iframe again', async () => {
  const { page, child } = await open(originOf('127.0.0.1'), originOf('localhost'));
  try {
    await waitForLink(page);
    await waitForChildLinked(child);
    await page.evaluate(backForward);
    await waitForClosed(page, 0);
    await waitForLink(page, 2);
    const [first, second] = await links(page);
    assert.equal(second?.closed, false);
    assert.equal(second?.frameId, first?.frameId);
    const result = await command(page, 'Runtime.evaluate', { expression: 'window.marker' });
    assert.deepEqual(result, { result: { type: 'string', value: `child of ${originOf('127.0.0.1')}` } });
  } finally {
    await page.close();
  }
});

test('the iframe back from the back/forward cache links again, as another document', async () => {
  const { page, child } = await open(originOf('127.0.0.1'), originOf('localhost'));
  try {
    await waitForLink(page);
    await waitForChildLinked(child);
    await child.evaluate(backForward);
    await waitForClosed(page, 0);
    await waitForLink(page, 2);
    await waitForChildLinked(child);
    assert.equal((await links(page))[1]?.closed, false);
    const result = await command(page, 'Runtime.evaluate', { expression: 'window.marker' });
    assert.deepEqual(result, { result: { type: 'string', value: `child of ${originOf('127.0.0.1')}` } });
  } finally {
    await page.close();
  }
});

test('a sandboxed iframe (no allow-same-origin) loads the probe without errors, and is not linked: Chrome gives it no target', async () => {
  // Its origin is opaque ("null"), which no list names. Chrome keeps such a frame in the page's
  // own target: no attachedToTarget.
  const origin = originOf('localhost');
  const { page } = await open(origin, null);
  // The probe loads there without an error: reads that throw in an opaque origin are guarded.
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));
  page.on('console', message => {
    if (message.type() === 'error' && !message.location().url?.endsWith('/favicon.ico')) errors.push(message.text());
  });
  const session = await page.createCDPSession();
  // Only targets of the sandboxed iframe: the page's own iframe, on another site, has one.
  const attached: string[] = [];
  session.on('Target.attachedToTarget', event => {
    if (event.targetInfo.url.includes('n=sandboxed')) attached.push(event.targetInfo.url);
  });
  await session.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  try {
    assert.ok(env);
    const childUrl = new URL(fixtureUrl(env, 'frames/frame-link-child.html'));
    childUrl.searchParams.set('parentOrigins', `${origin} null`);
    childUrl.searchParams.set('n', 'sandboxed');
    await page.evaluate(
      src =>
        new Promise(resolve => {
          const frame = Object.assign(document.createElement('iframe'), { id: 'sandboxed', src, onload: resolve });
          frame.setAttribute('sandbox', 'allow-scripts');
          document.body.append(frame);
        }),
      childUrl.href
    );
    const sandboxed = page.frames().find(f => f.url().includes('n=sandboxed'));
    assert.ok(sandboxed);
    // The probe loads the bundle, which may say hello, and does not hold the frame's load event for it.
    await sandboxed.waitForFunction(() => 'DevtoolsAnywhere' in window, { polling: 50, timeout: 5000 });
    await handshaken(page, sandboxed);
    // Chrome attaches a target before its document commits, and this one has loaded.
    await session.send('Target.getTargetInfo');
    // Neither a child target nor merged into the page's own, which is what a trusted one would be.
    assert.deepEqual(await links(page), []);
    assert.deepEqual(await mergedOf(page), []);
    assert.equal(await childLinked(sandboxed), false);
    assert.deepEqual(attached, []);
    // Its own panel opens too.
    await sandboxed.evaluate(() => {
      // setOpen is private to the element's class; call it as the shell's toggle would.
      const el = document.querySelector('devtools-anywhere');
      const setOpen: unknown = el && Reflect.get(el, 'setOpen');
      if (typeof setOpen === 'function') setOpen.call(el, true);
    });
    const frontend = await page.waitForFrame(f => f.url().includes('fake-frontend.html'), { timeout: 5000 });
    // It has loaded and posted its first commands, which the panel's page has heard by then.
    await frontend.waitForFunction(() => document.readyState === 'complete', { polling: 50, timeout: 5000 });
    await drawn(sandboxed);
    assert.deepEqual(errors, []);
  } finally {
    await session.detach();
    await page.close();
  }
});

/**
 * Opens the parent page trusting `frameOrigins`, its iframe sandboxed (allow-scripts, no
 * allow-same-origin) showing sandboxed-child.html on `childHost`, which trusts the parent; returns
 * once both bundles are there.
 */
async function openSandboxed(frameOrigins: string, childHost = 'localhost'): Promise<{ page: Page; child: Frame }> {
  assert.ok(env);
  const childUrl = new URL(fixtureUrl(env, 'frames/sandboxed-child.html', childHost));
  childUrl.searchParams.set('parentOrigins', originOf('localhost'));
  const parentUrl = new URL(fixtureUrl(env, 'frames/frame-link-parent.html'));
  parentUrl.searchParams.set('frameOrigins', frameOrigins);
  parentUrl.searchParams.set('sandbox', 'allow-scripts');
  parentUrl.searchParams.set('child', childUrl.href);
  const page = await env.browser.newPage();
  await page.goto(parentUrl.href);
  const child = await page.waitForFrame(f => f.url().split('?')[0]?.endsWith('sandboxed-child.html') === true);
  await child.waitForFunction(() => 'DevtoolsAnywhere' in window);
  await page.waitForFunction(() => 'DevtoolsAnywhere' in window);
  return { page, child };
}

/** The parent's merged frames: their namespaces and frame ids. */
const mergedOf = (page: Page) =>
  page.evaluate(() =>
    [...window.__devtoolsAnywhereTest.mergedFrames.frames()].map(([ns, link]) => ({ ns, frameId: link.frameId }))
  );

test('a sandboxed iframe of the page origin is merged when data-frame-origins names sandboxed', async () => {
  const { page, child } = await openSandboxed(`${originOf('127.0.0.1')} sandboxed`);
  try {
    await page.waitForFunction(() => [...window.__devtoolsAnywhereTest.mergedFrames.frames()].length > 0, {
      timeout: 5000,
      polling: 50,
    });
    const [merged] = await mergedOf(page);
    // A namespace of its own (the first, or the next, when the page's ping crossed its first hello).
    assert.ok(merged && merged.ns >= 1);
    // No child target: merged into the page's.
    assert.equal(await page.evaluate(() => [...window.__devtoolsAnywhereTest.childTargets.children()].length), 0);
    await child.waitForFunction(() => window.__devtoolsAnywhereTest.childTargets.parentMerged, {
      timeout: 5000,
      polling: 50,
    });
    // Its frame id is the one the parent gave its element; its ids are in the namespace.
    const own = await child.evaluate(() => window.__devtoolsAnywhereTest.childTargets.parent?.frameId);
    assert.equal(own, merged?.frameId);
    const result = await page.evaluate(
      () =>
        new Promise<unknown>((resolve, reject) => {
          const [, link] = [...window.__devtoolsAnywhereTest.mergedFrames.frames()][0] ?? [];
          if (!link) return reject(new Error('no link'));
          const off = link.onMessage(message => {
            const reply: { id?: number; result?: unknown } = JSON.parse(message);
            if (reply.id !== 7) return;
            off();
            resolve(reply.result);
          });
          link.send(JSON.stringify({ id: 7, method: 'Runtime.evaluate', params: { expression: 'window.marker' } }));
        })
    );
    assert.deepEqual(result, { result: { type: 'string', value: 'sandboxed child of null' } });
  } finally {
    await page.close();
  }
});

test('a merged document linked again (pinged) keeps its namespace; its next document takes another', async () => {
  const { page, child } = await openSandboxed(`${originOf('127.0.0.1')} sandboxed`);
  try {
    const linked = () =>
      page.waitForFunction(() => [...window.__devtoolsAnywhereTest.mergedFrames.frames()].length > 0, {
        timeout: 5000,
        polling: 50,
      });
    await linked();
    // The page's own ping may have crossed the first hello: linked again after it.
    await handshaken(page, child);
    await linked();
    const [first] = await mergedOf(page);
    assert.ok(first);
    const linkOf = () => [...window.__devtoolsAnywhereTest.mergedFrames.frames()][0]?.[1];
    const before = await page.evaluateHandle(linkOf);
    // The parent's ping: the iframe lets its link go and says hello again, the same document.
    await page.evaluate(() =>
      document.querySelector('iframe')?.contentWindow?.postMessage({ type: 'devtools-anywhere:frame-ping' }, '*')
    );
    await page.waitForFunction(
      old => [...window.__devtoolsAnywhereTest.mergedFrames.frames()][0]?.[1] !== old,
      {
        timeout: 5000,
        polling: 50,
      },
      before
    );
    await linked();
    assert.deepEqual(await mergedOf(page), [first]);
    // Reloaded: another document, another namespace.
    await page.evaluate(() => {
      const iframe = document.querySelector('iframe');
      if (iframe) iframe.setAttribute('src', iframe.getAttribute('src') ?? '');
    });
    await page.waitForFunction(
      ns => [...window.__devtoolsAnywhereTest.mergedFrames.frames()].some(([n]) => n !== ns),
      { timeout: 5000, polling: 50 },
      first.ns
    );
    const [next] = await mergedOf(page);
    assert.ok(next && next.ns > first.ns);
    assert.equal(next.frameId, first.frameId);
  } finally {
    await page.close();
  }
});

test('a sandboxed iframe is not merged unless data-frame-origins names sandboxed', async () => {
  const { page, child } = await openSandboxed(originOf('127.0.0.1'));
  try {
    await handshaken(page, child);
    assert.deepEqual(await mergedOf(page), []);
    assert.equal(await childLinked(child), false);
  } finally {
    await page.close();
  }
});

test('a sandboxed iframe of another site is not merged: Chrome gives it a target of its own', async () => {
  const { page, child } = await openSandboxed('sandboxed', '127.0.0.1');
  try {
    await handshaken(page, child);
    assert.deepEqual(await mergedOf(page), []);
    assert.equal(await childLinked(child), false);
  } finally {
    await page.close();
  }
});

// A cross-origin <embed> has no contentWindow, and its window no frameElement the parent can
// read: its hello's window is told to be its embed's when that is the only embed of the document
// whose window is not known, and the window the only child window no element is known to hold.
const embedOpen = () => open(originOf('127.0.0.1'), originOf('localhost'), '127.0.0.1', 'embed');

test('a cross-origin embed, the only one of its document, is linked like an iframe', async () => {
  const { page, child } = await embedOpen();
  try {
    await waitForLink(page);
    await waitForChildLinked(child);
    const result = await command(page, 'Runtime.evaluate', { expression: 'window.marker' });
    assert.deepEqual(result, { result: { type: 'string', value: `child of ${originOf('127.0.0.1')}` } });
  } finally {
    await page.close();
  }
});

test('a cross-origin embed reloaded links again, with the same frame id', async () => {
  const { page, child } = await embedOpen();
  try {
    await waitForLink(page);
    await reloadChild(page, child);
    await waitForLink(page, 2);
    const [first, second] = await links(page);
    assert.equal(first?.closed, true);
    assert.equal(second?.closed, false);
    assert.equal(second?.frameId, first?.frameId);
  } finally {
    await page.close();
  }
});

test('moving a cross-origin embed closes its link; the document it loads there links again, as another frame', async () => {
  const { page } = await embedOpen();
  try {
    await waitForLink(page);
    await page.evaluate(() => {
      const embed = document.getElementById('child');
      if (embed) document.body.prepend(embed);
    });
    await waitForClosed(page, 0);
    await waitForLink(page, 2);
    const [first, second] = await links(page);
    assert.equal(second?.closed, false);
    assert.notEqual(second?.frameId, first?.frameId);
    assert.equal(await openLinks(page), 1);
  } finally {
    await page.close();
  }
});

test("a second cross-origin embed is linked too: the first one's window is known", async () => {
  const { page, child } = await embedOpen();
  try {
    await waitForLink(page);
    const childUrl = child.url();
    await page.evaluate(url => {
      const embed = document.createElement('embed');
      embed.src = url;
      embed.style.cssText = 'width: 400px; height: 300px';
      document.body.append(embed);
    }, childUrl);
    await waitForLink(page, 2);
    const [first, second] = await links(page);
    assert.equal(first?.closed, false);
    assert.equal(second?.closed, false);
    assert.notEqual(second?.frameId, first?.frameId);
  } finally {
    await page.close();
  }
});

test('two cross-origin embeds put in together are neither linked; left with one, it links unprompted', async () => {
  assert.ok(env);
  const page = await env.browser.newPage();
  try {
    const childUrl = new URL(fixtureUrl(env, 'frames/frame-link-child.html', '127.0.0.1'));
    childUrl.searchParams.set('parentOrigins', originOf('localhost'));
    const parentUrl = new URL(fixtureUrl(env, 'frames/frame-link-parent.html'));
    parentUrl.searchParams.set('frameOrigins', originOf('127.0.0.1'));
    parentUrl.searchParams.set('owner', 'embed');
    await page.goto(parentUrl.href);
    await page.waitForFunction(() => 'DevtoolsAnywhere' in window);
    await recordLinks(page);
    await page.evaluate(url => {
      for (const id of ['a', 'b']) {
        const embed = document.createElement('embed');
        embed.id = id;
        embed.src = url;
        embed.style.cssText = 'width: 400px; height: 300px';
        document.body.append(embed);
      }
    }, childUrl.href);
    await page.waitForFunction(() => window.length === 2, { timeout: 5000, polling: 50 });
    await allHandshaken(page, 2);
    assert.deepEqual(await links(page), [], "either window may be either embed's");
    // One removed: the other is now the only one, and the parent pings its window again.
    await page.evaluate(() => document.getElementById('a')?.remove());
    await waitForLink(page);
    assert.equal(await openLinks(page), 1);
  } finally {
    await page.close();
  }
});

/**
 * Waits until each of the page's `count` child frames has the bundle, and has made the handshake
 * it may make. Not the frames within them: a child page's own DevTools panel is one, which comes
 * at some later moment and never has the bundle. Fails saying which frame, and what it was at.
 */
async function allHandshaken(page: Page, count: number): Promise<void> {
  const children = () => page.frames().filter(f => f.parentFrame() === page.mainFrame());
  const step = async (what: string, done: Promise<unknown>) => {
    try {
      await done;
    } catch (cause) {
      const frames = page
        .frames()
        .map(f => `${f.parentFrame() === page.mainFrame() ? 'child ' : ''}${f.url() || '(no URL)'}`);
      throw new Error(`waiting for ${what}: ${String(cause)}; frames: ${frames.join(', ')}`, { cause });
    }
  };
  await step(
    `${count} child frames`,
    page.waitForFrame(() => children().length >= count, { timeout: 5000 })
  );
  const frames = children();
  assert.equal(frames.length, count, 'child frames');
  for (const [i, frame] of frames.entries()) {
    const name = `child frame ${i + 1} of ${count}`;
    await step(
      `the bundle in ${name}`,
      frame.waitForFunction(() => 'DevtoolsAnywhere' in window, { timeout: 5000, polling: 50 })
    );
    await step(`the message round trips of ${name}`, handshaken(page, frame));
  }
}

/**
 * Waits until a look at the untold windows that a change made before this brings is over. It comes
 * 300 ms after the change, or 600 ms after a look that told none apart (parent.ts, UNTOLD_SETTLE),
 * on a timer of the page's: this later one of the same page's runs after it, however slow that is.
 */
const looked = (page: Page) => page.evaluate(() => new Promise(resolve => setTimeout(resolve, 800)));

/** Opens the parent page trusting 127.0.0.1, with an `<embed id="child">` showing nothing. */
async function embedParent(): Promise<Page> {
  assert.ok(env);
  const page = await env.browser.newPage();
  const parentUrl = new URL(fixtureUrl(env, 'frames/frame-link-parent.html'));
  parentUrl.searchParams.set('frameOrigins', originOf('127.0.0.1'));
  parentUrl.searchParams.set('owner', 'embed');
  await page.goto(parentUrl.href);
  await page.waitForFunction(() => 'DevtoolsAnywhere' in window);
  await recordLinks(page);
  return page;
}

/** The URL of the child page on 127.0.0.1, trusting the parent. */
function linkableChild(): string {
  assert.ok(env);
  const childUrl = new URL(fixtureUrl(env, 'frames/frame-link-child.html', '127.0.0.1'));
  childUrl.searchParams.set('parentOrigins', originOf('localhost'));
  return childUrl.href;
}

/** Adds a rendered embed of `src` (and `type`, if given) to the parent page for each of `ids`, in one task. */
const addEmbeds = (page: Page, ids: string[], src: string, type = '') =>
  page.evaluate(
    (ids, src, type) => {
      for (const id of ids) {
        const embed = document.createElement('embed');
        embed.id = id;
        if (type) embed.type = type;
        embed.src = src;
        embed.style.cssText = 'width: 400px; height: 300px';
        document.body.append(embed);
      }
    },
    ids,
    src,
    type
  );
const addEmbed = (page: Page, id: string, src: string, type = '') => addEmbeds(page, [id], src, type);

// Measured in Chrome 159: an embed whose type is image/svg+xml gets a frame, of an SVG file or of
// any page, as one without a type does; only the other image types get none.
test('a cross-origin embed of type image/svg+xml is linked: Chrome gives it a frame', async () => {
  const page = await embedParent();
  try {
    await addEmbed(page, 'svg', linkableChild(), 'image/svg+xml');
    await waitForLink(page);
    assert.equal(await openLinks(page), 1);
  } finally {
    await page.close();
  }
});

// Measured in Chrome 159: an embed keeps the frame it has when its type is set to an image's, its
// src removed or set to an image's: the window may still be its.
// Seen to hold it at either moment: its cross-origin document there, or still the blank one, of the
// parent's origin, that its frame starts with.
for (const loaded of [true, false])
  test(`an embed made to show an image ${loaded ? 'once loaded' : 'while it loads'} keeps its frame, whose window is not taken for another embed's`, async () => {
    assert.ok(env);
    const page = await embedParent();
    try {
      const other = new URL(fixtureUrl(env, 'frames/child-windows-child.html', '127.0.0.1'));
      other.searchParams.set('n', 'a');
      if (!loaded) other.searchParams.set('delay', '3000');
      await addEmbed(page, 'a', other.href);
      await page.waitForFunction(() => window.length === 1, { timeout: 5000, polling: 50 });
      /** Whether embed a's window has its cross-origin document, which is out of reach. */
      const crossOrigin = () => {
        try {
          return !window[0]?.document;
        } catch {
          return true;
        }
      };
      if (loaded) await page.waitForFunction(crossOrigin, { timeout: 5000, polling: 50 });
      // A client reads the document while embed a may hold a frame.
      await page.evaluate(
        () =>
          new Promise(resolve => {
            const session = window.DevtoolsAnywhere.createCdpSession();
            session.onMessage(resolve);
            void session.dispatch(JSON.stringify({ id: 1, method: 'DOM.getDocument', params: { depth: -1 } }));
          })
      );
      assert.equal(await page.evaluate(crossOrigin), loaded);
      // Then made to show an image, and an embed of an image added, which gets no frame.
      await page.evaluate(() => document.getElementById('a')?.setAttribute('type', 'image/png'));
      await addEmbed(page, 'b', new URL('../assets/pixel.png', other).href);
      // The image has come, and the embed shows it.
      await page.waitForFunction(
        () => performance.getEntriesByType('resource').some(e => e.name.endsWith('/pixel.png')),
        { timeout: 5000, polling: 50 }
      );
      await drawn(page);
      assert.equal(await page.evaluate(() => window.length), 1);
      // Embed a's window loads a page that links: it could be either embed's.
      await page.evaluate(url => {
        const win = window[0];
        if (win) win.location.href = url;
      }, linkableChild());
      const child = await childFrame(page);
      await child.waitForFunction(() => 'DevtoolsAnywhere' in window);
      await handshaken(page, child);
      assert.deepEqual(await links(page), [], "either embed's");
    } finally {
      await page.close();
    }
  });

// An opaque origin's hello is heeded only when the list names sandboxed, as another origin's only
// when the list names it: till then, its window is not taken for any element's.
test("an opaque origin's hello the list does not trust leaves its embed's window unknown", async () => {
  const page = await embedParent();
  try {
    const hello = "<script>parent.postMessage({ type: 'devtools-anywhere:frame-hello', id: 'opaque' }, '*')</script>";
    await addEmbed(page, 'a', `data:text/html,${encodeURIComponent(hello)}`, 'text/html');
    // Its hello, posted while it loaded, has come: the page hears a message posted after it.
    const opaque = await page.waitForFrame(f => f.url().startsWith('data:'), { timeout: 5000 });
    await opaque.waitForFunction(() => document.readyState === 'complete', { polling: 50, timeout: 5000 });
    await handshaken(page, opaque);
    // Had embed a's window been recognized from its hello, the second embed's would be told apart.
    await addEmbed(page, 'b', linkableChild());
    const child = await childFrame(page);
    await child.waitForFunction(() => 'DevtoolsAnywhere' in window);
    await handshaken(page, child);
    assert.deepEqual(await links(page), [], "either window may be either embed's");
  } finally {
    await page.close();
  }
});

// Telling embeds apart lays the page out (getClientRects on each embed): while two stay untold,
// it is done once the page's changes settle, not on every change, nor on changes that cannot
// make an embed loadable or shown.
test('untold embed windows are looked at again only once relevant changes settle', async () => {
  const page = await embedParent();
  try {
    // Together: the first, alone for a moment, could link, and the second then be told apart.
    await addEmbeds(page, ['a', 'b'], linkableChild());
    await page.waitForFunction(() => window.length === 2, { timeout: 5000, polling: 50 });
    await allHandshaken(page, 2);
    // The look their being put in brought is over.
    await looked(page);
    assert.deepEqual(await links(page), []);
    // Counts the layouts asked of embeds from now on.
    await page.evaluate(() => {
      const own = Element.prototype.getClientRects;
      window.__rects = 0;
      Element.prototype.getClientRects = function (this: Element) {
        if (this.localName === 'embed') window.__rects = (window.__rects ?? 0) + 1;
        return own.call(this);
      };
    });
    /** Makes `change` every 100 ms for 1.5 s, and gives the layouts asked of embeds by its end. */
    const churn = (change: () => void) =>
      page.evaluate(
        change =>
          new Promise<number | undefined>(resolve => {
            let n = 0;
            const timer = setInterval(() => {
              new Function(change)();
              if (++n === 15) {
                clearInterval(timer);
                resolve(window.__rects);
              }
            }, 100);
          }),
        `(${String(change)})()`
      );
    // An attribute that changes nothing of the embeds, for 1.5 s.
    await churn(() => document.body.toggleAttribute('data-x'));
    await looked(page);
    assert.equal(await page.evaluate(() => window.__rects), 0, 'an irrelevant attribute');
    // A class, which may hide an embed, every 100 ms for 1.5 s: looked at once it settles.
    assert.equal(await churn(() => document.body.classList.toggle('x')), 0, 'while the page keeps changing');
    // Once it settled.
    await page.waitForFunction(() => Number(window.__rects) > 0, { timeout: 5000, polling: 50 });
  } finally {
    await page.close();
  }
});
