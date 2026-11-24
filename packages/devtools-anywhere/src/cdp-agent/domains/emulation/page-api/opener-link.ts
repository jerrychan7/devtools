// The time zone and locale a tab shares with its opener when the two are of the same site but not of the
// same origin (another port, say), where neither can read the other's (early-handle.ts links those of the
// same origin). Chrome 159 gives such a tab its opener's, live and both ways (measured: localhost and
// 127.0.0.1 across ports share them; a.localhost and b.localhost, localhost and 127.0.0.1 do not). Here the
// two say them to each other with postMessage: the opened tab to its opener (window.opener), the opener to
// the tabs that said hello to it, whose opener it is. Only a time zone and a locale are taken, only from
// that window, and only when it is of the same site; the opened tab says hello again every second, so
// that a reloaded opener learns of it. The opened tab's first scripts run before the opener's answer comes.
import { EARLY } from './windows';
import { currentTimeLocale, setLocale, setTimeZone, timeLocaleListeners } from './time-locale';
import type { TimeLocale } from './time-locale-realm';

/** Marks our messages. */
const TAG = '__devtoolsAnywhereTimeLocale__';
const HELLO_EVERY = 1000;

interface Message {
  [TAG]: 1;
  hello?: 1;
  state?: TimeLocale;
}

/** The page's window: the top page's, which the agent runs in. */
const page = globalThis as Window & typeof globalThis;

/**
 * The registrable domain of this page's host, as the browser decides it: the shortest of its suffixes
 * that takes a cookie of its own (a public suffix does not), with the browser's own document.cookie.
 * An IP address or a host of one label is its own site. Undefined when cookies cannot be set.
 */
function siteOf(host: string): string | undefined {
  if (!host.includes('.') || /^[\d.]+$/.test(host) || host.startsWith('[')) return host;
  const cookie = Object.getOwnPropertyDescriptor(page.Document.prototype, 'cookie');
  if (!cookie?.get || !cookie.set) return undefined;
  const labels = host.split('.');
  const name = '__devtools_anywhere_site';
  for (let i = labels.length - 2; i >= 0; i--) {
    const domain = labels.slice(i).join('.');
    cookie.set.call(page.document, `${name}=1; domain=${domain}; path=/`);
    const set = (cookie.get.call(page.document) as string).split('; ').includes(`${name}=1`);
    if (set) {
      cookie.set.call(page.document, `${name}=; domain=${domain}; path=/; max-age=0`);
      return domain;
    }
  }
  return undefined;
}

let mySite: string | undefined | null = null;

/** Whether `origin` is of this page's site: the same scheme, and its host within this page's registrable domain. */
function sameSite(origin: string): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== location.protocol) return false;
  if (url.hostname === location.hostname) return true;
  if (mySite === null) mySite = siteOf(location.hostname);
  if (!mySite || !mySite.includes('.')) return false;
  return url.hostname === mySite || url.hostname.endsWith('.' + mySite);
}

/** Whether `w` is of another origin than this page (reading its document fails). */
function otherOrigin(w: Window): boolean {
  try {
    void w.document;
    return false;
  } catch {
    return true;
  }
}

const message = (fields: Omit<Message, typeof TAG>): Message => ({ [TAG]: 1, ...fields });

/** The tabs of the same site this page opened that said hello, with their origin. */
const opened = new Map<Window, string>();
/** The opener's origin, once it answered: messages go to that origin only. */
let openerOrigin: string | undefined;
/** What was said last, so that what was heard is not said back. */
let said = '';

function say(state: TimeLocale) {
  const text = JSON.stringify({ timeZone: state.timeZone, locale: state.locale });
  if (text === said) return;
  said = text;
  const out = message({ state: { timeZone: state.timeZone, locale: state.locale } });
  const opener = page.opener as Window | null;
  if (opener && openerOrigin && !opener.closed) opener.postMessage(out, openerOrigin);
  for (const [tab, origin] of opened) {
    if (tab.closed) opened.delete(tab);
    else tab.postMessage(out, origin);
  }
}

/** Takes the time zone and locale heard, as the opener's or the opened tab's session set them. */
function hear(state: TimeLocale) {
  const timeZone = typeof state.timeZone === 'string' ? state.timeZone : '';
  const locale = typeof state.locale === 'string' ? state.locale : undefined;
  said = JSON.stringify({ timeZone: timeZone || undefined, locale });
  try {
    // As settings of no session's: a session of this page holds its own.
    setTimeZone(EARLY, timeZone);
    setLocale(EARLY, locale);
  } catch {
    // A session of this page holds its own, or an unknown locale.
  }
}

let started = false;

/** Starts saying and hearing them, once. */
export function linkOpener(): void {
  if (started) return;
  started = true;
  page.addEventListener('message', event => {
    const data = event.data as Partial<Message> | null;
    if (typeof data !== 'object' || data === null || data[TAG] !== 1) return;
    const source = event.source as Window | null;
    if (!source || !sameSite(event.origin) || event.origin === location.origin) return;
    const fromOpener = source === page.opener;
    let fromOpened = false;
    try {
      fromOpened = source.opener === page;
    } catch {
      // A window of another site.
    }
    if (!fromOpener && !fromOpened) return;
    event.stopImmediatePropagation();
    if (fromOpener) openerOrigin = event.origin;
    if (fromOpened) opened.set(source, event.origin);
    if (data.hello && fromOpened) source.postMessage(message({ state: currentTimeLocale() }), event.origin);
    if (data.state && typeof data.state === 'object') hear(data.state);
  });
  timeLocaleListeners.add(say);
  const opener = page.opener as Window | null;
  if (!opener || !otherOrigin(opener)) return;
  // A hello says nothing: sent to whatever origin the opener has, which answers if of this site.
  const hello = () => {
    if (opener.closed) return clearInterval(timer);
    opener.postMessage(message({ hello: 1 }), '*');
  };
  const timer = setInterval(hello, HELLO_EVERY);
  hello();
}
