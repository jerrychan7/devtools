// The worker of test-support/worker.html: runs what the page asks, answers on the port it is given.
console.log('worker started', { n: 1 });

const tasks = {
  // What the worker sees of a fetch() and of an XHR, async and synchronous, to `/api/echo?<marker>`.
  async requests(marker) {
    const fetched = await fetch('/api/echo?' + marker + '-fetch').then(
      r => 'status ' + r.status,
      e => String(e)
    );
    const xhr = await new Promise(resolve => {
      const x = new XMLHttpRequest();
      x.open('GET', '/api/echo?' + marker + '-xhr');
      x.onerror = () => resolve('error ' + x.readyState + ' ' + x.status);
      x.onload = () => resolve('load ' + x.status);
      x.send();
    });
    const x = new XMLHttpRequest();
    x.open('GET', '/api/echo?' + marker + '-sync', false);
    let sync;
    try {
      x.send();
      sync = 'status ' + x.status;
    } catch (e) {
      sync = e.name;
    }
    return { fetched, xhr, sync };
  },
  // A relative URL, as the worker's script would resolve it.
  async relative() {
    const r = await fetch('../../test-support/assets/resource.js');
    return { status: r.status, url: r.url };
  },
  navigator() {
    const { userAgent, appVersion, platform, language, languages, userAgentData } = navigator;
    return { userAgent, appVersion, platform, language, languages, uaPlatform: userAgentData?.platform };
  },
  where() {
    return {
      href: location.href,
      string: String(location),
      pathname: location.pathname,
      instance: location instanceof WorkerLocation,
      name: self.name,
    };
  },
  log(text) {
    console.log(text, [1, 2]);
    return 'logged';
  },
  close() {
    setTimeout(() => self.close());
    return 'closing';
  },
};

self.onmessage = async event => {
  const [name, arg] = event.data;
  event.ports[0].postMessage(await tasks[name](arg));
};
