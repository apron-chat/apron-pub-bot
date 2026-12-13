/**
 * The bot's page at `/`: what the feed is, where it comes from, and the
 * feed's items as cards that look like the Apron client's messages (avatar,
 * name, @handle, room). Rendered on the server, with no script: the items
 * are the same as in feed.xml. Each item also has a page of its own at
 * `/posts/<message_id>`, so a link to one post previews that post.
 *
 * Like a blog's pages, each carries the server's avatar as its icon, a
 * canonical URL, and Open Graph and Twitter card tags for link previews.
 */

import type { Embed } from "./apron.ts";
import type { Item } from "./store.ts";
import { bodyHtml, embedImage, itemView, postedAt, type FeedMeta, type RoomInfo } from "./rss/render.ts";
import { escapeHtml, htmlToText, safeUrl, truncate } from "./text.ts";

export interface PageOptions {
	meta: FeedMeta;
	items: readonly Item[];
	rooms: (roomId: string) => RoomInfo | undefined;
	/** The chat server's name, from its `server` frame: named where there is no web address. */
	serverTitle?: string;
	/** Where people open the chat server in a browser. */
	serverWebUrl?: string;
	botName: string;
	/** The feed's URL to subscribe to; absent for a private feed. */
	feedUrl?: string;
	/** The next page of older items, where there is one. */
	olderUrl?: string;
	/** On an older page: back to the newest items. */
	newestUrl?: string;
	/** This page's address, without a key: its canonical URL and og:url. */
	pageUrl: string;
	/** Where one item's own page is, for the link on its time. */
	postUrl(item: Item): string;
	/** The page of one post: its item is the only one shown, and the page's preview is that post's. */
	post?: boolean;
}

/** What a link to a page previews: title, description and image (Open Graph). */
interface Preview {
	title: string;
	description: string;
	image?: { url: string; alt?: string };
	/** An image of the post's own, shown large, rather than the server's icon. */
	large?: boolean;
}

// Apron's design tokens (apron-web), light and dark, and the client's message parts: round 40px avatars, name, @handle.
const STYLE = `
:root{color-scheme:light dark;--bg-000:#ebe8e3;--bg-100:#f8f6f3;--bg-200:#f0ede8;--bg-300:#e3dfd8;--line:#dfdad2;--ink:#1c1f33;--ink-muted:#5b5d6c;--accent:#a83c14;
--c0b:#e0e8f8;--c0f:#2c56b6;--c1b:#f6e1d0;--c1f:#a83c14;--c2b:#dcefe2;--c2f:#23743f;--c3b:#efe1f6;--c3f:#7b3a9a;--c4b:#f5ecd0;--c4f:#7a5a0c}
@media (prefers-color-scheme:dark){:root{--bg-000:#10101a;--bg-100:#15151f;--bg-200:#1d1d29;--bg-300:#282835;--line:#2a2a38;--ink:#ece9e4;--ink-muted:#a8a6b2;--accent:#f28a3c;
--c0b:#1e2b48;--c0f:#8fb0f5;--c1b:#3a2820;--c1f:#f28a3c;--c2b:#1f3527;--c2f:#7fd19b;--c3b:#33223f;--c3f:#d59bf0;--c4b:#3a321c;--c4f:#e8c467}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg-000);color:var(--ink);font:15px/22px system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased}
a{color:var(--accent)}
.wrap{max-width:40rem;margin:0 auto;padding:2rem 1rem 3rem}
header{text-align:center;margin-bottom:1.5rem}
header img{width:56px;height:56px;border-radius:14px;object-fit:cover}
h1{font-size:24px;line-height:30px;margin:.25rem 0 .25rem}
header p{margin:.25rem 0;color:var(--ink-muted)}
header .subscribe{color:var(--ink);font-size:14px}
.subscribe code{word-break:break-all}
code{font:13px ui-monospace,SFMono-Regular,Menlo,monospace}
.card{background:var(--bg-100);border:1px solid var(--line);border-radius:16px;padding:14px 16px 10px;margin-bottom:14px}
.top{display:flex;gap:10px;align-items:center;margin-bottom:8px}
.av{width:40px;height:40px;border-radius:50%;flex:none;display:grid;place-items:center;font-size:14px;font-weight:600;object-fit:cover;background:var(--bg-300)}
.c0{background:var(--c0b);color:var(--c0f)}.c1{background:var(--c1b);color:var(--c1f)}.c2{background:var(--c2b);color:var(--c2f)}.c3{background:var(--c3b);color:var(--c3f)}.c4{background:var(--c4b);color:var(--c4f)}
.who{flex:1;min-width:0;line-height:18px}
.name{display:block;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.handle{display:block;font-size:13px;color:var(--ink-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.meta{text-align:right;line-height:18px;flex:0 1 auto;min-width:0;max-width:45%}
.chip{display:inline-block;font-size:12px;line-height:20px;color:var(--ink-muted);background:var(--bg-300);border-radius:99px;padding:0 8px;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;vertical-align:bottom}
.time{display:block;font-size:12px;color:var(--ink-muted)}
.text{overflow-wrap:anywhere}
.text>:first-child{margin-top:0}.text p{margin:0 0 6px}.text ul,.text ol{margin:2px 0 6px;padding-left:22px}
.text img{max-width:100%;height:auto;border-radius:8px}
.text code{background:var(--bg-300);padding:1px 5px;border-radius:5px}
.text pre{overflow-x:auto;padding:8px 10px;background:var(--bg-200);border-radius:8px}.text pre code{background:none;padding:0}
.text blockquote{margin:0 0 6px;padding-left:12px;border-left:3px solid var(--line);color:var(--ink-muted)}
.pic{display:block;max-width:420px;margin:6px 0;border-radius:12px;overflow:hidden}.pic img{display:block;width:100%;height:auto}
.og{display:block;max-width:420px;margin:6px 0;border:1px solid var(--line);border-radius:12px;overflow:hidden;background:var(--bg-200);color:inherit;text-decoration:none}
.og img{display:block;width:100%;max-height:240px;object-fit:cover}
.og div{padding:8px 12px 10px}.og small{display:block;font-size:12px;color:var(--ink-muted)}.og b{display:block;margin:2px 0;line-height:20px}
.og span{display:block;font-size:13px;line-height:18px;color:var(--ink-muted)}
.og:hover b{text-decoration:underline}
.bot{display:flex;justify-content:space-between;align-items:center;border-top:1px solid var(--line);margin-top:10px;padding-top:8px;font-size:12px;color:var(--ink-muted)}
.bot a{color:var(--ink-muted);text-decoration:none}.bot a:hover{color:var(--accent)}
.empty{text-align:center;color:var(--ink-muted)}
nav{display:flex;justify-content:space-between;margin-top:1rem}
footer{margin-top:2.5rem;text-align:center;color:var(--ink-muted);font-size:13px}
.time a{color:inherit;text-decoration:none}.time a:hover{color:var(--accent);text-decoration:underline}
header a.home{color:inherit;text-decoration:none}
`;

// The page's background (--bg-000), for the browser's own bar.
const THEME = `<meta name="theme-color" content="#ebe8e3" media="(prefers-color-scheme: light)"><meta name="theme-color" content="#10101a" media="(prefers-color-scheme: dark)">`;

/** Up to two initials of a name, for an author without an avatar. */
function initials(name: string): string {
	const words = name.replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ").trim().split(/\s+/).filter(Boolean);
	const letters = words.length > 1 ? [words[0], words[words.length - 1]] : words;
	// The first letter, uppercased, and one character of that: "ß" stays one letter.
	return letters.map((word) => [...[...word][0].toUpperCase()][0]).join("") || "?";
}

/** One of five avatar colors, the same for a user every time. */
function colorClass(userId: string): string {
	let hash = 0;
	for (const char of userId) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
	return `c${hash % 5}`;
}

/** A link's preview as the client draws it: image, site, title, description. */
function ogCard(url: string, title: string | undefined, description: string | undefined, image: { url: string; alt?: string } | undefined): string {
	let site = "";
	try {
		site = new URL(url).host.replace(/^www\./, "");
	} catch {
		// Not a URL: no site line.
	}
	return `<a class="og" href="${escapeHtml(url)}">${image ? `<img src="${escapeHtml(image.url)}" alt="${escapeHtml(image.alt ?? "")}">` : ""}<div>${site ? `<small>${escapeHtml(site)}</small>` : ""}<b>${escapeHtml(title || url)}</b>${description ? `<span>${escapeHtml(description)}</span>` : ""}</div></a>`;
}

/** A message's embeds: pictures shown and linked, other links as preview cards. */
function embedsHtml(embeds: readonly Embed[]): string {
	return embeds
		.map((embed) => {
			const url = safeUrl(embed.url);
			const image = embedImage(embed);
			if (embed.kind === "upload" && url && image?.url === url) return `<a class="pic" href="${escapeHtml(url)}"><img src="${escapeHtml(url)}" alt="${escapeHtml(image.alt ?? "")}"></a>`;
			if (url) return ogCard(url, embed.og?.title ?? embed.title, embed.og?.description, image);
			return "";
		})
		.join("");
}

/** The time a message was posted, for `<time datetime>`. */
function isoTime(messageId: string): string | undefined {
	const date = new Date(Number(messageId));
	return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function card(meta: FeedMeta, item: Item, room: RoomInfo | undefined, postUrl: string): string {
	const view = itemView(meta, item, room);
	// An empty name shows as the user_id (§3.3.1).
	const name = item.author_name || item.author_id;
	const avatar = item.author_avatar && safeUrl(item.author_avatar);
	const face = avatar?.startsWith("https:")
		? `<img class="av" src="${escapeHtml(avatar)}" alt="">`
		: `<span class="av ${colorClass(item.author_id)}" aria-hidden="true">${escapeHtml(initials(name))}</span>`;
	const roomTitle = room?.title ?? item.room_id;
	let content: string;
	if (view.full) content = `<div class="text">${bodyHtml(item.text, item.format)}</div>${embedsHtml(view.embeds)}`;
	// A shared link: only its preview, never the message's text.
	else if (view.shared) content = ogCard(view.shared.url, view.shared.title, view.shared.description, view.shared.image ? { url: view.shared.image, alt: view.shared.alt } : undefined);
	else content = `<p class="text">The link is gone from this message.</p>`;
	const iso = isoTime(item.message_id);
	const time = `<a href="${escapeHtml(postUrl)}" title="Link to this post">${iso ? `<time datetime="${iso}">${escapeHtml(postedAt(item.message_id))}</time>` : "Link"}</a>`;
	return `<article class="card" id="${escapeHtml(item.message_id)}">
<div class="top">${face}<div class="who"><span class="name">${escapeHtml(name)}</span><span class="handle">@${escapeHtml(item.author_id)}</span></div><div class="meta"><span class="chip"># ${escapeHtml(roomTitle)}</span><span class="time">${time}</span></div></div>
${content}
<div class="bot"><span>${view.full ? "📣 Post" : "🔗 Shared link"}</span>${view.permalink ? `<a href="${escapeHtml(view.permalink)}">Open in Apron ↗</a>` : ""}</div>
</article>`;
}

/** A post's link preview: its title, its text (or its link's description), and its own image where it has one. */
export function postPreview(meta: FeedMeta, item: Item, room: RoomInfo | undefined): Preview {
	const view = itemView(meta, item, room);
	const author = item.author_name || item.author_id;
	const where = room?.title ?? item.room_id;
	let description: string;
	if (view.full) {
		description = htmlToText(bodyHtml(item.text, item.format));
		// The title is the text's first line: the description goes on from there.
		const rest = description.startsWith(view.title) ? description.slice(view.title.length).trim() : "";
		if (rest) description = rest;
	}
	else if (view.shared) description = view.shared.description ?? view.shared.url;
	else description = "";
	description = truncate(description || `${view.full ? "Posted" : "Shared"} by ${author} in ${where}`, 200);
	return { title: view.title, description, image: view.image, large: Boolean(view.image) };
}

/** The tags that say how a link to the page previews (Open Graph, Twitter), and the page's icon. */
function headTags(options: PageOptions, preview: Preview): string {
	const { meta } = options;
	const tag = (property: string, content: string | undefined) => (content ? `<meta property="${property}" content="${escapeHtml(content)}">` : "");
	const named = (name: string, content: string | undefined) => (content ? `<meta name="${name}" content="${escapeHtml(content)}">` : "");
	const image = preview.image ?? (meta.image ? { url: meta.image } : undefined);
	return [
		`<meta name="description" content="${escapeHtml(preview.description)}">`,
		`<link rel="canonical" href="${escapeHtml(options.pageUrl)}">`,
		// The server's avatar: the tab's icon, and the one a phone keeps for the page.
		meta.image ? `<link rel="icon" href="${escapeHtml(meta.image)}"><link rel="apple-touch-icon" href="${escapeHtml(meta.image)}">` : "",
		THEME,
		tag("og:type", options.post ? "article" : "website"),
		tag("og:site_name", meta.title),
		tag("og:title", preview.title),
		tag("og:description", preview.description),
		tag("og:url", options.pageUrl),
		tag("og:image", image?.url),
		tag("og:image:alt", image?.alt),
		named("twitter:card", preview.large ? "summary_large_image" : "summary"),
		named("twitter:title", preview.title),
		named("twitter:description", preview.description),
		named("twitter:image", image?.url),
		named("generator", meta.generator),
	]
		.filter(Boolean)
		.join("\n");
}

export function renderPage(options: PageOptions): string {
	const { meta } = options;
	const title = escapeHtml(meta.title);
	// The server by its address, which says where to go; its name is the page's title already, unless FEED_TITLE replaced it.
	const host = options.serverWebUrl ? new URL(options.serverWebUrl).host : undefined;
	const server = host ?? options.serverTitle ?? meta.title;
	const serverLink = options.serverWebUrl ? `<a href="${escapeHtml(options.serverWebUrl)}">${escapeHtml(server)}</a>` : escapeHtml(server);
	const cards = options.items.map((item) => card(meta, item, options.rooms(item.room_id), options.postUrl(item)));
	const post = options.post ? options.items[0] : undefined;
	const preview: Preview = post ? postPreview(meta, post, options.rooms(post.room_id)) : { title: meta.title, description: meta.description };
	const pageTitle = post ? `${escapeHtml(preview.title)} · ${title}` : title;
	const nav = options.olderUrl || options.newestUrl
		? `<nav>${options.newestUrl ? `<a href="${escapeHtml(options.newestUrl)}">${post ? "← All posts" : "← Newest"}</a>` : "<span></span>"}${options.olderUrl ? `<a href="${escapeHtml(options.olderUrl)}">Older →</a>` : ""}</nav>`
		: "";
	// On a post's page, the header's name leads back to the feed.
	const home = (html: string) => (post && options.newestUrl ? `<a class="home" href="${escapeHtml(options.newestUrl)}">${html}</a>` : html);
	return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${pageTitle}</title>
${headTags(options, preview)}
${options.feedUrl ? `<link rel="alternate" type="application/rss+xml" title="${title}" href="${escapeHtml(options.feedUrl)}">` : `<meta name="robots" content="noindex">`}
<style>${STYLE}</style>
</head><body><div class="wrap">
<header>${home(`${meta.image ? `<img src="${escapeHtml(meta.image)}" alt="">` : ""}<h1>${title}</h1>`)}<p>Feed of selectively published posts and links from ${serverLink}</p>
${options.feedUrl ? `<p class="subscribe">Subscribe on your server or feed reader: <a href="${escapeHtml(options.feedUrl)}"><code>${escapeHtml(options.feedUrl)}</code></a></p>` : `<p class="subscribe">This feed is private. Its owner gives each reader a key.</p>`}</header>
<main>
${cards.length ? cards.join("\n") : `<p class="empty">Nothing has been published yet.</p>`}
${nav}
</main>
<footer>Published by ${escapeHtml(options.botName)} · <a href="https://github.com/apron-chat/apron-pub-bot">Source</a></footer>
</div></body></html>
`;
}
