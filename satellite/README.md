# Satellite Worker

A Cloudflare Worker can only receive Email Routing mail, and only serve a custom domain, for zones in its own Cloudflare account. If some of your sending domains live in a different account from the main app, deploy this small Worker in that account. It relays inbound email to the app (signed) and passes tracking-link requests through.

Your own inbox still gets every email even if the app is down: forwarding happens after the relay attempt, whatever its result.

## Set up (once per extra account)

1. Pick one long random value and set it as `SATELLITE_SECRET` on the main app:
   `pnpm exec wrangler secret put SATELLITE_SECRET` (in the project root).
2. In this folder, edit `wrangler.jsonc`: `APP_ORIGIN`, `FORWARD_TO`, and a `routes` entry for each tracking address.
3. Check which account wrangler is signed in to: `pnpm exec wrangler whoami`. It must be the extra account.
4. Set the same secret here: `pnpm exec wrangler secret put SATELLITE_SECRET --config satellite/wrangler.jsonc`.
5. Deploy: `pnpm exec wrangler deploy --config satellite/wrangler.jsonc`.
6. In that account's dashboard, Email → Email Routing → Routing rules: send each sending address (or the catch-all) to this Worker instead of straight to your inbox.

## Check it works

Send an email to one of the addresses. It should arrive in your inbox as before, and appear in the app under Replies → Other mail within a few seconds.
