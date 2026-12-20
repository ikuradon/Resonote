// Minimal typing for the `cloudflare:workers` runtime module used by hooks.server.ts.
// adapter-cloudflare resolves/emulates this module in dev, preview and production.
declare module 'cloudflare:workers' {
  export const env: Record<string, unknown>;
  export function waitUntil(promise: Promise<unknown>): void;
}
