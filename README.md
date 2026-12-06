# FreeSender

A free cold email sender you host yourself on Cloudflare. It works like Smartlead or lemlist, but there is no monthly fee and no per-inbox price. You run it in your own Cloudflare account, and your leads and emails stay there.

**Website:** [freesender.site](https://freesender.site)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/rhfardin2/freesender)

## What it does

- **Many inboxes, one campaign.** Sends rotate across your inboxes, and each inbox has its own daily cap, gaps between emails and ramp-up.
- **Threaded follow-ups.** Follow-ups go out as replies in the same thread, after the number of days you choose.
- **Approval before every wave.** Nothing is sent until you approve it. Or switch a campaign to "approve once" and let it run.
- **Spreadsheet upload.** CSV or XLSX. Every column becomes a merge tag (`{{company}}`, `{{site_link}}`, anything). Spintax `{hi|hey}` and fallbacks `{{first_name|there}}` work.
- **Replies handled for you.** A reply stops that lead (and their colleagues in the same campaign). "Stop" and bounces add the address to the do-not-contact list. Out-of-office replies pause the lead instead of stopping them.
- **A replies inbox.** One conversation per person, with saved replies, snooze, stars and notes. You answer from the same inbox the email came from.
- **Bounce protection.** Addresses are checked before sending: syntax, typo domains, throwaway domains, MX records, parked or expired domains, and the business's own website. An optional "hello" email from a spare inbox catches dead addresses before the real email goes out.
- **Deliverability tools.** SPF, DKIM and DMARC checks, and an inbox only switches on when its DNS passes. Campaigns and inboxes pause themselves if bounces or complaints climb. Also warm-up between your own inboxes, placement tests and blocklist lookups.
- **Tracking.** Click tracking, an optional open pixel, a one-click unsubscribe header and reports by day, inbox and campaign.
- **Works on a phone.** The dashboard has a real phone layout.
- **Extras.** A/B tests that pick a winner automatically, follow-up paths between campaigns, API keys, signed webhooks, Telegram alerts, nightly backups and optional AI reply sorting.

### Inbox types

| Inbox | Status |
|---|---|
| Google Workspace or Gmail, with an app password (SMTP + IMAP) | Used every day |
| Any other SMTP + IMAP mailbox | Built and tested |
| SMTP2GO (API key) | Built and tested |
| Gmail or Microsoft 365 sign-in (OAuth; needs your own client id) | Built and tested, less used |

## What you need

- A Cloudflare account. The free plan is enough to try it. FreeSender runs a small job every minute, so for daily sending across several inboxes, Workers Paid ($5 a month) gives you plenty of headroom.
- One or more inboxes to send from, on domains whose SPF, DKIM and DMARC you can set.

## Install: the easy way (no terminal)

1. **Make three secret values.** Open [freesender.site/#keys](https://freesender.site/#keys) and press "Make keys". The keys are made in your browser and sent nowhere. Save them somewhere safe.
2. **Press the button** at the top of this page. Cloudflare copies this project into your GitHub account, creates the database, storage and inbox timers, and asks for the three values from step 1.
3. **Set your app's address.** When the deploy finishes, copy your Worker's address (it looks like `https://freesender.yourname.workers.dev`). In your new GitHub copy, open `wrangler.jsonc`, change `APP_URL` to that address and commit. Cloudflare redeploys by itself in about a minute. Sign-in only works from the address in `APP_URL`.
4. **Create your account.** Open your app's address, enter the `SETUP_CODE` and pick your email and password. This works once; after that, sign-up is closed for good.

## Install: with a terminal

You need Node 20+ and pnpm.

```bash
git clone https://github.com/rhfardin2/freesender.git
cd freesender
pnpm install
pnpm exec wrangler login
pnpm exec wrangler d1 create freesender          # paste the database_id it prints into wrangler.jsonc
pnpm exec wrangler r2 bucket create freesender-raw
```

Set `APP_URL` in `wrangler.jsonc` to the address the app will live at, then set the three secrets (each command asks for the value):

```bash
pnpm exec wrangler secret put BETTER_AUTH_SECRET
pnpm exec wrangler secret put CREDENTIALS_KEY
pnpm exec wrangler secret put SETUP_CODE
```

Build and deploy (this also creates the database tables):

```bash
pnpm build && pnpm run deploy
```

Then open the address and create your account with the setup code.

**Your own domain:** add `"routes": [{ "pattern": "app.yourdomain.com", "custom_domain": true }]` to `wrangler.jsonc` (the domain must be on Cloudflare), set `APP_URL` to `https://app.yourdomain.com` and deploy again.

## First campaign

1. **Inboxes → Add inbox.** For Google Workspace or Gmail, turn on 2-Step Verification and make an app password in your Google account, then pick "Google Workspace or Gmail (app password)". Got many inboxes? "Upload Google inboxes" reads a sheet of addresses and app passwords.
2. **Check DNS.** Press "Check DNS" on the inbox. It switches on only when SPF, DKIM and DMARC pass.
3. **Leads → Upload leads.** Drop a CSV or XLSX and match the columns. Addresses are checked in the background.
4. **Campaigns → New campaign.** Write Email 1 and the follow-ups, pick inboxes, days and hours, and add the leads.
5. **Review and approve.** Read the emails waiting for you and approve them. They go out inside each lead's own time zone window.

Replies from SMTP + IMAP, Gmail and Microsoft inboxes are fetched about every two minutes and can be forwarded to your own address. For domains on Cloudflare, you can also route mail straight to the Worker with Email Routing.

## Optional settings

Put these in `.dev.vars` locally, or set them with `pnpm exec wrangler secret put NAME`:

| Secret | What it turns on |
|---|---|
| `SMTP2GO_WEBHOOK_SECRET` | Bounce and complaint handling for SMTP2GO inboxes |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | "Sign in with Google" inboxes |
| `MS_CLIENT_ID`, `MS_CLIENT_SECRET` | "Sign in with Microsoft" inboxes |
| `ANTHROPIC_API_KEY` | AI reply sorting and reply drafts |
| `TELEGRAM_BOT_TOKEN` | Telegram alerts (put your chat id in Settings) |
| `SATELLITE_SECRET` | Domains in another Cloudflare account (see `satellite/README.md`) |

## Safety rules built in

- Nothing is sent without your approval of that wave (or your "approve once" choice for that campaign).
- An email whose result is unknown is never re-sent automatically, so nobody gets it twice.
- An address on the do-not-contact list is never emailed.
- Inbox passwords and API keys are stored encrypted and are never sent back to the browser.

## Use it responsibly

Only email people you have a real reason to contact, say who you are, and honour every opt-out. FreeSender adds an opt-out line and a one-click unsubscribe header, but following the law where you and your recipients live (CAN-SPAM, GDPR, CASL and others) is your job.

## Develop

```bash
cp .dev.vars.example .dev.vars   # fill in the three required values
pnpm install
pnpm db:migrate                   # local database
pnpm dev                          # http://localhost:8795
pnpm typecheck && pnpm test && pnpm build
```

The stack:

- TypeScript in one Cloudflare Worker: a Hono API, D1 with Drizzle, R2, a Durable Object per inbox for send timing, and a cron trigger.
- The dashboard is React, Vite, Tailwind and TanStack Router and Query.
- Tests run inside workerd with `@cloudflare/vitest-pool-workers`.

Folders:

- `src/core` is platform-free logic.
- `src/worker` is the Worker.
- `src/web` is the dashboard.
- `migrations` is append-only.

## License

MIT. See [LICENSE](LICENSE).
