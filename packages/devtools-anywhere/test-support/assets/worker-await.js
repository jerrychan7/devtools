// A module worker that awaits the page's 'go' before it sets onmessage (worker-page tests): which of
// the page's messages its first listener and onmessage get.
const got = [];
self.addEventListener('message', e => got.push(`early:${e.data}`));
await new Promise(resolve => self.addEventListener('message', e => e.data === 'go' && resolve()));
onmessage = e => {
  got.push(e.data);
  if (e.data === 'end') postMessage(got.join(','));
};
