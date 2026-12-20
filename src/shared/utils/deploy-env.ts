export type DeployEnv = 'dev' | 'staging' | 'preview' | 'production';

export interface EnvBannerConfig {
  label: string;
  colorClass: string;
}

// Workers: Previews of the `resonote-preview` Worker are served at
// `<preview>-resonote-preview.<subdomain>.workers.dev`.
const WORKERS_PREVIEW_HOST = /^[a-z0-9-]+-resonote-preview\.[a-z0-9-]+\.workers\.dev$/;
// Workers: the `resonote-staging` Worker is served at `resonote-staging.<subdomain>.workers.dev`.
const WORKERS_STAGING_HOST = /^resonote-staging\.[a-z0-9-]+\.workers\.dev$/;

/** Detect deploy environment from hostname. Exported for testing. */
export function detectEnvFromHostname(hostname: string): DeployEnv {
  if (WORKERS_PREVIEW_HOST.test(hostname)) return 'preview';
  if (WORKERS_STAGING_HOST.test(hostname)) return 'staging';
  // Cloudflare Pages (kept until the Workers cutover is complete)
  if (hostname.endsWith('.resonote-preview.pages.dev')) return 'preview';
  if (hostname === 'resonote.pages.dev' || hostname === 'staging.resonote.pages.dev')
    return 'staging';
  return 'production';
}

/** Detect deploy environment from hostname (runtime) + import.meta.env.DEV (build-time). */
export function getDeployEnv(): DeployEnv {
  if (import.meta.env.DEV) return 'dev';
  if (typeof window === 'undefined') return 'production';
  return detectEnvFromHostname(window.location.hostname);
}

/** Get banner config for the given environment. Returns null for production. */
export function getEnvBannerConfig(env: DeployEnv, prNumber?: string): EnvBannerConfig | null {
  switch (env) {
    case 'dev':
      return { label: 'Dev', colorClass: 'bg-green-600' };
    case 'staging':
      return { label: 'Staging', colorClass: 'bg-yellow-600' };
    case 'preview':
      return {
        label: prNumber ? `PR #${prNumber}` : 'Preview',
        colorClass: 'bg-blue-600'
      };
    case 'production':
      return null;
  }
}
