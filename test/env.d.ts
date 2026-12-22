/** The plugin's own bindings, supplied to tests from vitest.config.mts. */
interface PluginTestEnv {
  PLUGIN_SECRET: string;
  WEBHOOK_URLS: string;
  WEBHOOK_SECRET: string;
}

declare global {
  namespace Cloudflare {
    interface Env extends PluginTestEnv {}
  }
}

declare module 'cloudflare:workers' {
  interface ProvidedEnv extends PluginTestEnv {}
}

export {};
