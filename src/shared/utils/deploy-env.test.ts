import { describe, expect, it } from 'vitest';

import {
  detectEnvFromHostname,
  getDeployEnv,
  getEnvBannerConfig
} from '$shared/utils/deploy-env.js';

describe('getEnvBannerConfig', () => {
  it('returns green banner for dev', () => {
    const config = getEnvBannerConfig('dev');
    expect(config).toEqual({ label: 'Dev', colorClass: 'bg-green-600' });
  });

  it('returns yellow banner for staging', () => {
    const config = getEnvBannerConfig('staging');
    expect(config).toEqual({ label: 'Staging', colorClass: 'bg-yellow-600' });
  });

  it('returns blue banner with PR number for preview', () => {
    const config = getEnvBannerConfig('preview', '42');
    expect(config).toEqual({ label: 'PR #42', colorClass: 'bg-blue-600' });
  });

  it('returns blue banner without PR number for preview', () => {
    const config = getEnvBannerConfig('preview');
    expect(config).toEqual({ label: 'Preview', colorClass: 'bg-blue-600' });
  });

  it('returns null for production', () => {
    expect(getEnvBannerConfig('production')).toBeNull();
  });
});

describe('getDeployEnv', () => {
  it('returns "dev" when import.meta.env.DEV is true (vitest default)', () => {
    expect(getDeployEnv()).toBe('dev');
  });
});

describe('detectEnvFromHostname', () => {
  it('maps *.resonote-preview.pages.dev to preview', () => {
    expect(detectEnvFromHostname('cedar-tide.resonote-preview.pages.dev')).toBe('preview');
  });

  it('maps staging.resonote.pages.dev to staging', () => {
    expect(detectEnvFromHostname('staging.resonote.pages.dev')).toBe('staging');
  });

  it('maps resonote.pages.dev to staging', () => {
    expect(detectEnvFromHostname('resonote.pages.dev')).toBe('staging');
  });

  it('maps resonote.cc to production', () => {
    expect(detectEnvFromHostname('resonote.cc')).toBe('production');
  });

  it('maps Previews of the resonote-preview Worker to preview', () => {
    expect(detectEnvFromHostname('pr-42-resonote-preview.example.workers.dev')).toBe('preview');
  });

  it('maps the resonote-staging Worker to staging', () => {
    expect(detectEnvFromHostname('resonote-staging.example.workers.dev')).toBe('staging');
  });

  it('maps the production Worker on workers.dev to production', () => {
    expect(detectEnvFromHostname('resonote.example.workers.dev')).toBe('production');
  });

  it('does not treat lookalike workers.dev hosts as preview or staging', () => {
    expect(detectEnvFromHostname('resonote-preview.example.workers.dev')).toBe('production');
    expect(detectEnvFromHostname('pr-1-resonote-preview.workers.dev')).toBe('production');
    expect(detectEnvFromHostname('x.resonote-staging.example.workers.dev')).toBe('production');
  });

  it('maps localhost to production (DEV check is in getDeployEnv)', () => {
    expect(detectEnvFromHostname('localhost')).toBe('production');
  });
});
