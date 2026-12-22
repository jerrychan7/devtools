// A worker that makes a request from its first line, and tells how it went when asked (worker-target tests).
const first = fetch('/api/echo?top-of-worker').then(
  r => `status ${r.status}`,
  e => String(e)
);
onmessage = async () => postMessage(await first);
