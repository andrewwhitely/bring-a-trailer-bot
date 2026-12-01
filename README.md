# Bring a Trailer → Discord

A Cloudflare Worker that checks [Bring a Trailer's RSS feed](https://bringatrailer.com/feed/) every 5 minutes and posts new listings to a Discord channel through a webhook.

- Each listing is a card with the car photo, a one-line summary and a link. No Reserve listings get a green accent.
- BaT publishes in batches, so new listings are grouped up to 10 cards per message.
- Posted listings are remembered in Cloudflare KV, so a Worker restart never reposts anything.

## Setup

1. **Webhook:** in Discord, Edit Channel → Integrations → Webhooks → New Webhook, and copy its URL.
2. **Install and log in:**
   ```bash
   npm install
   npx wrangler login
   ```
3. **KV namespace** (already created for the deployed bot; only needed on a new account):
   ```bash
   npx wrangler kv namespace create BAT_STATE
   ```
   Put the returned `id` in `wrangler.toml`.
4. **Secret:**
   ```bash
   npx wrangler secret put DISCORD_WEBHOOK_URL
   ```
5. **Deploy:**
   ```bash
   npm run deploy
   ```

The 5-minute schedule is defined in `wrangler.toml` and deployed with the Worker. To change it, edit `crons` there (e.g. `*/10 * * * *`) and redeploy.

On its first run the bot records the listings already in the feed without posting them; it only posts what appears after that.

## Endpoints

- `GET /health`: status check.
- `GET /check`: runs a check now and returns `{"posted": n}`. Safe to call repeatedly; it never reposts.

## Development

```bash
npm test        # offline tests (fake feed, webhook and KV)
npm run tail    # stream live logs from the deployed Worker
npm run dev     # run locally; reads secrets from .dev.vars, not .env
```

## Troubleshooting

- **Nothing posts:** run `npm run tail` and hit `/check`. A `Failed to post to Discord` line means the webhook URL is wrong or was deleted.
- **Repost everything from scratch:** delete the `seen_links` key in the `BAT_STATE` namespace. The next run re-records the feed without posting.
