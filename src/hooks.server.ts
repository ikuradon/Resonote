import type { Handle } from '@sveltejs/kit/hooks';
import { env, waitUntil } from 'cloudflare:workers';

import { app } from '$server/api/app.js';
import { COMMON_HEADERS, PAGE_HEADERS } from '$server/security-headers.js';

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
