# plugin-publish-webhook

0xCMS plugin for publish to webhook: forwards every Worker CMS publish event to
one or more external URLs as a signed JSON webhook. Use it to notify a search
indexer, trigger a static-site rebuild, hit a deploy hook — anything that wants
to know "this page just went live". Deploys as a standalone Cloudflare Worker
(`cms-plugin-publish-webhook`) that the CMS calls over the authenticated
publish-target URL transport.

## How it works

The plugin declares `trustLevel: "server-only"` and `publishTarget: true` in its manifest, so the CMS sends it
publish traffic:

| Route | Forwarded as |
|-------|--------------|
| `POST /__plugin/publish/page` | `event: "page.published"`, `data` = full `{ page, tags, publishedAt }` snapshot |
| `POST /__plugin/publish/remove` | `event: "page.removed"`, `data` = `{ uuid }` |
| `POST /__plugin/publish/tags` | `event: "tags.updated"`, `data` = `{ tags }` |
| `POST /__plugin/publish/remove-tag` | `event: "tag.removed"`, `data` = `{ tagId }` |

Each receiver in `WEBHOOK_URLS` gets a POST:

```json
{
  "event": "page.published",
  "timestamp": "2026-06-12T09:00:00.000Z",
  "data": { "page": { "uuid": "…", "slug": "hello", "lect": "…" }, "tags": [], "publishedAt": "…" }
}
```

If `WEBHOOK_SECRET` is set, deliveries carry
`x-cms-signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<body>">` so receivers
can verify the payload came from you (verify with the same HMAC over the
`x-cms-timestamp` header value, a dot, and the raw request body — and reject
stale timestamps to prevent replays).

Publish calls are awaited by the CMS: if any receiver responds non-2xx, this
target is reported in the editor as
`Page published, but these targets failed: plugin:publish-webhook` — the other
targets (d1, r2, …) are unaffected.

## Deploy + wire into the CMS

```bash
npm install

# point WEBHOOK_URLS in wrangler.toml at your receiver(s) first
npx wrangler secret put PLUGIN_SECRET    # this plugin's dedicated CMS secret
npx wrangler secret put WEBHOOK_SECRET   # optional but recommended
npx wrangler deploy
```

Then register the deployed HTTPS Worker URL under **Admin → Plugins → Register
plugin**, configure this plugin's dedicated shared secret, and leave the plugin
enabled. No CMS service binding, `PLUGINS` variable, or `PUBLISH_TARGETS` change
is needed — publish targets are discovered from the registered manifest.
Publish a page and watch the
delivery:

```bash
npx wrangler tail cms-plugin-publish-webhook
# [publish-webhook] page.published delivered to 1 receiver(s)
```

## Self-host next to the CMS (workerd)

For a self-hosted CMS, running the plugin on the same server removes the
internet round trip on every `/__cms/*` call. [`scripts/build-workerd.mjs`](scripts/build-workerd.mjs)
bundles the worker and writes a standalone `config.capnp` from
[`wrangler.selfhost.toml`](wrangler.selfhost.toml) (Node and Miniflare run only
while building; add `--no-bundle` to reuse the last bundle), and
[`scripts/workerd.sh`](scripts/workerd.sh) keeps plain workerd running.

```bash
npm ci
npm run selfhost:build   # bundle + write config.capnp (private, gitignored)
npm run selfhost         # serve on 127.0.0.1:8816, cron socket on 127.0.0.1:8817
```

`HOST`, `PORT` and `CRON_PORT` go in `.env`; secrets (`PLUGIN_SECRET` and optional `WEBHOOK_SECRET`) in `.dev.vars`.
Regenerate with `npm run selfhost:build` after any code, config or secret change,
then restart (or `kill -USR2` the script to restart workerd in place). Local
state lives in `.wrangler/state/v3`; back it up.

1. **Reach the plugin from the CMS.** Register it in Admin → Plugins as
   `http://localhost:8816` (and add `localhost:8816=host.docker.internal:8816`
   to the CMS's `LOCAL_PLUGIN_ROUTES`, with `HOST=172.17.0.1` in `.env`), or
   serve it behind HTTPS on a public hostname.
2. **Set secrets.** Put `PLUGIN_SECRET` and optional `WEBHOOK_SECRET` in `.dev.vars` before running `npm run selfhost:build`.
3. **Call the CMS directly.** Put the CMS's public origin and its local
   listening address in `.env`, then regenerate:

   ```bash
   CMS_ORIGIN=https://cms.example.com
   CMS_LOCAL_ADDRESS=127.0.0.1:8787
   ```

   Calls to that origin then go straight to the local port with
   `CF-Connecting-IP: 127.0.0.1`.
4. **Keep it running**, for example with systemd:

   ```ini
   [Service]
   WorkingDirectory=/var/www/worker-cms-plugins/publish-webhook
   EnvironmentFile=/var/www/worker-cms-plugins/publish-webhook/.env
   Environment=CRON_SECONDS=0
   ExecStart=/var/www/worker-cms-plugins/publish-webhook/scripts/workerd.sh
   Restart=always
   ```

Differences from Cloudflare:

- **Outbound fetches reach public addresses only**, apart from the `CMS_LOCAL_ADDRESS` route — webhook receiver URLs must resolve to public IPs.
