// The time zone and locale a tab shares with its opener when the two are of the same site but not of the
// same origin (another port, say), where neither can read the other's (early-handle.ts links those of the
// same origin). Chrome 159 gives such a tab its opener's, live and both ways (measured: localhost and
// 127.0.0.1 across ports share them; a.localhost and b.localhost, localhost and 127.0.0.1 do not). Here the
// two say them to each other with postMessage: the opened tab to its opener (window.opener), the opener to
// the tabs that said hello to it, whose opener it is. Only a time zone and a locale are taken, only from
// that window, and only when it is of the same site. The opened tab says hello only to its referrer's
// origin, when of its site: every three seconds while the opener answers, so that a reloaded opener
// learns of it; while it does not, at twice the last wait, up to a minute. The opened tab's first scripts run before the opener's answer comes.
import { EARLY } from './windows';
import { currentTimeLocale, setLocale, setTimeZone, timeLocaleListeners } from './time-locale';
import type { TimeLocale } from './time-locale-realm';

/** Marks our messages. */
const TAG = '__devtoolsAnywhereTimeLocale__';
const HELLO_EVERY = 1000;
const HELLO_ANSWERED = 3000;
const HELLO_MOST = 60000;
/** The cookies a page may have, readable, for its site to be told with one more. */
const COOKIES_MOST = 150;

interface Message {
  [TAG]: 1;
  hello?: 1;
  state?: TimeLocale;
}

/** The page's window: the top page's, which the agent runs in. */
const page = globalThis as Window & typeof globalThis;

/**
 * The registrable domain of this page's host, as the browser decides it: the shortest of its suffixes
 * that is not a public suffix. An IP address or a host of one label is its own site. Undefined when it
 * cannot be told.
 */
function siteOf(host: string): string | undefined {
  if (!host.includes('.') || /^[\d.]+$/.test(host) || host.startsWith('[')) return host;
  const labels = host.split('.');
  /** The host's suffixes of two labels or more, shortest first. */
  const suffixes: string[] = [];
  for (let i = labels.length - 2; i >= 0; i--) suffixes.push(labels.slice(i).join('.'));
  // A cookie of a name of its own, which a public suffix does not take, set and removed at once
  // (docs/limitations.md). Not document.domain, which a public suffix also refuses: where it changes
  // nothing (an agent cluster keyed by origin), Chrome 159 logs a warning to the console on success.
  const cookie = Object.getOwnPropertyDescriptor(page.Document.prototype, 'cookie');
  if (!cookie?.get || !cookie.set) return undefined;
  // Past 180 cookies on a registrable domain, Chrome 159 evicts the oldest down to 150 (measured): a page
  // near that many is left alone (docs/limitations.md). Those it cannot read (HttpOnly, another path) are
  // not counted.
  const had = cookie.get.call(page.document) as string;
  if (had && had.split('; ').length >= COOKIES_MOST) return undefined;
  const name = `__devtools_anywhere_site_${Math.random().toString(36).slice(2)}`;
  for (const suffix of suffixes) {
    cookie.set.call(page.document, `${name}=1; domain=${suffix}; path=/`);
    if ((cookie.get.call(page.document) as string).split('; ').includes(`${name}=1`)) {
      cookie.set.call(page.document, `${name}=; domain=${suffix}; path=/; max-age=0`);
      return suffix;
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
/** Whether the opener spoke since the last hello. */
let answered = false;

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
    if (fromOpener) {
      openerOrigin = event.origin;
      answered = true;
    }
    if (fromOpened) opened.set(source, event.origin);
    if (data.hello && fromOpened) source.postMessage(message({ state: currentTimeLocale() }), event.origin);
    if (data.state && typeof data.state === 'object') hear(data.state);
  });
  timeLocaleListeners.add(say);
  const opener = page.opener as Window | null;
  if (!opener || !otherOrigin(opener)) return;
  // The opener's origin, before it answers: the referrer's (cross-origin, the browser's default policy
  // sends the origin). A hello goes to that origin only, and only when it is of this site: a window of
  // another origin there, or another site, gets none. None without a referrer (a policy of no-referrer).
  const target = referrerOrigin();
  if (!target || target === location.origin || !sameSite(target)) return;
  // Every second at first, every three while the opener answers: its new document, once it reloads,
  // learns of this tab from the next hello. Unanswered (an opener gone to another origin, or without the
  // agent), at twice the last wait, up to a minute.
  let wait = HELLO_EVERY / 2;
  const hello = () => {
    if (opener.closed) return;
    wait = answered ? HELLO_ANSWERED : Math.min(wait * 2, HELLO_MOST);
    answered = false;
    opener.postMessage(message({ hello: 1 }), openerOrigin ?? target);
    setTimeout(hello, wait);
  };
  hello();
}

/** The origin of this document's referrer, or undefined. */
function referrerOrigin(): string | undefined {
  try {
    const get = Object.getOwnPropertyDescriptor(page.Document.prototype, 'referrer')?.get;
    const origin = new URL(get?.call(page.document) as string).origin;
    return origin === 'null' ? undefined : origin;
  } catch {
    return undefined;
  }
}
