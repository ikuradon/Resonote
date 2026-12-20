import { describe, expect, it } from 'vitest';

import { COMMON_HEADERS, CSP_DIRECTIVES, PAGE_HEADERS } from './security-headers.js';

/** The exact CSP string (before the Cloudflare Web Analytics and extension frame-ancestors changes). */
const BASE_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://*.spotify.com https://*.spotifycdn.com https://*.youtube.com https://*.soundcloud.com https://*.vimeo.com https://*.spreaker.com https://*.mixcloud.com https://*.podbean.com",
  "style-src 'self' 'unsafe-inline' https://*.googleapis.com",
  "font-src 'self' https://*.gstatic.com",
  "img-src 'self' https: data:",
  "media-src 'self' https:",
  "connect-src 'self' https: wss:",
  'frame-src https://*.spotify.com https://*.youtube.com https://*.vimeo.com https://*.soundcloud.com https://*.mixcloud.com https://*.spreaker.com https://*.nicovideo.jp https://*.podbean.com https://*.apple.com',
  "frame-ancestors 'none'"
].join('; ');

function parseCsp(csp: string): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  for (const part of csp.split('; ')) {
    const [name, ...sources] = part.split(' ');
    result[name] = sources;
  }
  return result;
}

describe('security headers', () => {
  it('emits the base CSP plus only the Cloudflare Web Analytics sources and extension frame-ancestors', () => {
    expect(PAGE_HEADERS['Content-Security-Policy']).toBe(
      BASE_CSP.replace(
        'https://*.podbean.com; style-src',
        'https://*.podbean.com https://static.cloudflareinsights.com; style-src'
      )
        .replace(
          "connect-src 'self' https: wss:",
          "connect-src 'self' https: wss: https://cloudflareinsights.com"
        )
        .replace("frame-ancestors 'none'", 'frame-ancestors chrome-extension: moz-extension:')
    );
  });

  it('has no duplicate directives', () => {
    const names = CSP_DIRECTIVES.map(([name]) => name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('defines exactly the expected directives and sources', () => {
    expect(parseCsp(PAGE_HEADERS['Content-Security-Policy'])).toEqual({
      'default-src': ["'self'"],
      'script-src': [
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
      ],
      'style-src': ["'self'", "'unsafe-inline'", 'https://*.googleapis.com'],
      'font-src': ["'self'", 'https://*.gstatic.com'],
      'img-src': ["'self'", 'https:', 'data:'],
      'media-src': ["'self'", 'https:'],
      'connect-src': ["'self'", 'https:', 'wss:', 'https://cloudflareinsights.com'],
      'frame-src': [
        'https://*.spotify.com',
        'https://*.youtube.com',
        'https://*.vimeo.com',
        'https://*.soundcloud.com',
        'https://*.mixcloud.com',
        'https://*.spreaker.com',
        'https://*.nicovideo.jp',
        'https://*.podbean.com',
        'https://*.apple.com'
      ],
      'frame-ancestors': ['chrome-extension:', 'moz-extension:']
    });
  });

  it('allows framing only by browser extensions', () => {
    const sources = parseCsp(PAGE_HEADERS['Content-Security-Policy'])['frame-ancestors'];
    expect(sources).toEqual(['chrome-extension:', 'moz-extension:']);
    for (const source of sources) {
      expect(source).not.toMatch(/^https?:|^\*$|'self'|'none'/);
    }
  });

  it('keeps X-Frame-Options DENY for legacy user agents', () => {
    expect(PAGE_HEADERS['X-Frame-Options']).toBe('DENY');
  });

  it('sets the other page headers', () => {
    expect(PAGE_HEADERS).toEqual({
      'Content-Security-Policy': PAGE_HEADERS['Content-Security-Policy'],
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()'
    });
  });

  it('sets the common headers', () => {
    expect(COMMON_HEADERS).toEqual({
      'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
      'X-Content-Type-Options': 'nosniff'
    });
  });
});
