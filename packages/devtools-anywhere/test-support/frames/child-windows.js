// Shared by child-windows.html and child-windows-parsed.html: what the page hears from its children
// (child-windows-child.html), kept for Runtime.evaluate. `hellos` has one entry per message from a
// child ({ n, name, index }: its number, its window.name, and the index of the message's source in
// window[i], or -1), `sources` each child's window by its number. The query's `child` is the base URL
// of the cross-origin child.
const query = new URLSearchParams(location.search);
const hellos = [];
const sources = {};
addEventListener('message', e => {
  if (typeof e.data !== 'object' || e.data === null || !('hello' in e.data)) return;
  const index = Array.from({ length: window.length }, (_, i) => window[i]).indexOf(e.source);
  hellos.push({ n: e.data.hello, name: e.data.name, index });
  sources[e.data.hello] = e.source;
});

/** The child's URL with its number; the cross-origin child unless `base` is given. */
// oxlint-disable-next-line no-unused-vars -- used by the pages that load this script
function childUrl(n, base = query.get('child')) {
  const url = new URL(base);
  url.searchParams.set('n', n);
  return url.href;
}
