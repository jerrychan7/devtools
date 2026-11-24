// What a page's first script sees of the emulation Chrome keeps across reloads, for
// reload-settings.test.ts: loaded right after the probe, before the page's other scripts.
if (location.search.includes('reload-settings')) {
  const first = {
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    locale: Intl.DateTimeFormat().resolvedOptions().locale,
    cookieEnabled: navigator.cookieEnabled,
    touchPoints: navigator.maxTouchPoints,
    touchHandlers:
      'ontouchstart' in window &&
      'ontouchend' in document &&
      'ontouchmove' in HTMLElement.prototype &&
      (() => {
        try {
          return document.createEvent('TouchEvent') instanceof TouchEvent;
        } catch {
          return false;
        }
      })(),
    latitude: undefined,
  };
  window.__first = first;
  window.__firstGetHours = Date.prototype.getHours;
  navigator.geolocation.getCurrentPosition(
    p => (first.latitude = p.coords.latitude),
    () => (first.latitude = null),
    { timeout: 1000 }
  );
}
