// Shell mode by default: the zero-config probe enters it on the first load, falls back to the
// page on its own when the page cannot be framed, and keeps the address bar on the page shown.
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Page } from 'puppeteer-core';
import { clickF12, launch, setUpAndTearDown } from '../../support/browser.ts';
import type { Env } from '../../support/browser.ts';

let env: Env | undefined;
let page: Page;
let url = '';

setUpAndTearDown(
  async () => {
    env = await launch();
    url = env.baseUrl + '/tests/e2e/pages/shell/default-shell.html';
  },
  () => env?.close()
);
beforeEach(async () => {
  await page?.close();
  assert.ok(env);
  // A new page: a new tab, with sessionStorage of its own.
  page = await env.browser.newPage();
});

/** Whether the top-level document is the shell, and the URL of the page shown in it. */
const shellState = () =>
  page.evaluate(() => {
    const frame = document.getElementById('devtools-anywhere-page');
    return {
      inShell: !!document.querySelector('devtools-anywhere[data-shell]') && frame instanceof HTMLIFrameElement,
      pageUrl: frame instanceof HTMLIFrameElement ? (frame.contentWindow?.location.href ?? '') : location.href,
      topUrl: location.href,
      open: (() => {
        const panel = document.querySelector('devtools-anywhere')?.shadowRoot?.querySelector('.panel');
        return !!panel && getComputedStyle(panel).display !== 'none';
      })(),
    };
  });

test('the first load enters shell mode at once, with DevTools hidden', async () => {
  let documents = 0;
  page.on('request', r => {
    if (r.url().startsWith(url)) documents++;
  });
  await page.goto(url);
  await page.waitForFunction(() => document.querySelector('devtools-anywhere[data-shell]'));
  const state = await shellState();
  assert.equal(state.inShell, true);
  assert.equal(state.open, false);
  // The top-level document, then the page in the shell: no reload in between.
  await page.waitForFunction(() => {
    const frame = document.getElementById('devtools-anywhere-page');
    return frame instanceof HTMLIFrameElement && frame.contentDocument?.readyState === 'complete';
  });
  assert.equal(documents, 2);
});

test('DevTools opened in the shell stays open when the top-level page reloads, as in Chrome', async () => {
  await page.goto(url);
  await page.waitForFunction(() => document.querySelector('devtools-anywhere[data-shell]'));
  // The F12 button is in the page iframe, once the bundle has run there.
  const frameHandle = await page.waitForFunction(() => {
    const frame = document.getElementById('devtools-anywhere-page');
    return frame instanceof HTMLIFrameElement && frame.contentWindow && 'DevtoolsAnywhere' in frame.contentWindow
      ? frame
      : null;
  });
  const frame = await frameHandle.asElement()?.contentFrame();
  assert.ok(frame);
  await clickF12(frame);
  await page.waitForFunction(() => {
    const panel = document.querySelector('devtools-anywhere')?.shadowRoot?.querySelector('.panel');
    return !!panel && getComputedStyle(panel).display !== 'none';
  });
  await page.reload();
  await page.waitForFunction(() => document.querySelector('devtools-anywhere[data-shell]'));
  const state = await shellState();
  assert.equal(state.inShell, true);
  assert.equal(state.open, true);
});

test('the address bar follows the page shown, through history and reloads', async () => {
  await page.goto(url);
  await page.waitForFunction(() => {
    const frame = document.getElementById('devtools-anywhere-page');
    return frame instanceof HTMLIFrameElement && frame.contentDocument?.readyState === 'complete';
  });
  // The page's frame: the main frame's other child is DevTools'.
  const framed = () => {
    const frame = page
      .mainFrame()
      .childFrames()
      .find(f => !f.url().includes('fake-frontend'));
    assert.ok(frame, 'the page frame');
    return frame;
  };
  await framed().evaluate(() => history.pushState(null, '', '?pushed'));
  await page.waitForFunction(() => location.search === '?pushed');
  await framed().evaluate(() => {
    location.hash = 'here';
  });
  await page.waitForFunction(() => location.hash === '#here');
  await framed().evaluate(() => history.back());
  await page.waitForFunction(() => location.search === '?pushed' && location.hash === '');
  // A reload shows the page shown, not the first one, in the shell: its element may come after
  // the page's frame, so both are waited for.
  await page.reload();
  await page.waitForFunction(() => {
    const frame = document.getElementById('devtools-anywhere-page');
    return frame instanceof HTMLIFrameElement && frame.contentWindow?.location.search === '?pushed';
  });
  await page.waitForFunction(() => document.querySelector('devtools-anywhere[data-shell]'));
  assert.equal((await shellState()).inShell, true);
});

test("the tab's title follows the page shown, through loads and same-document navigations", async () => {
  await page.goto(url);
  await page.waitForFunction(() => {
    const frame = document.getElementById('devtools-anywhere-page');
    return frame instanceof HTMLIFrameElement && frame.contentDocument?.readyState === 'complete';
  });
  await page.waitForFunction(() => document.title === 'default shell');
  // A same-document navigation after the page changed its title.
  await page.evaluate(() => {
    const frame = document.getElementById('devtools-anywhere-page');
    if (!(frame instanceof HTMLIFrameElement) || !frame.contentWindow) throw new Error('no page frame');
    frame.contentWindow.document.title = 'renamed';
    frame.contentWindow.history.pushState(null, '', '?renamed');
  });
  await page.waitForFunction(() => document.title === 'renamed');
  // Another page, with a title of its own.
  await page.evaluate(() => {
    const frame = document.getElementById('devtools-anywhere-page');
    if (!(frame instanceof HTMLIFrameElement) || !frame.contentWindow) throw new Error('no page frame');
    frame.contentWindow.location.href = '/tests/e2e/pages/shell/shell-page.html';
  });
  await page.waitForFunction(() => document.title === 'shell page' && location.pathname.endsWith('/shell-page.html'));
});

test('a page that refuses to be framed is shown on its own, for the rest of the session', async () => {
  await page.setRequestInterception(true);
  page.on('request', async r => {
    if (!r.isNavigationRequest() || r.frame() === page.mainFrame()) return void r.continue();
    const response = await fetch(r.url());
    await r.respond({
      status: 200,
      headers: { 'content-type': 'text/html', 'x-frame-options': 'DENY' },
      body: await response.text(),
    });
  });
  await page.goto(url);
  await page.waitForFunction(() => window.__pageScriptRan === true, { timeout: 8000 });
  assert.equal((await shellState()).inShell, false);
  await page.reload();
  await page.waitForFunction(() => window.__pageScriptRan === true);
  assert.equal((await shellState()).inShell, false);
});

test('a page that navigates the shell away is shown on its own after a few tries', async () => {
  await page.goto(url + '?bust');
  await page.waitForFunction(
    () => window.__pageScriptRan === true && !document.getElementById('devtools-anywhere-page'),
    {
      timeout: 8000,
    }
  );
  assert.equal(await page.evaluate(() => sessionStorage.getItem('devtools-anywhere:shell-refused')), '1');
});

test("the user's choice wins over data-default-shell-mode", async () => {
  await page.goto(env?.baseUrl + '/tests/e2e/pages/probe/zero-config.html');
  // data-default-shell-mode="off" there: the page on its own.
  await page.waitForFunction(() => document.querySelector('devtools-anywhere'));
  assert.equal((await shellState()).inShell, false);
  await page.evaluate(() => localStorage.setItem('devtools-anywhere:shell-mode', 'on'));
  try {
    await page.reload();
    await page.waitForFunction(() => document.querySelector('devtools-anywhere[data-shell]'));
    assert.equal((await shellState()).inShell, true);
  } finally {
    await page.evaluate(() => localStorage.removeItem('devtools-anywhere:shell-mode'));
  }
});

test('turned off by the user, shell mode is not entered by default', async () => {
  // Set before the page loads: the probe reads it on the first load.
  await page.goto(env?.baseUrl + '/tests/e2e/pages/probe/zero-config.html');
  await page.evaluate(() => localStorage.setItem('devtools-anywhere:shell-mode', 'off'));
  try {
    await page.goto(url);
    await page.waitForFunction(() => window.__pageScriptRan === true && document.querySelector('devtools-anywhere'));
    assert.equal((await shellState()).inShell, false);
    await page.reload();
    await page.waitForFunction(() => window.__pageScriptRan === true && document.querySelector('devtools-anywhere'));
    assert.equal((await shellState()).inShell, false);
  } finally {
    await page.evaluate(() => localStorage.removeItem('devtools-anywhere:shell-mode'));
  }
});

test('a frontend on another origin keeps the page out of shell mode; DevTools still opens', async () => {
  // The same server under another host name: another origin.
  const other = url
    .replace('//localhost:', '//127.0.0.1:')
    .replace('pages/shell/default-shell.html', 'frontends/fake-frontend.html');
  await page.setRequestInterception(true);
  page.on('request', async r => {
    if (r.url() !== url) return void r.continue();
    const response = await fetch(r.url());
    const body = (await response.text()).replace('/tests/e2e/frontends/fake-frontend.html', other);
    await r.respond({ status: 200, headers: { 'content-type': 'text/html' }, body });
  });
  await page.goto(url);
  await page.waitForFunction(() => window.__pageScriptRan === true && document.querySelector('devtools-anywhere'));
  assert.equal((await shellState()).inShell, false);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('devtools-anywhere:shell')), null);
  await clickF12(page);
  await page.waitForFunction(() => {
    const panel = document.querySelector('devtools-anywhere')?.shadowRoot?.querySelector('.panel');
    return !!panel && getComputedStyle(panel).display !== 'none';
  });
});
