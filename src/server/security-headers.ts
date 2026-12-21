/** Headers applied to ALL responses (pages + API) */
export const COMMON_HEADERS: Record<string, string> = {
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff'
};

/**
 * Content-Security-Policy directives, in emission order.
 *
 * Rationale:
 * - 'unsafe-eval' in script-src: Required by @konemono/nostr-login which uses
 *   dynamic code evaluation internally. Remove when the library eliminates this usage.
 * - 'unsafe-inline' in script-src: Required for Svelte event handlers and inline scripts.
 * - 'unsafe-inline' in style-src: Required for Svelte scoped styles and Tailwind CSS v4.
 * - static.cloudflareinsights.com in script-src and cloudflareinsights.com in connect-src:
 *   Cloudflare Web Analytics auto-injects beacon.min.js into HTML, which reports to
 *   /cdn-cgi/rum (same-origin on proxied zones, covered by 'self') or to
 *   https://cloudflareinsights.com/cdn-cgi/rum otherwise. Listed explicitly even though
 *   connect-src `https:` already covers it, so the intent survives tightening connect-src.
 * - frame-ancestors `chrome-extension: moz-extension:`: the browser extension side panel
 *   (src/extension/sidepanel) iframes https://resonote.cc. Chromium and Firefox both
 *   enforce frame-ancestors on extension parents. Firefox moz-extension origins are a
 *   random UUID per install, so only the scheme-source can match. The Chrome extension has
 *   no Web Store ID yet; pinning chrome-extension://<id> is a follow-up after the first
 *   store publish. No 'self' and no http(s) sources: web pages must not frame the app.
 *   It applies to all page responses because the side panel's SPA can navigate or reload
 *   to any route. 'X-Frame-Options: DENY' stays for legacy user agents; modern browsers
 *   ignore X-Frame-Options when frame-ancestors is present.
 */
export const CSP_DIRECTIVES: readonly (readonly [name: string, sources: readonly string[]])[] = [
  ['default-src', ["'self'"]],
  [
    'script-src',
    [
      "'self'",
      "'unsafe-inline'",
      "'unsafe-eval'",
      'https://*.spotify.com',
      'https://*.spotifycdn.com',
      'https://*.youtube.com',
      'https://*.soundcloud.com',
      'https://*.vimeo.com',
      'https://*.spreaker.com',
      'https://*.mixcloud.com',
      'https://*.podbean.com',
      'https://static.cloudflareinsights.com'
    ]
  ],
  ['style-src', ["'self'", "'unsafe-inline'", 'https://*.googleapis.com']],
  ['font-src', ["'self'", 'https://*.gstatic.com']],
  ['img-src', ["'self'", 'https:', 'data:']],
  ['media-src', ["'self'", 'https:']],
  ['connect-src', ["'self'", 'https:', 'wss:', 'https://cloudflareinsights.com']],
  [
    'frame-src',
    [
      'https://*.spotify.com',
      'https://*.youtube.com',
      'https://*.vimeo.com',
      'https://*.soundcloud.com',
      'https://*.mixcloud.com',
      'https://*.spreaker.com',
      'https://*.nicovideo.jp',
      'https://*.podbean.com',
      'https://*.apple.com'
    ]
  ],
  ['frame-ancestors', ['chrome-extension:', 'moz-extension:']]
];

export const CONTENT_SECURITY_POLICY = CSP_DIRECTIVES.map(([name, sources]) =>
  [name, ...sources].join(' ')
).join('; ');

/** Headers applied only to page responses (not API). */
export const PAGE_HEADERS: Record<string, string> = {
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()'
};
