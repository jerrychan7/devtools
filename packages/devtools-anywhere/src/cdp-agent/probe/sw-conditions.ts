// Whether DevTools blocks a URL or has it offline: the one decision domains/network/conditions.ts makes for the
// page's hooked requests and shell mode's Service Worker makes for the rest, from the conditions the agent posts
// it (messages.ts). No DOM types (the worker uses it), and not part of the probe's bundle.

/** Whether a URLPattern string matches `url`; one that does not parse matches nothing. */
function matches(pattern: string, url: string): boolean {
  try {
    return new URLPattern(pattern).test(url);
  } catch {
    return false;
  }
}

/** Whether a session blocks `url`: the first URL pattern matching it decides, then the wildcards. */
export function blocks(
  patterns: readonly { urlPattern: string; block: boolean }[],
  wildcards: readonly { test(url: string): boolean }[],
  url: string
): boolean {
  for (const { urlPattern, block } of patterns) if (matches(urlPattern, url)) return block;
  return wildcards.some(re => re.test(url));
}

/** Whether a session fails `url` as offline: every request, none, or by the first rule matching it. */
export function offlineFor(
  offline: boolean | readonly { urlPattern?: string | undefined; offline?: boolean | undefined }[],
  url: string
): boolean {
  if (typeof offline === 'boolean') return offline;
  const rule = offline.find(c => !c.urlPattern || matches(c.urlPattern, url));
  return !!rule?.offline;
}
