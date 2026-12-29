// Plugin protocol §12 — per-page monotonic revision guard.
// Keeps the latest (revision, operation_id, route, body_hash) per page UUID
// in a SQLite Durable Object so stale writes and conflicting retries are
// rejected across restarts (Conformance P05).

const REVISION_RE = /^[1-9]\d{0,15}$/;

export interface RevisionCheckInput {
  request: Request;
  rawBody: string;
  route: 'page' | 'remove';
  uuid: string;
  tenant: string;
  store?: DurableObjectNamespace;
}

export type RevisionDecision =
  | { kind: 'apply'; revision: number; op: string; bodyHash: string; commit: () => Promise<void> }
  | { kind: 'response'; response: Response };

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function guardPageRevision(input: RevisionCheckInput): Promise<RevisionDecision> {
  const rawRev = (input.request.headers.get('x-cms-page-revision') ?? '').trim();
  const op = (input.request.headers.get('x-cms-operation-id') ?? '').trim();
  const revision = Number(rawRev);
  if (!REVISION_RE.test(rawRev) || !Number.isSafeInteger(revision) || revision < 1 || !op || !input.uuid) {
    return { kind: 'response', response: Response.json({ error: 'invalid_operation' }, { status: 400 }) };
  }
  if (!input.store) {
    return { kind: 'response', response: Response.json({ error: 'revision_store_unavailable' }, { status: 503 }) };
  }

  const bodyHash = await sha256Hex(input.rawBody);
  const stub = input.store.get(input.store.idFromName(`${input.tenant || 'default'}:${input.uuid}`));
  const payload = JSON.stringify({ uuid: input.uuid, revision, op, route: input.route, bodyHash });
  const check = await stub.fetch('https://revisions/check', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: payload,
  });

  if (check.status === 204) {
    return { kind: 'response', response: new Response(null, { status: 204 }) };
  }
  if (!check.ok) {
    return { kind: 'response', response: check };
  }

  return {
    kind: 'apply',
    revision,
    op,
    bodyHash,
    async commit() {
      const committed = await stub.fetch('https://revisions/commit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: payload,
      });
      if (!committed.ok) throw new Error(`revision commit failed: ${committed.status}`);
    },
  };
}

interface StoredRevision {
  latest: number;
  op: string;
  route: string;
  body_hash: string;
}

export class PublishRevisions {
  constructor(private readonly state: DurableObjectState) {
    state.storage.sql.exec(`CREATE TABLE IF NOT EXISTS page_revisions (
      uuid TEXT PRIMARY KEY,
      latest INTEGER NOT NULL,
      op TEXT NOT NULL,
      route TEXT NOT NULL,
      body_hash TEXT NOT NULL
    )`);
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    const pathname = new URL(request.url).pathname;
    const body = await request.json() as { uuid: string; revision: number; op: string; route: string; bodyHash: string };
    const { sql } = this.state.storage;
    const existing = sql.exec(
      'SELECT latest, op, route, body_hash FROM page_revisions WHERE uuid = ?',
      body.uuid,
    ).toArray()[0] as unknown as StoredRevision | undefined;

    if (pathname === '/check') {
      if (!existing) return new Response(null, { status: 200 });
      if (body.revision < existing.latest) {
        return Response.json({ error: 'stale_revision', latest: existing.latest }, { status: 409 });
      }
      if (body.revision === existing.latest) {
        if (body.op === existing.op && body.route === existing.route && body.bodyHash === existing.body_hash) {
          return new Response(null, { status: 204 });
        }
        return Response.json({ error: 'revision_conflict', latest: existing.latest }, { status: 409 });
      }
      if (body.op === existing.op) {
        return Response.json({ error: 'invalid_operation' }, { status: 400 });
      }
      return new Response(null, { status: 200 });
    }

    if (pathname === '/commit') {
      if (existing && body.revision < existing.latest) {
        return Response.json({ error: 'stale_revision', latest: existing.latest }, { status: 409 });
      }
      if (existing && body.revision === existing.latest) {
        if (body.op === existing.op && body.route === existing.route && body.bodyHash === existing.body_hash) {
          return new Response(null, { status: 204 });
        }
        return Response.json({ error: 'revision_conflict', latest: existing.latest }, { status: 409 });
      }
      sql.exec(
        `INSERT INTO page_revisions (uuid, latest, op, route, body_hash) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(uuid) DO UPDATE SET latest = excluded.latest, op = excluded.op, route = excluded.route, body_hash = excluded.body_hash`,
        body.uuid,
        body.revision,
        body.op,
        body.route,
        body.bodyHash,
      );
      return new Response(null, { status: 200 });
    }

    return new Response(null, { status: 404 });
  }
}
