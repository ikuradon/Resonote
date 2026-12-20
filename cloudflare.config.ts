import { bindings, defineConfig } from 'cf/config';

// Worker config read by @sveltejs/adapter-cloudflare (vite build / vite preview) and `cf deploy`.
// Secrets are declared here without values. Values come from:
// - local dev / preview: `.dev.vars` (`.dev.vars.<mode>` first), `.env*` or the process env
// - deployed Workers: `wrangler secret put` / `cf` (never in this file)

// Production-only routing, set by the deploy-production build step (DEPLOY_TARGET=production).
// cf deploys `domains` in CI with override_existing_origin / override_existing_dns_record and
// replaces the Worker's whole custom-domain set, so the list must name every hostname attached
// to Worker `resonote`, and staging / preview builds must never get it.
const productionRouting =
  process.env.DEPLOY_TARGET === 'production'
    ? { workersDev: false, previewUrls: false, domains: ['resonote.cc'] }
    : {};

export default defineConfig(({ mode }) => ({
  worker: {
    name: 'resonote',
    ...productionRouting,
    compatibilityDate: '2026-03-28',
    compatibilityFlags: ['nodejs_compat'],
    assets: {
      // SPA (ssr = false): unmatched paths fall through to the Worker, which renders the
      // shell via hooks.server.ts so CSP and security headers apply on deep links too.
      notFoundHandling: 'none',
      // The Hono API must always be answered by the Worker, even if an asset path matches.
      runWorkerFirst: ['/api/*']
    },
    env: {
      SYSTEM_NOSTR_PRIVKEY: bindings.secret(),
      YOUTUBE_API_KEY: bindings.secret(),
      // E2E only (`vite build --mode e2e`): lets the SSRF guard reach the local mock servers.
      // Never declared for any other mode, so deployable builds cannot carry it.
      ...(mode === 'e2e' ? { UNSAFE_ALLOW_PRIVATE_IPS: bindings.secret() } : {})
    }
  }
}));
