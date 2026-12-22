import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    cloudflareTest(() => ({
      wrangler: { configPath: './wrangler.toml' },
      miniflare: {
        // Test values, so the suite does not depend on a developer's .dev.vars
        // (and therefore runs identically in CI). WEBHOOK_URLS overrides the
        // placeholder receiver in wrangler.toml [vars]; the secrets are never
        // in the config file at all.
        bindings: {
          PLUGIN_SECRET: 'test-plugin-secret-0123456789abcdef',
          WEBHOOK_URLS: 'https://receiver.test/hook',
          WEBHOOK_SECRET: 'test-webhook-secret-0123456789abcdef',
        },
      },
    })),
  ],
});
