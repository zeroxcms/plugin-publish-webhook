// ============================================================
// Worker CMS publish-target plugin — "publish-webhook".
//
// Forwards every publish event to one or more external URLs as
// a signed JSON webhook — notify a search indexer, trigger a
// static-site rebuild, post to a deploy hook, etc.
//
// Delivery format (POST, application/json):
//   { "event": "page.published" | "page.removed" | "tags.updated" | "tag.removed",
//     "timestamp": "<ISO-8601>",
//     "data": <snapshot | { uuid } | { tags } | { tagId }> }
//
// When WEBHOOK_SECRET is set, each delivery carries
//   x-cms-signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<body>">
// so receivers can verify origin and freshness (Stripe-style).
//
// The CMS awaits these calls; if any receiver fails, this target
// is reported as failed in the editor.
// ============================================================

import { requirePluginSecret } from '@lionrockjs/worker-cms-plugin';
import { guardPageRevision } from './revisions';

interface PluginEnv {
  /** This plugin's dedicated secret, configured in the CMS plugin record. */
  CMS_REPLAY?: DurableObjectNamespace;
  PUBLISH_REVISIONS?: DurableObjectNamespace;
  PLUGIN_SECRET?: string;
  /** Comma-separated list of receiver URLs (set in wrangler.toml [vars]). */
  WEBHOOK_URLS?: string;
  /** Optional HMAC key for the x-cms-signature header (set via `wrangler secret put`). */
  WEBHOOK_SECRET?: string;
}

const MANIFEST = {
  id: 'publish-webhook',
  name: 'Webhook Publisher',
  version: '1.0.0',
  protocolVersion: 1,
  protocolDraft: 1,
  trustLevel: 'server-only',
  publishTarget: true,
  pageRevisions: true,
  staleRevisionErrors: true,
};

async function sign(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return Array.from(new Uint8Array(mac), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function deliver(env: PluginEnv, event: string, data: unknown): Promise<Response> {
  const urls = (env.WEBHOOK_URLS ?? '')
    .split(',')
    .map((url) => url.trim())
    .filter(Boolean);
  if (!urls.length) {
    return new Response('WEBHOOK_URLS is not configured', { status: 500 });
  }

  const timestamp = new Date().toISOString();
  const body = JSON.stringify({ event, timestamp, data });
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-cms-event': event,
    'x-cms-timestamp': timestamp,
  };
  if (env.WEBHOOK_SECRET) {
    headers['x-cms-signature'] = `sha256=${await sign(env.WEBHOOK_SECRET, `${timestamp}.${body}`)}`;
  }

  const results = await Promise.allSettled(
    urls.map(async (url) => {
      const response = await fetch(url, { method: 'POST', headers, body });
      if (!response.ok) throw new Error(`${url} returned ${response.status}`);
    }),
  );

  const failures = results
    .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    .map((result) => String(result.reason));
  if (failures.length) {
    console.error(`[publish-webhook] ${event} delivery failed:`, failures.join('; '));
    return new Response(failures.join('; '), { status: 502 });
  }

  console.log(`[publish-webhook] ${event} delivered to ${urls.length} receiver(s)`);
  return new Response('ok');
}

export default {
  async fetch(request: Request, env: PluginEnv): Promise<Response> {
    const path = new URL(request.url).pathname;

    if (path === '/__plugin/manifest') {
      return Response.json(MANIFEST);
    }

    if (!path.startsWith('/__plugin/publish/')) {
      return new Response('not found', { status: 404 });
    }

    if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });

    // Publish endpoints are CMS-only: require this plugin's dedicated secret.
    const forbidden = await requirePluginSecret(request, env.PLUGIN_SECRET, env);
    if (forbidden) return forbidden;

    const tenant = (request.headers.get('x-cms-tenant') ?? '').trim();

    if (path === '/__plugin/publish/page') {
      const rawBody = await request.text();
      const snapshot = JSON.parse(rawBody) as { page?: { uuid?: string } };
      const decision = await guardPageRevision({
        request,
        rawBody,
        route: 'page',
        uuid: snapshot.page?.uuid ?? '',
        tenant,
        store: env.PUBLISH_REVISIONS,
      });
      if (decision.kind === 'response') return decision.response;
      const response = await deliver(env, 'page.published', snapshot);
      if (response.ok) await decision.commit();
      return response;
    }
    if (path === '/__plugin/publish/remove') {
      const rawBody = await request.text();
      const payload = JSON.parse(rawBody) as { uuid?: string };
      const decision = await guardPageRevision({
        request,
        rawBody,
        route: 'remove',
        uuid: payload.uuid ?? '',
        tenant,
        store: env.PUBLISH_REVISIONS,
      });
      if (decision.kind === 'response') return decision.response;
      const response = await deliver(env, 'page.removed', payload);
      if (response.ok) await decision.commit();
      return response;
    }
    if (path === '/__plugin/publish/tags') {
      return deliver(env, 'tags.updated', await request.json());
    }
    if (path === '/__plugin/publish/remove-tag') {
      return deliver(env, 'tag.removed', await request.json());
    }

    return new Response('not found', { status: 404 });
  },
};

export { CmsReplay } from '@lionrockjs/worker-cms-plugin';
export { PublishRevisions } from './revisions';
