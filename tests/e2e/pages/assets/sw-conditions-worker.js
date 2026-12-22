// A dedicated worker that fetches a URL named after its own query's marker and posts what it got.
const marker = new URL(location.href).searchParams.get('m');
fetch('/api/echo?' + marker + '-wfetch').then(
  r => postMessage('status ' + r.status),
  e => postMessage(String(e))
);
