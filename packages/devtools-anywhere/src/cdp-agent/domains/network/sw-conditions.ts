// Shell mode's Service Worker applies Network.setBlockedURLs, offline, setExtraHTTPHeaders and setCacheDisabled to
// the requests it sees (service-worker.ts), which the probe's fetch() and XHR hooks do not: the document's own,
// style sheets, scripts, images, fonts, beacons, EventSource, workers. The agent posts it every session's settings
// each time they change (conditions.ts). Not on load: the worker keeps the last ones, so that they hold while the
// page reloads, as Chrome's do, until the relay replays the commands to the new document's agent.
import { NETWORK_CONDITIONS, type NetworkConditions } from '../../probe/messages';
import { readShellConfig, tabId } from '../../probe/shell';
import { type Settings, settingsListeners } from './conditions';
import type { Probe } from '../../probe/types';

/** Shell mode's worker, when it controls this page; not the site's own. */
function ourWorker(): ServiceWorker | undefined {
  const url = readShellConfig()?.serviceWorker;
  let controller: ServiceWorker | null | undefined;
  try {
    controller = navigator.serviceWorker?.controller;
  } catch {
    // An opaque origin.
  }
  if (!url || !controller) return undefined;
  const ours = new URL(url, location.href);
  const theirs = new URL(controller.scriptURL);
  return theirs.origin === ours.origin && theirs.pathname === ours.pathname ? controller : undefined;
}

/** The message for the sessions' settings. */
export function conditionsMessage(all: Settings[], own: Iterable<string>): NetworkConditions {
  const headers: Record<string, string> = {};
  for (const s of all) Object.assign(headers, s.headers);
  return {
    type: NETWORK_CONDITIONS,
    sessions: all.map(s => ({
      patterns: s.patterns.map(({ urlPattern, block }) => ({ urlPattern, block })),
      wildcards: s.wildcards.map(re => re.source),
      offline:
        typeof s.offline === 'boolean'
          ? s.offline
          : s.offline.map(({ urlPattern, offline }) => ({ urlPattern, offline: !!offline })),
    })),
    headers,
    cacheDisabled: all.some(s => s.cacheDisabled),
    own: [...own],
    tab: tabId(),
  };
}

let registered = false;

export function registerServiceWorkerConditions(probe: Probe) {
  if (registered) return;
  registered = true;
  settingsListeners.add(all => ourWorker()?.postMessage(conditionsMessage(all, probe.ownUrls)));
}
