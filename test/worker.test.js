// Tests for the Worker in index.js. Runs offline: the BaT feed, Discord
// webhook and KV namespace are all faked.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../index.js';

const FEED_URL = 'https://bringatrailer.com/feed/';
const WEBHOOK_URL = 'https://discord.test/webhook';

function item(n, { title = `Car ${n}`, description = `This is car ${n}. More text.` } = {}) {
  return `<item>
    <title>${title}</title>
    <link>https://bringatrailer.com/listing/car-${n}/</link>
    <pubDate>Tue, 01 Dec 2026 22:00:${String(n).padStart(2, '0')} +0000</pubDate>
    <description><![CDATA[${description}]]></description>
    <content:encoded><![CDATA[<p><img src="https://bringatrailer.com/img/${n}.jpg?w=620" /></p>]]></content:encoded>
  </item>`;
}

// Feed is newest-first, like the real one: ids [5, 4, 3] -> car-5 is newest
function feed(ids, overrides = {}) {
  return `<rss><channel>${ids.map((n) => item(n, overrides[n])).join('')}</channel></rss>`;
}

let feedXml;
let posts;
let webhookResponses;
let store;
let env;
const realFetch = globalThis.fetch;

beforeEach(() => {
  feedXml = feed([]);
  posts = [];
  webhookResponses = [];
  store = new Map();
  env = {
    DISCORD_WEBHOOK_URL: WEBHOOK_URL,
    BAT_STATE: {
      get: async (k) => store.get(k) ?? null,
      put: async (k, v) => void store.set(k, v),
    },
  };
  globalThis.fetch = async (url, opts) => {
    if (url === FEED_URL) return new Response(feedXml);
    if (url === WEBHOOK_URL) {
      const next = webhookResponses.shift();
      if (next) return next;
      posts.push(JSON.parse(opts.body));
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const check = async () => (await worker.fetch(new Request('https://x/check'), env)).json();
const postedTitles = () => posts.flatMap((p) => p.embeds.map((e) => e.title));

test('first run records the feed without posting', async () => {
  feedXml = feed([3, 2, 1]);
  assert.deepEqual(await check(), { posted: 0, seeded: 3 });
  assert.equal(posts.length, 0);
});

test('posts only new listings, oldest first', async () => {
  feedXml = feed([2, 1]);
  await check();
  feedXml = feed([5, 4, 3, 2, 1]);
  assert.deepEqual(await check(), { posted: 3 });
  assert.deepEqual(postedTitles(), ['Car 3', 'Car 4', 'Car 5']);
});

test('does not repost after a restart when nothing is new', async () => {
  feedXml = feed([1]);
  await check();
  feedXml = feed([2, 1]);
  await check();
  // Re-import is not needed: state lives in KV, not module memory
  assert.deepEqual(await check(), { posted: 0 });
  assert.deepEqual(postedTitles(), ['Car 2']);
});

test('groups up to 10 embeds per message', async () => {
  feedXml = feed([0]);
  await check();
  feedXml = feed([13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0]);
  assert.deepEqual(await check(), { posted: 13 });
  assert.deepEqual(posts.map((p) => p.embeds.length), [10, 3]);
});

test('retries after a Discord rate limit', async () => {
  feedXml = feed([1]);
  await check();
  feedXml = feed([2, 1]);
  webhookResponses.push(Response.json({ retry_after: 0.01 }, { status: 429 }));
  assert.deepEqual(await check(), { posted: 1 });
});

test('a failed post is retried on the next run', async () => {
  feedXml = feed([1]);
  await check();
  feedXml = feed([2, 1]);
  webhookResponses.push(new Response('boom', { status: 500 }));
  assert.deepEqual(await check(), { posted: 0 });
  assert.deepEqual(await check(), { posted: 1 });
  assert.deepEqual(postedTitles(), ['Car 2']);
});

test('embed shape: summary, image, No Reserve styling, decoded entities', async () => {
  feedXml = feed([0]);
  await check();
  feedXml = feed([2, 1, 0], {
    1: { title: '1978 Ford F-250 4&#215;4' },
    2: { title: '2004 Lexus LS430 at No Reserve', description: 'This 4.1-liter Lexus is clean. Second sentence.' },
  });
  await check();
  const [regular, noReserve] = posts[0].embeds;

  assert.equal(regular.title, '1978 Ford F-250 4×4');
  assert.equal(regular.color, 0xff6b35);
  assert.equal(regular.footer.text, 'Bring a Trailer');
  assert.equal(regular.image.url, 'https://bringatrailer.com/img/1.jpg');
  assert.equal(regular.url, 'https://bringatrailer.com/listing/car-1/');

  assert.equal(noReserve.color, 0x3ba55c);
  assert.equal(noReserve.footer.text, 'Bring a Trailer · No Reserve');
  assert.equal(noReserve.description, 'This 4.1-liter Lexus is clean.');
});
