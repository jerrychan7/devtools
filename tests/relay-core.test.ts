import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RelayCore, type Frame, type Session } from '../packages/relay-core/dist/index.js';

/** A relay whose page is always reachable, recording what it delivers. */
class FakeRelay extends RelayCore {
  readonly delivered: string[] = [];
  readonly received: string[] = [];
  readonly session: Session = this.openSession({ send: message => this.received.push(message) });
  protected canDeliver() {
    return true;
  }
  protected deliver(_session: Session | undefined, data: string) {
    this.delivered.push(data);
  }
  protected frame(): Frame {
    return { id: 'f', url: 'https://example.com/', secure: true };
  }
  say(loaderId: string) {
    this.hello(loaderId);
  }
  hide() {
    this.pagehide();
  }
  fromClient(data: object) {
    this.clientMessage(this.session, JSON.stringify(data));
  }
}

for (const [name, next] of [
  ['back from the back/forward cache', 'l1'],
  ['replaced by a new instance', 'l2'],
] as const) {
  test(`a held Debugger.enable disabled since is failed, not sent to the page ${name}`, () => {
    const relay = new FakeRelay();
    relay.say('l1');
    relay.hide();
    relay.fromClient({ id: 1, method: 'Debugger.enable' });
    relay.fromClient({ id: 2, method: 'Debugger.disable' });
    assert.deepEqual(
      relay.received.map(message => JSON.parse(message) as unknown),
      [1, 2].map(id => ({ id, error: { code: -32000, message: 'Inspected target navigated or closed' } }))
    );
    relay.say(next);
    assert.ok(!relay.delivered.some(message => message.includes('"method":"Debugger.enable"')));
  });
}

/** The relay with the page's messages to the session too. */
class PageRelay extends FakeRelay {
  fromPage(data: object) {
    this.pageMessage(this.session, JSON.stringify(data));
  }
}

const json = (messages: string[]) => messages.map(message => JSON.parse(message) as unknown);

test("a child target's messages pass through as they are, its responses back to the frontend", () => {
  const relay = new PageRelay();
  relay.say('l1');
  const command = { id: 1, method: 'Runtime.evaluate', params: { expression: '1' }, sessionId: 'S1' };
  relay.fromClient(command);
  assert.deepEqual(json(relay.delivered), [command]);
  relay.fromPage({ id: 1, result: {}, sessionId: 'S1' });
  relay.fromPage({ method: 'Runtime.consoleAPICalled', params: {}, sessionId: 'S2' });
  assert.deepEqual(json(relay.received), [
    { id: 1, result: {}, sessionId: 'S1' },
    { method: 'Runtime.consoleAPICalled', params: {}, sessionId: 'S2' },
  ]);
});

test("a new page instance replays none of a child target's enables, and detaches the page's child targets", () => {
  const relay = new PageRelay();
  relay.say('l1');
  relay.fromClient({ id: 1, method: 'Page.enable' });
  relay.fromClient({ id: 2, method: 'Runtime.enable', sessionId: 'S1' });
  relay.fromClient({ id: 3, method: 'Debugger.enable', sessionId: 'S1' });
  const info = (targetId: string) => ({ targetId, type: 'iframe', title: '', url: '', attached: true });
  relay.fromPage({ method: 'Target.attachedToTarget', params: { sessionId: 'S1', targetInfo: info('F1') } });
  // The child's own child: its parent's to detach, which goes with the page.
  relay.fromPage({
    method: 'Target.attachedToTarget',
    params: { sessionId: 'S2', targetInfo: info('F2') },
    sessionId: 'S1',
  });
  relay.fromPage({ method: 'Target.attachedToTarget', params: { sessionId: 'S3', targetInfo: info('F3') } });
  relay.fromPage({ method: 'Target.detachedFromTarget', params: { sessionId: 'S3', targetId: 'F3' } });
  relay.hide();
  relay.fromClient({ id: 4, method: 'Runtime.evaluate', sessionId: 'S1' });
  relay.received.length = 0;
  relay.delivered.length = 0;
  relay.say('l2');
  const received = json(relay.received);
  assert.deepEqual(received[0], { method: 'Target.detachedFromTarget', params: { sessionId: 'S1', targetId: 'F1' } });
  assert.equal(received.filter(m => JSON.stringify(m).includes('detachedFromTarget')).length, 1);
  assert.deepEqual(
    json(relay.delivered).map(m => Reflect.get(Object(m), 'method')),
    ['Page.enable']
  );
});

test("a child target's commands between page instances fail, and none is held", () => {
  const relay = new PageRelay();
  relay.say('l1');
  relay.fromClient({ id: 1, method: 'Debugger.enable', sessionId: 'S1' });
  relay.hide();
  relay.fromClient({ id: 2, method: 'Debugger.enable', sessionId: 'S1' });
  const error = { code: -32000, message: 'Inspected target navigated or closed' };
  assert.deepEqual(json(relay.received), [
    { id: 1, error },
    { id: 2, error },
  ]);
  relay.delivered.length = 0;
  relay.say('l2');
  assert.deepEqual(relay.delivered, []);
});

test('a new page instance is sent the device metrics override the page took, not one it rejected or cleared', () => {
  const resent = (relay: PageRelay) =>
    json(relay.delivered.splice(0)).filter(
      message =>
        typeof message === 'object' &&
        message !== null &&
        'method' in message &&
        message.method === 'Emulation.setDeviceMetricsOverride'
    );
  const relay = new PageRelay();
  relay.say('l1');
  const taken = { width: 400, height: 600, deviceScaleFactor: 1, mobile: false };
  relay.fromClient({ id: 1, method: 'Emulation.setDeviceMetricsOverride', params: taken });
  relay.fromPage({ id: 1, result: {} });
  relay.fromClient({ id: 2, method: 'Emulation.setDeviceMetricsOverride', params: { width: -5 } });
  relay.fromPage({ id: 2, error: { code: -32602, message: 'Width and height values must be positive' } });
  relay.delivered.length = 0;
  relay.say('l2');
  assert.deepEqual(
    resent(relay).map(message =>
      typeof message === 'object' && message !== null ? Reflect.get(message, 'params') : undefined
    ),
    [taken]
  );
  relay.fromClient({ id: 3, method: 'Emulation.clearDeviceMetricsOverride' });
  relay.say('l3');
  assert.deepEqual(resent(relay), []);
});

test('a device metrics override cleared before its answer is not sent to a new page instance', () => {
  const relay = new PageRelay();
  relay.say('l1');
  relay.fromClient({ id: 1, method: 'Emulation.setDeviceMetricsOverride', params: { width: 400, height: 600 } });
  relay.fromClient({ id: 2, method: 'Emulation.clearDeviceMetricsOverride' });
  relay.fromPage({ id: 1, result: {} });
  relay.fromPage({ id: 2, result: {} });
  relay.delivered.length = 0;
  relay.say('l2');
  assert.ok(!relay.delivered.some(body => body.includes('Emulation.setDeviceMetricsOverride')));
});

type Command = [string, object];
const methods = (messages: string[]) =>
  json(messages).map(message => [Reflect.get(Object(message), 'method'), Reflect.get(Object(message), 'params')]);

test('a new page instance is sent, before the enables, the settings Chrome keeps across reloads, the latest of each', () => {
  const relay = new PageRelay();
  relay.say('l1');
  let id = 0;
  const take = (method: string, params: object, answer: object = { result: {} }) => {
    relay.fromClient({ id: ++id, method, params });
    relay.fromPage({ id, ...answer });
  };
  const conditions = { latency: 0, downloadThroughput: -1, uploadThroughput: -1 };
  relay.fromClient({ id: ++id, method: 'Network.enable' });
  take('Network.setBlockedURLs', { urls: ['*a*'] });
  take('Network.setExtraHTTPHeaders', { headers: { 'x-a': '1' } });
  take('Network.setCacheDisabled', { cacheDisabled: true });
  take('Network.emulateNetworkConditions', { offline: true, ...conditions });
  take('Network.setUserAgentOverride', { userAgent: 'N' });
  // One override with Network's, as in Chrome: the latest holds.
  take('Emulation.setUserAgentOverride', { userAgent: 'E' });
  take('Emulation.setEmulatedMedia', { media: 'print' });
  take('Emulation.setEmitTouchEventsForMouse', { enabled: true, configuration: 'mobile' });
  take('Network.enableReportingApi', { enable: true });
  // Rejected: the one before stays.
  take('Network.setBlockedURLs', { urls: 5 }, { error: { code: -32602, message: 'Invalid' } });
  relay.delivered.length = 0;
  relay.say('l2');
  assert.deepEqual(methods(relay.delivered), [
    ['Network.setBlockedURLs', { urls: ['*a*'] }],
    ['Network.setExtraHTTPHeaders', { headers: { 'x-a': '1' } }],
    ['Network.setCacheDisabled', { cacheDisabled: true }],
    ['Network.emulateNetworkConditions', { offline: true, ...conditions }],
    ['Emulation.setUserAgentOverride', { userAgent: 'E' }],
    ['Emulation.setEmulatedMedia', { media: 'print' }],
    ['Emulation.setEmitTouchEventsForMouse', { enabled: true, configuration: 'mobile' }],
    ['Network.enableReportingApi', { enable: true }],
    ['Network.enable', {}],
  ]);
  // Turned off, they are not sent again; one the page
  // never took, sent while it was away, is not either.
  take('Network.setBlockedURLs', { urls: [] });
  take('Network.setExtraHTTPHeaders', { headers: {} });
  take('Network.setCacheDisabled', { cacheDisabled: false });
  take('Network.emulateNetworkConditions', { offline: false, ...conditions });
  take('Network.setUserAgentOverride', { userAgent: '' });
  take('Emulation.setEmulatedMedia', { media: '', features: [] });
  take('Emulation.setEmitTouchEventsForMouse', { enabled: false });
  take('Network.enableReportingApi', { enable: false });
  relay.hide();
  relay.fromClient({ id: ++id, method: 'Network.setBlockedURLs', params: { urls: ['*b*'] } });
  relay.delivered.length = 0;
  relay.say('l3');
  assert.deepEqual(methods(relay.delivered), [['Network.enable', {}]]);
});

test('network conditions are two settings, as in Chrome: failing requests, and navigator.onLine', () => {
  const conditions = { latency: 0, downloadThroughput: -1, uploadThroughput: -1 };
  const emulate = (offline: boolean): Command => ['Network.emulateNetworkConditions', { offline, ...conditions }];
  const override = (offline: boolean): Command => ['Network.overrideNetworkState', { offline, ...conditions }];
  const rules = (offline: boolean): Command => [
    'Network.emulateNetworkConditionsByRule',
    { matchedNetworkConditions: offline ? [{ urlPattern: '*://*:*/api/*', offline, ...conditions }] : [] },
  ];
  const topLevel = (offline: boolean, ruleOffline: boolean): Command => [
    'Network.emulateNetworkConditionsByRule',
    { offline, matchedNetworkConditions: [{ urlPattern: '*://*:*/api/*', offline: ruleOffline, ...conditions }] },
  ];
  const cases: [Command[], Command[]][] = [
    // The rules stay when navigator.onLine is set online.
    // A top-level offline, given, replaces every rule's own: false fails none, true fails those matching.
    [[topLevel(false, true)], []],
    [[topLevel(true, false)], [topLevel(true, false)]],
    [[rules(true), override(false)], [rules(true)]],
    // navigator.onLine stays offline when rules replace which requests fail.
    [
      [emulate(true), rules(true)],
      [emulate(true), rules(true)],
    ],
    [
      [emulate(true), rules(false)],
      [emulate(true), rules(false)],
    ],
    [
      [emulate(true), override(false)],
      [emulate(true), override(false)],
    ],
    [[override(true), emulate(false)], []],
    [
      [override(true), rules(true)],
      [override(true), rules(true)],
    ],
    [[rules(true), emulate(false)], []],
    [
      [rules(true), override(true)],
      [rules(true), override(true)],
    ],
    [
      [emulate(true), override(true)],
      [emulate(true), override(true)],
    ],
  ];
  for (const [taken, resent] of cases) {
    const relay = new PageRelay();
    relay.say('l1');
    for (const [id, [method, params]] of taken.entries()) {
      relay.fromClient({ id, method, params });
      relay.fromPage({ id, result: {} });
    }
    relay.delivered.length = 0;
    relay.say('l2');
    assert.deepEqual(methods(relay.delivered), resent, JSON.stringify(taken));
  }
});

test('a time zone Chrome ignores (unknown, an offset, other letter case) leaves the one kept', () => {
  const relay = new PageRelay();
  relay.say('l1');
  let id = 0;
  const take = (timezoneId: string) => {
    relay.fromClient({ id: ++id, method: 'Emulation.setTimezoneOverride', params: { timezoneId } });
    relay.fromPage({ id, result: {} });
  };
  take('Asia/Tokyo');
  for (const ignored of ['Not/AZone', '+05:30', 'asia/tokyo']) take(ignored);
  relay.delivered.length = 0;
  relay.say('l2');
  assert.deepEqual(methods(relay.delivered), [['Emulation.setTimezoneOverride', { timezoneId: 'Asia/Tokyo' }]]);
  take('Europe/Berlin');
  take('');
  relay.delivered.length = 0;
  relay.say('l3');
  assert.deepEqual(methods(relay.delivered), []);
});
