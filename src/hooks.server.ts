import type { Handle } from '@sveltejs/kit/hooks';
import { env, waitUntil } from 'cloudflare:workers';

import { app } from '$server/api/app.js';

/** Headers applied to ALL responses (pages + API) */
const COMMON_HEADERS: Record<string, string> = {
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff'
};

/**
 * Headers applied only to page responses (not API).
 *
 * Content-Security-Policy rationale:
 * - 'unsafe-eval' in script-src: Required by @konemono/nostr-login which uses
 *   dynamic code evaluation internally. Remove when the library eliminates this usage.
 * - 'unsafe-inline' in script-src: Required for Svelte event handlers and inline scripts.
 * - 'unsafe-inline' in style-src: Required for Svelte scoped styles and Tailwind CSS v4.
 */
const PAGE_HEADERS: Record<string, string> = {
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://*.spotify.com https://*.spotifycdn.com https://*.youtube.com https://*.soundcloud.com https://*.vimeo.com https://*.spreaker.com https://*.mixcloud.com https://*.podbean.com",
    "style-src 'self' 'unsafe-inline' https://*.googleapis.com",
    "font-src 'self' https://*.gstatic.com",
    "img-src 'self' https: data:",
    "media-src 'self' https:",
    "connect-src 'self' https: wss:",
    'frame-src https://*.spotify.com https://*.youtube.com https://*.vimeo.com https://*.soundcloud.com https://*.mixcloud.com https://*.spreaker.com https://*.nicovideo.jp https://*.podbean.com https://*.apple.com',
    "frame-ancestors 'none'"
  ].join('; '),
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()'
};

/**
 * Returns a copy of `response` with `headers` applied. SvelteKit 3 may hand back
 * responses whose headers are immutable, so never mutate the original in place.
 */
function withHeaders(response: Response, ...headerSets: Record<string, string>[]): Response {
  const result = new Response(response.body, response);
  for (const headers of headerSets) {
    for (const [key, value] of Object.entries(headers)) {
      result.headers.set(key, value);
    }
  }
  return result;
}

export const handle: Handle = async ({ event, resolve }) => {
  if (event.url.pathname.startsWith('/api/')) {
    // adapter-cloudflare >= 8 no longer passes `event.platform`; bindings and
    // waitUntil come from the `cloudflare:workers` module instead.
    const response = await app.fetch(event.request, env, {
      waitUntil,
      passThroughOnException: () => {},
      props: {}
    });
    return withHeaders(response, COMMON_HEADERS);
  }

  return withHeaders(await resolve(event), COMMON_HEADERS, PAGE_HEADERS);
};
