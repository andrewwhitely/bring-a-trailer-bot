// Cloudflare Workers Discord Bot for Bring a Trailer RSS
// This runs as a scheduled worker that checks RSS and posts to Discord

// Configuration
const RSS_FEED_URL = 'https://bringatrailer.com/feed/';

// KV key holding the links of listings already posted.
// Kept in KV (not a variable) because Workers restart often and lose memory.
const SEEN_KEY = 'seen_links';
const MAX_SEEN = 300; // the feed only holds ~20 items, so this is plenty
const EMBEDS_PER_MESSAGE = 10; // Discord's limit
const BAT_ORANGE = 0xff6b35;
const NO_RESERVE_GREEN = 0x3ba55c;

// Function to fetch and parse RSS feed
async function fetchRSSFeed() {
  try {
    console.log('📡 Fetching RSS feed...');
    const response = await fetch(RSS_FEED_URL);
    const text = await response.text();

    // Simple RSS parsing (since we can't use rss-parser in Workers)
    const items = parseRSSFeed(text);
    console.log(`✅ Found ${items.length} items in RSS feed`);
    return items;
  } catch (error) {
    console.error('❌ Error fetching RSS feed:', error.message);
    return [];
  }
}

// Simple RSS parser for Cloudflare Workers
function parseRSSFeed(xmlText) {
  const items = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/g;
  let match;

  while ((match = itemRegex.exec(xmlText)) !== null) {
    const itemContent = match[1];

    const title = extractTag(itemContent, 'title');
    const link = extractTag(itemContent, 'link');
    const description = extractTag(itemContent, 'description');
    const pubDate = extractTag(itemContent, 'pubDate');
    const content = extractTag(itemContent, 'content:encoded') || description;

    if (title && link) {
      items.push({
        title: decodeXMLEntities(title),
        link: decodeXMLEntities(link),
        description: decodeXMLEntities(description),
        content: decodeXMLEntitiesForImages(content),
        pubDate: pubDate,
      });
    }
  }

  return items;
}

function extractTag(content, tagName) {
  const regex = new RegExp(`<${tagName}[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const match = content.match(regex);
  return match ? match[1].trim() : null;
}

function decodeXMLEntities(text) {
  if (!text) return '';
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))) // e.g. &#215; -> ×
    .replace(/<!\[CDATA\[/g, '') // Remove CDATA start
    .replace(/\]\]>/g, '') // Remove CDATA end
    .replace(/<[^>]*>/g, '') // Remove HTML tags
    .replace(/\s+/g, ' ') // Normalize whitespace
    .trim(); // Remove leading/trailing whitespace
}

function decodeXMLEntitiesForImages(text) {
  if (!text) return '';
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/<!\[CDATA\[/g, '') // Remove CDATA start
    .replace(/\]\]>/g, ''); // Remove CDATA end but keep HTML tags
}

// First sentence of the description, e.g. "This 1982 Cadillac ... is finished in
// beige over tan leather and is powered by a 4.1-liter V8 ..."
function summarize(description) {
  if (!description) return '';
  const firstSentence = description.match(/^.*?[.!?](?=\s|$)/);
  let text = firstSentence ? firstSentence[0] : description;
  if (text.length > 280) text = text.slice(0, 277).trimEnd() + '…';
  return text;
}

function extractImage(content) {
  if (!content) return null;
  const match = content.match(/<img[^>]+src=["']([^"']+)["']/i);
  if (!match) return null;
  const url = match[1].replace(/&#038;|&amp;/g, '&').split('?')[0];
  try {
    new URL(url);
    return url;
  } catch {
    return null;
  }
}

// Function to create Discord embed for a listing
function createListingEmbed(item) {
  const noReserve = /no reserve/i.test(item.title);
  const embed = {
    color: noReserve ? NO_RESERVE_GREEN : BAT_ORANGE,
    title: item.title.slice(0, 256),
    url: item.link,
    description: summarize(item.description) || undefined,
    footer: { text: noReserve ? 'Bring a Trailer · No Reserve' : 'Bring a Trailer' },
  };

  const date = new Date(item.pubDate);
  if (!isNaN(date)) embed.timestamp = date.toISOString();

  const image = extractImage(item.content);
  if (image) embed.image = { url: image };

  return embed;
}

// Post up to 10 embeds in one webhook message. Retries once if rate limited.
async function postToDiscord(embeds, webhookUrl) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ embeds }),
    });

    if (response.ok) return true;

    if (response.status === 429) {
      const body = await response.json().catch(() => ({}));
      const waitMs = Math.ceil((body.retry_after ?? 2) * 1000);
      console.log(`⏳ Rate limited by Discord, waiting ${waitMs}ms`);
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }

    console.error('❌ Failed to post to Discord:', response.status, await response.text());
    return false;
  }
  return false;
}

async function loadSeen(kv) {
  const raw = await kv.get(SEEN_KEY);
  return raw ? JSON.parse(raw) : null;
}

async function saveSeen(kv, links) {
  await kv.put(SEEN_KEY, JSON.stringify(links.slice(-MAX_SEEN)));
}

// Check the feed and post every listing we haven't posted before
async function checkForNewListings(env) {
  const webhookUrl = env.DISCORD_WEBHOOK_URL;
  const kv = env.BAT_STATE;

  const items = await fetchRSSFeed();
  if (items.length === 0) {
    console.log('⚠️ No items found in RSS feed');
    return { posted: 0 };
  }

  const seen = await loadSeen(kv);

  // First run: remember what's already in the feed without posting it,
  // so the channel doesn't get flooded with 20 old listings.
  if (seen === null) {
    await saveSeen(kv, items.map((i) => i.link).reverse());
    console.log(`🌱 First run: recorded ${items.length} existing listings`);
    return { posted: 0, seeded: items.length };
  }

  const seenSet = new Set(seen);
  // Feed is newest-first; post oldest-first so the channel reads in order
  const fresh = items.filter((i) => !seenSet.has(i.link)).reverse();

  if (fresh.length === 0) {
    console.log('ℹ️ No new listings found');
    return { posted: 0 };
  }

  console.log(`🚗 ${fresh.length} new listing(s)`);
  let posted = 0;

  for (let i = 0; i < fresh.length; i += EMBEDS_PER_MESSAGE) {
    const batch = fresh.slice(i, i + EMBEDS_PER_MESSAGE);
    const ok = await postToDiscord(batch.map(createListingEmbed), webhookUrl);
    if (!ok) break; // leave the rest unmarked so the next run retries them

    seen.push(...batch.map((item) => item.link));
    await saveSeen(kv, seen);
    posted += batch.length;
  }

  return { posted };
}

// Cloudflare Workers event handler
export default {
  // Scheduled event (cron in wrangler.toml)
  async scheduled(event, env, ctx) {
    console.log('⏰ Scheduled RSS feed check triggered');
    await checkForNewListings(env);
  },

  // HTTP request handler (for testing)
  async fetch(request, env, ctx) {
    if (!env.DISCORD_WEBHOOK_URL) {
      return new Response('❌ DISCORD_WEBHOOK_URL not configured', { status: 500 });
    }
    if (!env.BAT_STATE) {
      return new Response('❌ BAT_STATE KV namespace not bound', { status: 500 });
    }

    const url = new URL(request.url);

    if (url.pathname === '/health') {
      return Response.json({
        status: 'OK',
        timestamp: new Date().toISOString(),
        rss_feed: RSS_FEED_URL,
        webhook_configured: true,
      });
    }

    if (url.pathname === '/check') {
      const result = await checkForNewListings(env);
      return Response.json(result);
    }

    return new Response('Discord BAT Bot is running!', { status: 200 });
  },
};
