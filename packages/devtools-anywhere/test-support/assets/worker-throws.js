// A worker script that throws once its listener is set (test-support/worker-policy.html).
onmessage = () => postMessage('pong');
throw new Error('top');
