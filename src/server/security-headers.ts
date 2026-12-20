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
  ['frame-ancestors', ["'none'"]]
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
