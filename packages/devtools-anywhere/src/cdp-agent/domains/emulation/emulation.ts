import type { Protocol } from 'devtools-protocol';
import type { Context } from '../../core/context';
import { CdpError } from '../../core/session';
import { setForcedColors } from './paint/forced-colors';
import { injectOwnStyle } from './inject/inject';
import { matchMediaRewrite } from './rewrite/match-media';
import { MediaEmulation } from './media';
import { onMediaRewriteChange, rewriteColorScheme, rewriteMedia, rewriteValues, useFetch } from './rewrite/rewrite';
import { safeAreaCss, safeAreaRewrite } from './safe-area/safe-area';
import { useShadowRoots } from './inject/trees';
import { VISION, setVision, useVisionContext } from './paint/vision';
import { persist, setBackground } from './page-api/early';
import { endCookieDisabled, setCookieDisabled } from './page-api/cookies';
import { endGeolocation, setGeolocation } from './page-api/geolocation';
import { endIdle, setIdle, watchIdleDetectors } from './page-api/idle';
import { endTimeLocale, setLocale, setTimeZone } from './page-api/time-locale';
import { endTouch, setTouch } from './page-api/touch';

/**
 * What each emulation is set to by which session: like Chrome's, it is the page's, the last
 * session to set it wins, and it ends with the session that set it. The media features are not
 * here: each session keeps its own, and the others' stay (`media`).
 */
const owners = new Map<string, object>();

function own(owner: object, what: string, active: boolean) {
  if (active) owners.set(what, owner);
  else owners.delete(what);
}

/** Whether the safe area rewrite is in place: installed when an inset is first emulated, removed when none is. */
let safeAreaRewriting = false;

/**
 * Emulates the insets set (null: none, which ends the emulation), and returns whether one is set. The
 * rewrite of the page's style sheets is installed once, and a later change of the values only sets the
 * custom properties of the emulation's own style sheet (safe-area.ts).
 */
function emulateSafeArea(insets: Protocol.Emulation.SafeAreaInsets | null): boolean {
  const css = insets && safeAreaCss(insets);
  if (!css) {
    if (safeAreaRewriting) rewriteValues('safeArea', null);
    safeAreaRewriting = false;
    injectOwnStyle('safeArea', null);
    return false;
  }
  if (!safeAreaRewriting) rewriteValues('safeArea', safeAreaRewrite);
  safeAreaRewriting = true;
  injectOwnStyle('safeArea', css);
  return true;
}

const RESETS: Record<string, () => void> = {
  safeArea: () => void emulateSafeArea(null),
  vision: () => setVision('none'),
  background: () => setBackground(undefined),
};

/** The media emulation of the page, as the sessions have set it (media.ts). */
const media = new MediaEmulation();

export function registerEmulation(ctx: Context) {
  const { session } = ctx;
  useVisionContext(ctx.probe.top, ctx.shadowRoots);
  useShadowRoots(ctx.shadowRoots);
  useFetch(ctx.probe.fetch);
  // What matchMedia() reports follows the media emulation in effect, whichever session changed it (probe/media.ts).
  watchIdleDetectors();
  const stopMatchMedia = onMediaRewriteChange(() => ctx.probe.media?.set(matchMediaRewrite()));
  session.register('Emulation', {
    // Done by rewriting the media queries of the page's style sheets, the `media` of its <source> elements
    // and the `sizes` of its images (domains/emulation/rewrite/rewrite.ts), and for forced colors by the palette and
    // the marks of forced-colors.ts.
    setEmulatedMedia(params: Protocol.Emulation.SetEmulatedMediaRequest) {
      rewriteMedia('media', media.set(session, params));
      rewriteColorScheme(media.colorScheme());
      setForcedColors(media.forcedColors(), media.colorScheme());
    },
    // Done by rewriting env(safe-area-inset-*) in the page's style sheets and style attributes to read custom
    // properties (safe-area.ts).
    setSafeAreaInsetsOverride({ insets }: Protocol.Emulation.SetSafeAreaInsetsOverrideRequest) {
      own(session, 'safeArea', emulateSafeArea(insets));
    },
    // Chrome's SVG filters, as the backdrop filter of a mask in the top layer (vision.ts).
    setEmulatedVisionDeficiency({ type }: Protocol.Emulation.SetEmulatedVisionDeficiencyRequest) {
      if (type !== 'none' && !VISION[type]) throw new CdpError('Unknown vision deficiency type', -32602);
      setVision(type);
      own(session, 'vision', type !== 'none');
    },
    // What the page's scripts see is changed by wrapping the APIs that give it (page-api/). What Chrome
    // keeps across reloads is copied for the next document's first scripts (page-api/early.ts).
    setGeolocationOverride: kept((params: Protocol.Emulation.SetGeolocationOverrideRequest) =>
      setGeolocation(session, params)
    ),
    clearGeolocationOverride: kept(() => setGeolocation(session, undefined)),
    setTimezoneOverride: kept(({ timezoneId }: Protocol.Emulation.SetTimezoneOverrideRequest) =>
      setTimeZone(session, timezoneId)
    ),
    setLocaleOverride: kept(({ locale }: Protocol.Emulation.SetLocaleOverrideRequest) => setLocale(session, locale)),
    setDocumentCookieDisabled: kept(({ disabled }: Protocol.Emulation.SetDocumentCookieDisabledRequest) =>
      setCookieDisabled(session, disabled)
    ),
    setIdleOverride: (params: Protocol.Emulation.SetIdleOverrideRequest) => setIdle(session, params),
    clearIdleOverride: () => setIdle(session, undefined),
    setTouchEmulationEnabled: kept((params: Protocol.Emulation.SetTouchEmulationEnabledRequest) =>
      setTouch(session, params)
    ),
    // The color behind a page with no background of its own, on screen (paint/default-background.ts)
    // and in Page.captureScreenshot's images (page/render.ts).
    setDefaultBackgroundColorOverride: kept(
      ({ color }: Protocol.Emulation.SetDefaultBackgroundColorOverrideRequest) => {
        setBackground(color);
        own(session, 'background', color !== undefined);
      }
    ),
  });
  session.onReset(() => {
    // The session ends as a call with nothing, as Chrome's does: whoever set the media type, it goes.
    rewriteMedia('media', media.end(session));
    rewriteColorScheme(media.colorScheme());
    setForcedColors(media.forcedColors(), media.colorScheme());
    // Told of this change too, so that matchMedia() follows it; after that, this session's listener is not kept.
    stopMatchMedia();
    endGeolocation(session);
    endTimeLocale(session);
    endCookieDisabled(session);
    endIdle(session);
    endTouch(session);
    for (const [what, owner] of owners) {
      if (owner !== session) continue;
      owners.delete(what);
      RESETS[what]?.();
    }
    persist();
  });
}

/** A command handler that then copies what Chrome keeps across reloads (page-api/early.ts). */
function kept<P>(handler: (params: P) => void): (params: P) => void {
  return params => {
    handler(params);
    persist();
  };
}
