// Whether DevTools blocks a URL or has it offline, from the conditions the agent posts shell mode's Service
// Worker (messages.ts), as domains/network/conditions.ts decides it for fetch() and XHR. Used by the worker: no
// DOM types, and not part of the probe's bundle.
import type { SessionConditions } from './messages';

/** Whether a URLPattern string matches `url`; one that does not parse matches nothing. */
function matches(pattern: string, url: string): boolean {
  try {
    return new URLPattern(pattern).test(url);
  } catch {
    return false;
  }
}

/** Whether a session blocks `url`: the first URL pattern matching it decides, then the wildcards. */
function blocks(s: SessionConditions, url: string): boolean {
  for (const { urlPattern, block } of s.patterns) if (matches(urlPattern, url)) return block;
  return s.wildcards.some(source => {
    try {
      return new RegExp(source).test(url);
    } catch {
      return false;
    }
  });
}

/** Whether a session has the page offline for `url`: the first rule matching it decides. */
function offlineFor(s: SessionConditions, url: string): boolean {
  if (typeof s.offline === 'boolean') return s.offline;
  const rule = s.offline.find(c => !c.urlPattern || matches(c.urlPattern, url));
  return !!rule?.offline;
}

/** Whether some session blocks `url`, and whether some session has it offline. */
export const conditionsFor = (sessions: SessionConditions[], url: string) => ({
  blocked: sessions.some(s => blocks(s, url)),
  offline: sessions.some(s => offlineFor(s, url)),
});
