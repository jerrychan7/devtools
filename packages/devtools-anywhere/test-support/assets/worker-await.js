// A module worker that awaits before it sets onmessage (test-support/worker-policy.html): which of
// the page's messages its first listener and onmessage get.
const got = [];
self.addEventListener('message', e => got.push(`early:${e.data}`));
await new Promise(r => setTimeout(r, 200));
onmessage = e => {
  got.push(e.data);
  if (e.data === 'end') postMessage(got.join(','));
};
