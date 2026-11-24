/**
 * Whether Content Security Policies (`policies`, each as a header or `<meta>` gives it, several
 * joined with commas) let `url` be a dedicated worker's script of a page of `origin`, and ask for no
 * Trusted Types: false whenever in doubt. Starting a worker the page did not ask for must never
 * cause a violation (a console error, a report) the page would not have caused itself, so only
 * what surely matches counts: `*`, `'self'`, a scheme, or a host source; a nonce, a hash or
 * `'strict-dynamic'` do not allow a worker's URL.
 */
export function allowsWorker(policies: readonly string[], url: URL, origin: string): boolean {
  for (const policy of policies.join(',').split(',')) {
    const directives = new Map<string, string[]>();
    for (const part of policy.split(';')) {
      const [name, ...tokens] = part.trim().toLowerCase().split(/\s+/);
      if (name && !directives.has(name)) directives.set(name, tokens);
    }
    if (directives.has('require-trusted-types-for')) return false;
    const sources =
      directives.get('worker-src') ??
      directives.get('child-src') ??
      directives.get('script-src') ??
      directives.get('default-src');
    if (sources && !sources.some(source => matches(source, url, origin))) return false;
  }
  return true;
}

/** Whether a source expression surely matches `url`. */
function matches(source: string, url: URL, origin: string): boolean {
  if (source === "'self'") return url.origin === origin;
  if (source === '*') return /^https?:$/.test(url.protocol);
  if (/^[a-z][a-z0-9+.-]*:$/.test(source)) return url.protocol === source;
  const m = /^(?:([a-z][a-z0-9+.-]*):\/\/)?(\*\.)?([^/:]+)(?::(\d+|\*))?(\/.*)?$/.exec(source);
  if (!m || source.startsWith("'")) return false;
  const [, scheme, wild, host, port, path] = m;
  if (scheme && `${scheme}:` !== url.protocol) return false;
  if (wild ? !url.hostname.endsWith(`.${host}`) : url.hostname !== host) return false;
  const defaultPort = url.protocol === 'https:' ? '443' : '80';
  if (port !== '*' && (port ?? defaultPort) !== (url.port || defaultPort)) return false;
  if (!path) return true;
  return path.endsWith('/') ? url.pathname.startsWith(path) : url.pathname === path;
}
