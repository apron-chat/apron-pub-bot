#  Apron Chat Publicist Bot

An [Apron](https://github.com/shazow/apron) bot that runs as a Cloudflare Worker.
It does two jobs:

- **Publish**: react to a message with 📣 (or a custom emoji such as `:publish:`), and the
  bot adds the message to its RSS feed and confirms with ✅. Remove the reaction and the bot
  takes the message down again.
- **Follow**: mention the bot with `feed add <url>`, and it posts the feed's new entries in
  the room.

Together they connect chats: one server's bot publishes picked messages, and another
server's bot follows that feed and reposts them, with their author and room.

## How it works

The bot is a webhook bot, as in Apron's [bot recipe](https://github.com/shazow/apron/blob/main/recipes/bot.md):

- A cron trigger runs every 5 minutes. Each run signs in with the bot's token, sets its name,
  registers the webhook `POST /apron` (registering again keeps the same `endpoint_id`), and
  polls the followed feeds that are due.
- The server calls the webhook for mentions, and, where the server offers the trigger
  `records`, for every record in the bot's rooms, reactions included. The bot checks each
  call's Ed25519 signature, answers the endpoint verification, and answers in the response
  where it can.
- Where the server does not offer `records` to bots, as on
  [apron-server-cloudflare](https://github.com/apron-chat/apron-server-cloudflare) today, each
  cron run reads `history` from where the bot last read. Reactions then take up to 5 minutes
  to publish. [apron-server-go](https://github.com/apron-chat/apron-server-go) offers `records`,
  so publishing there is immediate.
- The bot keeps its state in one Durable Object with SQLite storage: its webhook endpoint,
  where it last read, the published messages, and the followed feeds.

The bot only sees rooms that it has joined. Add it to each room that should be able to publish.

### Publishing

- Anyone in a room may publish by reacting, unless `PUBLISH_ROLES` limits it. The bot ignores the publish reactions of everyone else, and of bots.
- A message stays published while at least one person's reactions hold the publish emoji.
- Edits to a published message update its feed item, and deleting the message removes it.
- Private rooms and their threads never publish unless `PUBLISH_PRIVATE` is on.
- Feed readers keep what they already fetched. Unpublishing removes the item from the feed,
  not from readers that already have it.

### The feed

`GET /feed.xml` serves RSS 2.0 with the newest `FEED_MAX_ITEMS` messages, with `ETag` and
`Last-Modified` for conditional requests. `GET /` is a small page that links to it.

Each item has the message as HTML (Markdown rendered, raw HTML shown as text), and the
original in elements of the namespace `https://apron.chat/ns/rss/1`:

```xml
<apron:message server="wss://chat.example/ws" id="1724803200042"/>
<apron:room id="general">General</apron:room>
<apron:author id="ada">Ada</apron:author>
<apron:text format="markdown">The **original** text</apron:text>
```

Another Publicist Bot that follows the feed reposts such items as a quote with their author
and room. Item links open the message with any Apron client
(`https://link.apron.chat/#server=…&room=…&message=…`). With `ITEM_LINKS` off, the feed leaves
out the links and the server's address.

### Private feeds

With `FEED_ACCESS = "private"`, the feed needs a key from the `FEED_KEYS` secret, a list of
`name=key` pairs, so each reader has a key of their own and loses access alone when it is
removed. Readers send the key either way:

- in the URL: `https://bot.example/feed.xml?key=<key>`, which every feed reader supports;
- as HTTP Basic credentials, with any user name and the key as the password:
  `https://reader:<key>@bot.example/feed.xml`, which most feed readers support and keeps the
  key out of server logs.

A private feed answers with `Cache-Control: private`, `X-Robots-Tag: noindex`, and
`Referrer-Policy: no-referrer`, and the page at `/` does not link to it. The bot never says
a key in chat.

When the bot follows a private feed, give it the credentials in the URL, such as
`feed add https://reader:<key>@other.example/feed.xml`. The bot sends them as a Basic
`Authorization` header, never to another origin, and hides them and query values when it
lists its feeds. The message with the command still shows them to the room, so use a room
that may see them.

### Following feeds

The bot tries to be a feed reader that feed owners are glad to see:

- It sends the stored `ETag` and `Last-Modified` back exactly as received, and replaces them
  after every 200.
- It fetches each feed at most every `POLL_MIN_MINUTES` (an hour by default), or less often
  when the feed asks with `Cache-Control: max-age`, `Expires`, `<ttl>`, or `sy:updatePeriod`,
  with ±10% jitter.
- It waits for `Retry-After` on 429 and 503, and backs off exponentially on other failures,
  up to `POLL_MAX_MINUTES`. After 8 failures in a row it tells the room once.
- It follows permanent redirects (301, 308) by updating the stored URL, and stops following
  a feed that answers 410 Gone.
- It sends a `User-Agent` with a link to this repository, no cookies, and gives up after 15
  seconds or 2 MiB.
- It posts nothing from a feed's first fetch, then posts new entries oldest first, at most
  `FEED_POSTS_PER_POLL` at a time, and says how many it left out.

It reads RSS 2.0, RSS 1.0, Atom, and JSON Feed.

## Commands

Mention the bot:

| Command | What it does |
|---|---|
| `feed add <url> [#room]` | Post the feed's new entries in this room, or in `#room` (for its members) |
| `feed remove <url or number> [#room]` | Stop posting a feed |
| `feed list [#room]` | List the feeds posted in a room |
| `feed url` | Say where the bot's own feed is |
| anything else | Help |

`PUBLISH_ROLES` (or `COMMAND_ROLES`, when set) limits who may add and remove feeds. Anyone may list them.

## Setup

1. On the Apron server, make an account for the bot with the role `bot`, and get its bearer
   token. The server must offer the push kind `webhook`.
2. Add the bot to the rooms that it should publish from.
3. Set `APRON_SERVER`, `PUBLIC_URL`, and the other settings in `wrangler.toml`.
4. Deploy:

   ```sh
   npm install
   npx wrangler secret put BOT_TOKEN
   npx wrangler deploy
   ```

   `wrangler.production.toml` is the official instance (server.apron.chat, served at
   feed.server.apron.chat), deployed with `npm run deploy:production`, or by Cloudflare's Git
   builds with the deploy command `npx wrangler deploy --config wrangler.production.toml`. Your own instance uses
   `wrangler.toml`.

5. Wait for the first cron run (up to 5 minutes), or start one from the Cloudflare dashboard.
   The bot then registers its webhook, and the server verifies it.

For a custom emoji, add it to the server first (with `ext:emoji`, such as
`/emoji add :publish:`), then set `PUBLISH_EMOJI = ":publish:"`.

## Configuration

| Setting | Default | Meaning |
|---|---|---|
| `APRON_SERVER` | (required) | The server's address, such as `wss://chat.example/ws` |
| `BOT_TOKEN` | (required, secret) | The bot account's bearer token |
| `PUBLIC_URL` | (required) | This Worker's origin, such as `https://my-apron-pub-bot.you.workers.dev` |
| `BOT_NAME` | `Publicist Bot` | The display name that the bot sets on each run |
| `PUBLISH_EMOJI` | `📣` | The reaction that publishes; an emoji or a custom emoji key |
| `CONFIRM_EMOJI` | `✅` | The bot's reaction on published messages |
| `PUBLISH_ROOMS` | any | Comma-separated `room_id`s to publish from (threads follow their room) |
| `PUBLISH_PRIVATE` | `false` | Allow publishing from private rooms |
| `PUBLISH_ROLES` | anyone | Comma-separated roles, one of which a person needs to publish, and to add or remove feeds. The bot ignores everyone else's publish reactions |
| `COMMAND_ROLES` | `PUBLISH_ROLES` | Other roles for adding and removing feeds, when they differ |
| `FEED_TITLE` | the server's title | The feed's title; without one from the server either, its host |
| `FEED_DESCRIPTION` | `Messages picked for publishing on <title>` | The feed's description |
| `FEED_MAX_ITEMS` | `50` | Items in the feed |
| `FEED_ACCESS` | `public` | `public`, or `private` with `FEED_KEYS` |
| `FEED_KEYS` | | Secret: `name=key` pairs; keys of at least 16 characters from `A-Za-z0-9_-` |
| `ITEM_LINKS` | `true` | Link items to the message, with the server's address |
| `FEEDS` | | JSON list of feeds from configuration: `[{"url": "…", "room_id": "…"}]` |
| `POLL_MIN_MINUTES` | `60` | Shortest time between fetches of one feed (at least 15) |
| `POLL_MAX_MINUTES` | `1440` | Longest backoff |
| `FEED_POSTS_PER_POLL` | `5` | Entries posted from one fetch at most |
| `USER_AGENT` | `ApronPublicistBot/0.1 (+https://github.com/apron-chat/apron-pub-bot)` | |
| `ALLOW_INSECURE` | `false` | Development only: allow `ws:` and `http:` |

## Development

```sh
npm install
npm test           # vitest, with stand-ins for the server, storage, and feeds
npm run typecheck
```

To run it against a real server on your machine, start
[aprond](https://github.com/apron-chat/apron-server-go) with webhooks to `http` allowed and an
admin token, which signs in as an account with the roles `admin` and `bot`:

```sh
aprond --store memory --push.allow-insecure --admin-token-file admin.token
```

Then put the token in `.dev.vars` (see `.dev.vars.example`) with
`APRON_SERVER = "ws://127.0.0.1:8080/ws"`, `PUBLIC_URL = "http://127.0.0.1:8787"`, and
`ALLOW_INSECURE = "true"`, run `npx wrangler dev --test-scheduled`, and start a run with
`curl "http://127.0.0.1:8787/__scheduled?cron=*/5+*+*+*+*"`.

## Limits

- On servers without the trigger `records` for bots, publishing waits for the next cron run,
  and the bot sees reactions only in rooms that it joined.
- Unpublishing cannot reach feed readers that already fetched the item.
- One Worker serves one Apron server and one feed.
