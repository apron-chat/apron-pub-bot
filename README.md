#  Apron Chat Publicist Bot

An [Apron](https://github.com/shazow/apron) bot that runs as a Cloudflare Worker.
It does two jobs:

- **Publish**: react to a message with 📣 (or a custom emoji such as `:publish:`), and the
  bot adds the message to its RSS feed and confirms with ✅. React with 🔗 instead to share
  only the message's first link, with its preview. Remove the reaction and the bot takes the
  message down again.
- **Follow**: mention the bot with `feed add <url>`, and it posts the feed's new entries in
  the room.

Together they connect chats: one server's bot publishes picked messages, and another
server's bot follows that feed and reposts them, with their author and room.

## How it works

The bot is a webhook bot, as in Apron's [bot recipe](https://github.com/shazow/apron/blob/main/recipes/bot.md):

- A cron trigger runs every 5 minutes and polls the followed feeds that are due. It connects to
  the chat server only when something is due there: registering the webhook `POST /apron` (every
  6 hours, or when the configuration changes; registering again keeps the same `endpoint_id`),
  setting its name, a ✅ to fix, a consent question to send or to end, or a feed entry to post.
- The server calls the webhook for mentions, and for reactions with the trigger `reactions`.
  Where the server offers [`ext:push_filters`](https://github.com/shazow/apron/blob/main/extensions/ext_push_filters.md),
  as apron-server-cloudflare and apron-server-go do, the bot asks only for changes to the
  publish emoji, 🥷 and 🚫, in every public room too (`all_public_rooms`), so publishing is immediate
  without joining rooms, and for the consent answers on its own messages only
  (`emojis_on_mine`). A server without `emojis_on_mine` gets the publish emoji alone, and the
  answers come with the next run's history. A server that refuses `all_public_rooms` gets the
  emoji filters alone, for the bot's rooms. On a server without `reactions`, the bot asks for `records`, every
  record of its rooms. The bot checks each call's Ed25519 signature, answers the endpoint
  verification, and answers in the response where it can.
- While the webhook brings reactions from every public room (the trigger `reactions` with
  `all_public_rooms`, and `emojis_on_mine` with consent on), that is all: the bot does not read
  history, so a quiet bot holds no connection at all. Otherwise each cron run also lists the
  rooms, and reads `history` only where a room's log moved past
  where the bot last read it: its joined rooms together (up to 10 pages), then each public room
  that it has not joined, by its `room_id` (up to 6 pages). A server lists unjoined threads only
  by their parent, so each run also lists the threads of one public room, in turn, and reads
  those that changed. A quiet run reads no history, which matters on servers with a daily
  history allowance (apron-server-cloudflare's free plan: 1000 requests a day). This brings
  edits and deletes of published messages, and catches reactions that no call brought, within
  5 minutes. When the webhook covers again, history reading stops, and should it stop covering,
  reading starts over from the newest records. The bot applies each person's reactions on a message once and in order, whichever
  way they came first. A run that hits a read limit stops there, and the next goes on.
- The bot keeps its state in one Durable Object with SQLite storage: its webhook endpoint,
  where it last read in each room, the published messages, and the followed feeds.

The bot needs no invitation to public rooms. To publish from a private room, add the bot to it
and set `PUBLISH_PRIVATE`. Without `all_public_rooms`, the bot sees reactions in a thread
that it has not joined when it reads the thread, on its parent's turn: with 10 public rooms,
within 50 minutes.

The feed's title (`<server title> - Published Feed`), description, and image come from the
server (its `title`, `description`, and `avatar`), unless `FEED_TITLE` or `FEED_DESCRIPTION` is set.

### Publishing

- Anyone in a room may publish by reacting, unless `PUBLISH_ROLES` limits it. The bot ignores the publish reactions of everyone else, and of bots.
- A role list (`PUBLISH_ROLES`, `COMMAND_ROLES`) lets in the holders of any one of its roles, or
  anyone when it lists none, and keeps out the holders of each `!role`. `guest` also matches a
  guest's `user_id` (`guest_<n>`), since servers give guests no role, so `!guest,!bot` is anyone
  but guests and bots. A bot whose roles the bot knows is kept out whatever the list says;
  `!bot` makes sure, by reading the roles of each person who reacts. The bot reads roles only
  where the list needs them: `!guest` alone doesn't.
- `PUBLISH_EMOJI` (📣) publishes the full post. `LINK_EMOJI` (🔗) publishes only the first link
  in the message, with the preview that the server fetched for it. A message without a link is
  not published that way. While anyone's reactions hold 📣, the item is the full post; once
  only 🔗 remains, it is the link again.
- Someone else's message is published only with its author's consent (`CONSENT`, on by
  default). The bot replies to the message, mentioning its author:

  > @foo Your post was proposed for publishing via #news by @bar. React with 👍 to accept, 👎
  > to decline, 🥷 to post the content anonymously.

  Where the server keeps `ext`, the reply also suggests the three answers as reactions
  ([`ext:suggest_reactions`](https://github.com/shazow/apron/blob/main/extensions/ext_suggest_reactions.md)),
  so the author's client can offer them as faded reaction buttons to tap. Only the author is
  offered them, with labels ("Publish", "Don't publish", "Publish without my name").

  Only the author's reactions to that reply count. 👍 publishes it, 🥷 publishes it anonymously,
  and 👎 or no answer
  keeps it out. The author can change their answer at any time, and the feed follows. With
  several, 👎 wins over 🥷, and 🥷 over 👍. The author's reactions on the post itself answer
  too, kept apart from those on the question: their own 📣/🔗 is yes, 🚫 is no, and 🥷 hides
  their name. A no on either wins; else a yes on either publishes, without their name where
  either holds 🥷.
  The reply names `ANNOUNCE_ROOM` where it is set, else the feed's title. A message of a bot,
  which cannot answer, and a message that its author reacted to themselves are published at
  once. When nobody wants the message published any more, or it is deleted, the bot deletes
  its question, but it keeps a no: asking again doesn't ask the author again. A question left
  unanswered for 7 days ends, and goes. A question someone deletes (seen where the bot reads
  history) ends a proposal still waiting, and a new publish reaction asks again; an answer already given stays.
- Reacting 🥷 and then 📣 or 🔗 to your own message publishes it without your name. React 🥷
  first: feed readers may fetch the named version in between, and keep it. Adding or removing
  🥷 on your published post later hides or shows your name again; the announcement is posted
  anew rather than edited.
- Your own post is yours to take back, whoever else reacted: taking your 📣/🔗 off, or reacting
  🚫 to it, unpublishes it. A 🚫 holds until your own 📣 or 🔗 (without 🚫) asks for it again.
  With `ext:push_filters`, the bot asks for 🚫 in every public room for this.
- A message stays published while at least one person's reactions hold either emoji.
- Edits to a published message update its feed item, and deleting the message removes it. The
  bot sees an edit or a delete when someone next changes a 📣 or 🔗 reaction on the message (the
  call carries the message as it is now), so taking a reaction off and putting it back refreshes
  the item. A deleted message takes no more reactions, so while the webhook covers reactions,
  deleting a published message leaves it in the feed: take the reactions off first. Where the bot
  reads history (no webhook for reactions), it sees edits and deletes within 5 minutes.
- Private rooms and their threads never publish unless `PUBLISH_PRIVATE` is on.
- Feed readers keep what they already fetched. Unpublishing removes the item from the feed,
  not from readers that already have it.
- With `ANNOUNCE_ROOM`, the bot also posts each message that it publishes in that room, as a
  followed feed's entry looks, with the author, the room, and a link. It edits the post when the
  message is edited, and deletes it when the message is unpublished. A message published from
  that room itself is not posted again. The bot does not follow its own feed: `ANNOUNCE_ROOM`
  does that at once.

### The feed

`GET /feed.xml` serves RSS 2.0 with the newest `FEED_MAX_ITEMS` messages, with `ETag` and
`Last-Modified` for conditional requests. `GET /` is a page that says what the feed is, links
to the chat server (its `APRON_SERVER` address, with https), and shows the feed's items as feed
readers do, as cards like the Apron client's messages (avatar or initials, name, @handle, room, time), with `?before=` for older pages. The bot keeps each author's avatar (https only) from their current user object, which webhook calls and `room_list` members carry, and updates it when a later call shows a new one. The bot
keeps every published message, however many the feed shows; only unpublishing, or deleting the
message, removes one. The feed links to older pages
([RFC 5005](https://www.rfc-editor.org/rfc/rfc5005#section-3) paged feed, `<atom:link rel="next">`),
`GET /archive.xml?before=…`, each of `FEED_MAX_ITEMS` items, back to the first. A private feed's
key in the query carries on to the next page. With `FEED_ARCHIVE_MAX_ITEMS`, the bot keeps only
that many items, and deletes the oldest past it; their messages keep the bot's reaction and
announcement.

The page carries what a blog's does: the server's avatar (from its `server` frame) as its icon,
also at `GET /favicon.ico` for readers that ask there, a canonical URL, and Open Graph and
Twitter card tags, so a link to it previews with the feed's title, description and icon.

A full post's item has the message as HTML (Markdown rendered, raw HTML shown as text), with a
title from its first line, and links to the message. Its embeds follow the text: an uploaded
image itself (an `upload` embed whose file name is an image's), and for other embeds their
preview image, title and description. A shared link's item has the link's
preview (title, description) and links to it, and not the message's text. Both end with a line
such as "Posted by Ada in General, Dec 11, 2026, 21:45 UTC · Original post", where "Original post"
links to the message on link.apron.chat, and carry the preview image as Media RSS
(`media:content`, `media:thumbnail`), which feed readers show as a thumbnail: for a full post, its first picture, an uploaded image itself. Each item carries elements of the namespace `https://apron.chat/ns/rss/1`,
and `apron:text` only for a full post:

```xml
<apron:message server="wss://chat.example/ws" id="1724803200042"/>
<apron:room id="general">General</apron:room>
<apron:author id="ada">Ada</apron:author>
<apron:text format="markdown">The **original** text</apron:text>
```

Another Publicist Bot that follows the feed reposts such items with their author, room and
link: a full post as a quote, a shared link as its title and description. `ANNOUNCE_ROOM` posts
the same.

Item links open the message with any Apron client
(`https://link.apron.chat/#server=…&room=…&message=…`). With `ITEM_LINKS` off, the feed leaves
out the links to messages and the server's address. With `ROOM_IDS` off, the feed and page show
rooms by their titles only, and leave out a room that has none; a link to a message needs its
room, so item links then open only the server (`https://link.apron.chat/#server=…`).

An anonymous item says only which server it is from: no author (name, avatar or handle), no room,
no link to the post (item links open only the server), and no message_id. Its guid and the archive's paging use a random id in
place of the message_id, which is when the message was posted, to the millisecond, and its time is
when it was published, not posted. The announcement in `ANNOUNCE_ROOM` leaves out the same.

### Private feeds

With `FEED_ACCESS = "private"`, the feed needs a key from the `FEED_KEYS` secret, a list of
`name=key` pairs, so each reader has a key of their own and loses access alone when it is
removed. Readers send the key either way:

- in the URL: `https://bot.example/feed.xml?key=<key>`, which every feed reader supports;
- as HTTP Basic credentials, with any user name and the key as the password:
  `https://reader:<key>@bot.example/feed.xml`, which most feed readers support and keeps the
  key out of server logs.

A private feed answers with `Cache-Control: private`, `X-Robots-Tag: noindex`, and
`Referrer-Policy: no-referrer`, and the page at `/` does not link to it, and shows the items
only with a key (`/?key=<key>`). Its `/robots.txt` disallows everything. The bot never says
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

Start a message with the bot's mention, then the command, as in `@bot help`. The bot doesn't answer any other message.

| Command | What it does |
|---|---|
| `feed add <url> [#room]` | Post the feed's new entries in this room, or in `#room` (for its members) |
| `feed remove <url or number> [#room]` | Stop posting a feed |
| `feed list [#room]` | List the feeds posted in a room |
| `feed url` | Say where the bot's own feed is |
| `help`, or a `feed` command it can't read | Reply with help: the feed's URL, the reactions, who may use them, the announce room, and these commands |

`COMMAND_ROLES` (`admin,mod` unless set) limits who may add and remove feeds. Anyone may list them.

## Setup

1. On the Apron server, make an account for the bot with the role `bot`, and get its bearer
   token. The server must offer the push kind `webhook`.
2. Set `APRON_SERVER` (the server's host is enough) and any other settings in `wrangler.toml`.
3. If you publish from private rooms, add the bot to them.
4. Deploy:

   ```sh
   npm install
   npx wrangler secret put BOT_TOKEN
   npx wrangler deploy
   ```

   `wrangler.production.toml` is the official instance (server.apron.chat, served at
   feed.server.apron.chat), deployed with `npm run deploy:production`, or by Cloudflare's Git
   builds with the deploy command `npx wrangler deploy --config wrangler.production.toml`. Its
   `keep_vars = true` keeps variables set in the dashboard, such as `ANNOUNCE_ROOM`; a `[vars]`
   value in the file still replaces the dashboard's on each deploy. Your own instance uses
   `wrangler.toml`.

5. Open the Worker's URL once, unless you set `PUBLIC_URL`: the bot learns its address from that
   first visit, and keeps it. Opened at another address later, it stays at the first; set
   `PUBLIC_URL` to change it. Feed and page links use it, and so does the webhook.
6. Wait for the next cron run (up to 5 minutes), or start one from the Cloudflare dashboard.
   The bot then registers its webhook, and the server verifies it. Until then, the bot still
   reads reactions and commands from history on each run.

For a custom emoji, add it to the server first (with `ext:emoji`, such as
`/emoji add :publish:`), then set `PUBLISH_EMOJI = ":publish:"`.

## Configuration

| Setting | Default | Meaning |
|---|---|---|
| `APRON_SERVER` | (required) | The server's address, such as `wss://chat.example/ws`, or its host, such as `chat.example` |
| `BOT_TOKEN` | (required, secret) | The bot account's bearer token |
| `PUBLIC_URL` | learned from the first visit | This Worker's origin, such as `https://my-apron-pub-bot.you.workers.dev` |
| `BOT_NAME` | `Publicist Bot` for an unnamed account | Set, the display name that the bot sets on each run; empty, a name given in chat stays |
| `PUBLISH_EMOJI` | `📣` | The reaction that publishes the full post; an emoji or a custom emoji key |
| `LINK_EMOJI` | `🔗` | The reaction that publishes only the post's first link, with its preview; `none`: off |
| `CONFIRM_EMOJI` | `✅` | The bot's reaction on published messages |
| `CONSENT` | `true` | Ask a message's author before publishing it for someone else; `false`: publish at once |
| `ACCEPT_EMOJI` | `👍` | The author's answer that publishes their message |
| `DECLINE_EMOJI` | `👎` | The author's answer that keeps their message out |
| `ANONYMOUS_EMOJI` | `🥷` | The author's answer that publishes their message without their name |
| `REMOVE_EMOJI` | `🚫` | The author's reaction on their own post that takes it out of the feed and keeps it out, whoever else reacted |
| `ANNOUNCE_ROOM` | | A `room_id` where the bot posts each message that it publishes, edits that post when the message is edited, and deletes it when the message is unpublished |
| `PUBLISH_ROOMS` | any | Comma-separated `room_id`s to publish from and read (threads follow their room) |
| `PUBLISH_PRIVATE` | `false` | Allow publishing from private rooms |
| `PUBLISH_ROLES` | anyone | A role list (above) of who may publish, such as `admin,mod` or `!guest,!bot`. The bot ignores everyone else's publish reactions |
| `COMMAND_ROLES` | `admin,mod` | A role list of who may add and remove feeds; `!bot` lets in anyone |
| `FEED_TITLE` | `<server title> - Published Feed` | The feed's title; without a title from the server, its host stands in |
| `FEED_DESCRIPTION` | the server's description | The feed's description; without one from the server either, `Messages picked for publishing on <server title>` |
| `FEED_MAX_ITEMS` | `50` | Items in the feed, and in each archive page |
| `FEED_ARCHIVE_MAX_ITEMS` | all | Items kept at most; the oldest past it are deleted |
| `FEED_ACCESS` | `public` | `public`, or `private` with `FEED_KEYS` |
| `FEED_KEYS` | | Secret: `name=key` pairs; keys of at least 16 characters from `A-Za-z0-9_-` |
| `ITEM_LINKS` | `true` | Link items to the message, with the server's address |
| `ROOM_IDS` | `true` | Show room ids in the feed and page, not only room titles; off, item links open only the server |
| `CACHE_SECONDS` | `30` | Seconds (at most 3600) that Cloudflare's cache keeps the public feed, archive pages and `/` (custom domains only), so repeat requests skip the bot. Browsers may keep a copy as long again, so a change can take up to twice that to show. `0`: off. Requests with a key or Basic credentials are never cached |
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

- On servers without the triggers `reactions` or `records` for bots, publishing waits for the next cron run.
- Private rooms reach the bot only as a member.
- Unpublishing cannot reach feed readers that already fetched the item.
- One Worker serves one Apron server and one feed.
