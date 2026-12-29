// These three behaviours used to be covered from the CMS repo's
// test/publish.test.ts, which reached across into this repo's source. They
// live here now, driving src/index.ts's fetch handler directly: the only
// thing stubbed is the receiver on the far side of the webhook.
import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import plugin from './signed-worker';

interface Delivery {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

/** Stubs the receiver(s) and records every delivery the plugin makes. */
function captureDeliveries(respond: (url: string) => Response = () => new Response('ok')): Delivery[] {
  const deliveries: Delivery[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input.toString();
    deliveries.push({
      url,
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: String(init?.body),
    });
    return respond(url);
  }));
  return deliveries;
}

let nextRev = 0;

function publishRequest(
  route: string,
  payload: unknown,
  secret: string | null = env.PLUGIN_SECRET,
  opts: { revision?: string; op?: string } = {},
): Request {
  const rev = opts.revision ?? String(++nextRev);
  const op = opts.op ?? `op-${rev}-${crypto.randomUUID()}`;
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-cms-page-revision': rev,
    'x-cms-operation-id': op,
  };
  if (secret !== null) headers['x-plugin-secret'] = secret;
  return new Request(`https://plugin.test/__plugin/publish/${route}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
}

/** The receiver's side of the x-cms-signature contract. */
async function expectedSignature(secret: string, timestamp: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify', 'sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${timestamp}.${body}`));
  const hex = Array.from(new Uint8Array(mac), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `sha256=${hex}`;
}

const SNAPSHOT = {
  page: { uuid: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', slug: 'hello', name: 'Hello' },
  tags: [{ id: 42, slug: 'news' }],
};

describe('publish-webhook delivery', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('POSTs a signed page.published event to every configured receiver', async () => {
    // Two receivers, sloppily separated, to pin the WEBHOOK_URLS parsing too.
    const twoReceivers = { ...env, WEBHOOK_URLS: 'https://receiver.test/hook , https://backup.test/hook' };
    const deliveries = captureDeliveries();

    const response = await plugin.fetch(publishRequest('page', SNAPSHOT), twoReceivers);

    expect(response.status).toBe(200);
    expect(deliveries.map((delivery) => delivery.url)).toEqual([
      'https://receiver.test/hook',
      'https://backup.test/hook',
    ]);

    const [delivered] = deliveries;
    expect(delivered.method).toBe('POST');
    expect(delivered.headers.get('content-type')).toBe('application/json');

    // Body shape the receiver sees: event name, ISO timestamp, payload verbatim.
    const body = JSON.parse(delivered.body) as { event: string; timestamp: string; data: unknown };
    expect(body.event).toBe('page.published');
    expect(body.data).toEqual(SNAPSHOT);
    expect(new Date(body.timestamp).toISOString()).toBe(body.timestamp);

    // Headers echo the event and the signed timestamp.
    expect(delivered.headers.get('x-cms-event')).toBe('page.published');
    expect(delivered.headers.get('x-cms-timestamp')).toBe(body.timestamp);

    // Signature is HMAC-SHA256 of "<timestamp>.<raw body>" under WEBHOOK_SECRET.
    expect(delivered.headers.get('x-cms-signature')).toBe(
      await expectedSignature(env.WEBHOOK_SECRET, body.timestamp, delivered.body),
    );
    // Both receivers get the identical signed payload.
    expect(deliveries[1].body).toBe(delivered.body);
    expect(deliveries[1].headers.get('x-cms-signature')).toBe(delivered.headers.get('x-cms-signature'));
  });

  it('leaves out x-cms-signature when no WEBHOOK_SECRET is configured', async () => {
    const deliveries = captureDeliveries();

    const response = await plugin.fetch(publishRequest('page', SNAPSHOT), { ...env, WEBHOOK_SECRET: undefined });

    expect(response.status).toBe(200);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0].headers.get('x-cms-signature')).toBeNull();
    expect(deliveries[0].headers.get('x-cms-event')).toBe('page.published');
  });

  it('maps each publish route to its event name and forwards the payload', async () => {
    const deliveries = captureDeliveries();

    await plugin.fetch(publishRequest('page', SNAPSHOT), env);
    await plugin.fetch(publishRequest('remove', { uuid: SNAPSHOT.page.uuid }), env);
    await plugin.fetch(publishRequest('tags', { tags: SNAPSHOT.tags }), env);
    await plugin.fetch(publishRequest('remove-tag', { tagId: 42 }), env);

    const bodies = deliveries.map((delivery) => JSON.parse(delivery.body) as { event: string; data: unknown });
    expect(bodies.map((body) => body.event)).toEqual([
      'page.published',
      'page.removed',
      'tags.updated',
      'tag.removed',
    ]);
    expect(bodies[1].data).toEqual({ uuid: SNAPSHOT.page.uuid });
    expect(bodies[3].data).toEqual({ tagId: 42 });
  });
});

describe('publish-webhook failure reporting', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reports a non-2xx receiver back to the CMS as a failure', async () => {
    captureDeliveries(() => new Response('down', { status: 503 }));

    const response = await plugin.fetch(publishRequest('page', SNAPSHOT), env);

    // 502 is what the CMS registry records as a failed publish target; a 200
    // here would make the editor believe the receiver got the event.
    expect(response.status).toBe(502);
    expect(await response.text()).toContain('https://receiver.test/hook returned 503');
  });

  it('fails the whole delivery when only one of several receivers is down', async () => {
    const twoReceivers = { ...env, WEBHOOK_URLS: 'https://receiver.test/hook,https://backup.test/hook' };
    const deliveries = captureDeliveries((url) =>
      url.startsWith('https://backup.test') ? new Response('down', { status: 500 }) : new Response('ok'),
    );

    const response = await plugin.fetch(publishRequest('page', SNAPSHOT), twoReceivers);

    expect(deliveries).toHaveLength(2);
    expect(response.status).toBe(502);
    const reported = await response.text();
    expect(reported).toContain('https://backup.test/hook returned 500');
    expect(reported).not.toContain('https://receiver.test/hook returned');
  });
});

describe('publish-webhook authentication', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rejects a publish call without the shared secret', async () => {
    const deliveries = captureDeliveries();

    const response = await plugin.fetch(publishRequest('page', SNAPSHOT, null), env);

    expect(response.status).toBe(403);
    expect(deliveries).toEqual([]);
  });

  it('rejects a publish call carrying the wrong shared secret', async () => {
    const deliveries = captureDeliveries();

    const response = await plugin.fetch(publishRequest('page', SNAPSHOT, 'not-the-secret'), env);

    expect(response.status).toBe(403);
    expect(deliveries).toEqual([]);
  });

  it('enforces the Conformance P05 page revision sequence', async () => {
    const deliveries = captureDeliveries();
    const uuid = crypto.randomUUID();
    const snap = { ...SNAPSHOT, page: { ...SNAPSHOT.page, uuid } };

    const r1 = await plugin.fetch(publishRequest('page', snap, env.PLUGIN_SECRET, { revision: '7', op: 'p7' }), env);
    expect(r1.status).toBe(200);
    expect(deliveries).toHaveLength(1);

    const r2 = await plugin.fetch(publishRequest('remove', { uuid }, env.PLUGIN_SECRET, { revision: '8', op: 'r8' }), env);
    expect(r2.status).toBe(200);
    expect(deliveries).toHaveLength(2);

    const r3 = await plugin.fetch(publishRequest('page', snap, env.PLUGIN_SECRET, { revision: '7', op: 'p7' }), env);
    expect(r3.status).toBe(409);
    await expect(r3.json()).resolves.toEqual({ error: 'stale_revision', latest: 8 });

    const r4 = await plugin.fetch(publishRequest('remove', { uuid }, env.PLUGIN_SECRET, { revision: '8', op: 'r8' }), env);
    expect(r4.status).toBe(204);
    expect(deliveries).toHaveLength(2);

    const r5 = await plugin.fetch(publishRequest('page', snap, env.PLUGIN_SECRET, { revision: '8', op: 'p8' }), env);
    expect(r5.status).toBe(409);
    await expect(r5.json()).resolves.toEqual({ error: 'revision_conflict', latest: 8 });

    const r6 = await plugin.fetch(publishRequest('page', snap, env.PLUGIN_SECRET, { revision: '9', op: 'p9' }), env);
    expect(r6.status).toBe(200);
    expect(deliveries).toHaveLength(3);
  });
});
