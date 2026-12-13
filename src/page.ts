/**
 * The bot's page at `/`: what the feed is, where it comes from, and the
 * feed's items, as feed readers see them. Rendered on the server, with no
 * script: the items are the same as in feed.xml.
 */

import type { Item } from "./store.ts";
import { itemView, type FeedMeta, type RoomInfo } from "./rss/render.ts";
import { escapeHtml } from "./text.ts";

export interface PageOptions {
	meta: FeedMeta;
	items: readonly Item[];
	rooms: (roomId: string) => RoomInfo | undefined;
	/** The chat server's name, from its `server` frame: named where there is no web address. */
	serverTitle?: string;
	/** Where people open the chat server in a browser. */
	serverWebUrl?: string;
	botName: string;
	publishEmoji: string;
	linkEmoji?: string;
	/** "people with the role `admin` or `mod`", as plain text: "admins and mods". */
	publishers: string;
	/** The feed's URL to subscribe to; absent for a private feed. */
	feedUrl?: string;
	/** The next page of older items, where there is one. */
	olderUrl?: string;
	/** On an older page: back to the newest items. */
	newestUrl?: string;
}

const STYLE = `
:root{color-scheme:light dark;--muted:#6b6b6b;--line:#ddd;--card:#fafafa;--accent:#c2410c}
@media (prefers-color-scheme:dark){:root{--muted:#a3a3a3;--line:#333;--card:#171717;--accent:#fb923c}}
*{box-sizing:border-box}
body{font:16px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;max-width:42rem;margin:0 auto;padding:2.5rem 1rem 4rem}
a{color:var(--accent)}
header{display:flex;gap:1rem;align-items:center;margin-bottom:1rem}
header img{width:56px;height:56px;border-radius:12px;object-fit:cover;flex:none}
h1{font-size:1.6rem;line-height:1.2;margin:0}
header p{margin:.2rem 0 0;color:var(--muted)}
.intro{border:1px solid var(--line);border-radius:12px;padding:.9rem 1.1rem;margin:0 0 2rem;background:var(--card)}
.intro p{margin:.4rem 0}
.subscribe code{word-break:break-all}
article{border-top:1px solid var(--line);padding:1.4rem 0}
article h2{font-size:1.15rem;line-height:1.3;margin:0 0 .5rem}
.body>:first-child{margin-top:0}
article h2 a{color:inherit;text-decoration:none}
article h2 a:hover{text-decoration:underline}
.body{overflow-wrap:anywhere}
.body img{max-width:100%;height:auto;border-radius:8px}
.body pre{overflow-x:auto;padding:.6rem;background:var(--card);border-radius:6px}
.body blockquote{margin:0;padding-left:1rem;border-left:3px solid var(--line);color:var(--muted)}
.body>p:last-child{color:var(--muted);font-size:.875rem}
.kind{display:inline-block;font-size:.75rem;color:var(--muted);border:1px solid var(--line);border-radius:99px;padding:0 .5rem;margin-bottom:.4rem}
.empty{color:var(--muted)}
nav{display:flex;justify-content:space-between;border-top:1px solid var(--line);padding-top:1rem;margin-top:.5rem}
footer{margin-top:3rem;color:var(--muted);font-size:.875rem}
`;

export function renderPage(options: PageOptions): string {
	const { meta } = options;
	const title = escapeHtml(meta.title);
	// The server by its address, which says where to go; its name is the page's title already, unless FEED_TITLE replaced it.
	const host = options.serverWebUrl ? new URL(options.serverWebUrl).host : undefined;
	const server = host ?? options.serverTitle ?? meta.title;
	const serverLink = options.serverWebUrl ? `<a href="${escapeHtml(options.serverWebUrl)}">${escapeHtml(server)}</a>` : escapeHtml(server);
	const reactions = options.linkEmoji
		? `reacting with ${escapeHtml(options.publishEmoji)} to share a whole post, or with ${escapeHtml(options.linkEmoji)} to share only the link in it`
		: `reacting with ${escapeHtml(options.publishEmoji)}`;
	const articles = options.items.map((item) => {
		const view = itemView(meta, item, options.rooms(item.room_id));
		// A full post's title is its first line, which its body shows anyway.
		const heading = view.full ? "" : `<h2>${view.link ? `<a href="${escapeHtml(view.link)}">${escapeHtml(view.title)}</a>` : escapeHtml(view.title)}</h2>`;
		return `<article><span class="kind">${view.full ? "Post" : "Link"}</span>${heading}<div class="body">${view.html}</div></article>`;
	});
	const nav = options.olderUrl || options.newestUrl
		? `<nav>${options.newestUrl ? `<a href="${escapeHtml(options.newestUrl)}">← Newest</a>` : "<span></span>"}${options.olderUrl ? `<a href="${escapeHtml(options.olderUrl)}">Older →</a>` : ""}</nav>`
		: "";
	return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<meta name="description" content="${escapeHtml(meta.description)}">
${options.feedUrl ? `<link rel="alternate" type="application/rss+xml" title="${title}" href="${escapeHtml(options.feedUrl)}">` : `<meta name="robots" content="noindex">`}
<style>${STYLE}</style>
</head><body>
<header>${meta.image ? `<img src="${escapeHtml(meta.image)}" alt="">` : ""}<div><h1>${title}</h1><p>${escapeHtml(meta.description)}</p></div></header>
<section class="intro">
<p>This is a feed of posts from ${serverLink}, an <a href="https://apron.chat">Apron</a> chat server. ${escapeHtml(options.publishers)} pick posts for it by ${reactions}.</p>
${options.feedUrl ? `<p class="subscribe">Follow it in any feed reader: <a href="${escapeHtml(options.feedUrl)}"><code>${escapeHtml(options.feedUrl)}</code></a></p>` : `<p>This feed is private. Its owner gives each reader a key.</p>`}
</section>
<main>
${articles.length ? articles.join("\n") : `<p class="empty">Nothing has been published yet.</p>`}
${nav}
</main>
<footer>Published by ${escapeHtml(options.botName)} · <a href="https://github.com/apron-chat/apron-pub-bot">Source</a></footer>
</body></html>
`;
}
