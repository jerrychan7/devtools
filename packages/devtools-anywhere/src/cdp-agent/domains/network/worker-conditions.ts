// What of the page's network conditions Chrome applies to its dedicated workers, measured: offline
// (emulateNetworkConditions, and ByRule's rules) fails their requests too, and the user agent
// override is given to the workers started while it is on (their navigator.userAgent, appVersion
// and client hints); blocked URLs, extra headers and the cache disabled are the page's only. Each
// worker's own session sets the rest (src/cdp-agent/worker/).
import type { Probe } from '../../probe/types';
import { settingsListeners } from './conditions';
import { currentTimeLocale, timeLocaleListeners } from '../emulation/page-api/time-locale';

let registered = false;

/** Keeps the probe's workers told of the page's offline and user agent, for the page's lifetime. */
export function registerWorkerConditions(probe: Pick<Probe, 'workers'>) {
  const { workers } = probe;
  if (registered || !workers) return;
  registered = true;
  // The page's time zone and locale: Chrome gives them to its workers, running and new (measured).
  const timeLocale = (state: { timeZone?: string | undefined; locale?: string | undefined }) => {
    workers.pageTimeLocale = state.timeZone || state.locale ? { ...state } : undefined;
    for (const record of workers.list) record.control?.postMessage({ timeLocale: { ...state } });
  };
  timeLocale(currentTimeLocale());
  timeLocaleListeners.add(timeLocale);
  settingsListeners.add(all => {
    workers.pageOffline = all.map(s => s.offline).filter(offline => offline !== false);
    for (const record of workers.list) record.control?.postMessage({ pageOffline: workers.pageOffline });
    // The latest session's, as the last command wins in Chrome.
    const ua = [...all].reverse().find(s => s.userAgent)?.userAgent;
    const meta = ua?.userAgentMetadata;
    workers.pageUserAgent = ua && {
      userAgent: ua.userAgent,
      meta: meta && {
        platform: meta.platform,
        mobile: meta.mobile,
        brands: (meta.brands ?? []).map(({ brand, version }) => ({ brand, version })),
      },
    };
  });
}
