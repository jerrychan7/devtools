// A service worker that notes every fetch event it gets (URL and cache mode) and lets the request
// go on as it would without it. The page asks for the list by posting 'FETCHES'.
const seen = [];
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  seen.push(`${e.request.url} ${e.request.cache}`);
});
self.addEventListener('message', e => {
  if (e.data === 'FETCHES') e.source?.postMessage({ fetches: seen });
});
