/**
 * The bot's own feed: RSS 2.0 with the published messages, newest first.
 *
 * Each item carries the message as HTML for feed readers, and the original
 * in `apron:` elements (namespace APRON_NS), so that another Publicist Bot
 * that follows the feed can repost it as it was written, with its author
 * and room.
 */

import { Marked, type Tokens } from "marked";
import type { Embed } from "../apron.ts";
import type { Item } from "../store.ts";
import { escapeHtml, escapeXml, safeUrl, titleFrom } from "../text.ts";
import { APRON_NS } from "./parse.ts";

/** How the feed and page name the author of an anonymous item (CONSENT). */
export const ANONYMOUS_NAME = "Anonymous";

/** The author's name as the feed shows it: none for an anonymous item. */
export function authorName(item: Item): string {
	return item.anonymous ? ANONYMOUS_NAME : item.author_name ?? item.author_id;
}

/**
 * What stands for an item in public, in its guid and the archive's paging:
 * its message_id, or for an anonymous item its random public_id, since a
 * message_id is when the message was posted, to the millisecond (§2.1).
 */
export function publicKey(item: Item): string {
	return item.anonymous && item.public_id ? `a-${item.public_id}` : item.message_id;
}

export interface ItemPlace {
	/** The room as shown: its title, else its id with ROOM_IDS; none for an anonymous item. */
	room?: string;
	/** The room's id, with ROOM_IDS; none for an anonymous item. */
	roomId?: string;
	/** When it was posted; for an anonymous item, when it was published instead. */
	time: string;
}

/** Where and when an item was posted, as the feed and page show it: nothing that points back at an anonymous item's post. */
export function itemPlace(meta: Pick<FeedMeta, "roomIds">, item: Item, room: RoomInfo | undefined): ItemPlace {
	if (item.anonymous) return { time: formatTime(item.published_at) };
	const roomId = meta.roomIds ? item.room_id : undefined;
	return { room: room?.title ?? roomId, roomId, time: postedAt(item.message_id) };
}

export interface FeedMeta {
	title: string;
	description: string;
	/** The page that the feed is about: the bot's public origin. */
	link: string;
	/** The feed's own URL, without a key. */
	selfUrl: string;
	/** The archive's next page, of older items (RFC 5005 §3), where there is one. */
	nextUrl?: string;
	/** On an archive page: the feed itself, its first page. */
	firstUrl?: string;
	/** An https image for the feed: the server's avatar. */
	image?: string;
	server: string;
	/** Before each message_id in a guid: unique to this bot's feed. */
	guidPrefix: string;
	itemLinks: boolean;
	/** Whether the feed and page show room ids (ROOM_IDS), not only room titles. */
	roomIds: boolean;
	/** Minutes that a reader may cache the feed. */
	ttlMinutes: number;
	generator: string;
}

export interface RoomInfo {
	title?: string | null;
}

const markdown = new Marked({ async: false, breaks: true, gfm: true });
markdown.use({
	renderer: {
		// Chat text is not trusted: raw HTML shows as text (protocol §3.5.2).
		html(token: Tokens.HTML | Tokens.Tag) {
			return escapeHtml(token.text);
		},
		link(token: Tokens.Link) {
			const href = safeUrl(token.href);
			const inner = this.parser.parseInline(token.tokens);
			return href ? `<a href="${escapeHtml(href)}">${inner}</a>` : inner;
		},
		image(token: Tokens.Image) {
			const href = safeUrl(token.href);
			return href ? `<img src="${escapeHtml(href)}" alt="${escapeHtml(token.text)}">` : escapeHtml(token.text);
		},
	},
});

/** A message body as HTML: CommonMark for `markdown`, else plain text with line breaks. */
export function bodyHtml(text: string, format: string): string {
	if (format === "markdown") return markdown.parse(text) as string;
	return `<p>${escapeHtml(text).replace(/\r?\n/g, "<br>")}</p>`;
}

const IMAGE_FILE = /\.(png|jpe?g|gif|webp|avif|svg)$/i;

/**
 * The picture to show for an embed: an uploaded image itself (§4.8.4), or
 * else the preview in its `og.image` (§4.8.1), such as a link's or a file's.
 */
export function embedImage(embed: Embed): { url: string; alt?: string } | undefined {
	const url = safeUrl(embed.url);
	const alt = embed.og?.image?.alt;
	// Upload URLs are opaque (§4.8.2): the file name in its title says what it is.
	if (embed.kind === "upload" && url && (IMAGE_FILE.test(embed.title ?? "") || IMAGE_FILE.test(new URL(url).pathname))) return { url, alt: alt ?? embed.title };
	const preview = safeUrl(embed.og?.image?.url);
	return preview ? { url: preview, alt } : undefined;
}

/** A message's embeds as HTML, in order: images shown, each linked to its embed; other embeds as links. */
function embedsHtml(embeds: Embed[]): string {
	const parts: string[] = [];
	for (const embed of embeds) {
		const url = safeUrl(embed.url);
		const image = embedImage(embed);
		const title = embed.og?.title ?? embed.title ?? url;
		const upload = embed.kind === "upload" && image?.url === url;
		if (image) {
			const img = `<img src="${escapeHtml(image.url)}" alt="${escapeHtml(image.alt ?? title ?? "")}">`;
			parts.push(`<p>${url ? `<a href="${escapeHtml(url)}">${img}</a>` : img}</p>`);
		}
		// An uploaded image is all there is to it; anything else also gets its title, linked.
		if (url && !upload) parts.push(`<p><a href="${escapeHtml(url)}">${escapeHtml(title ?? url)}</a>${embed.og?.description ? `<br>${escapeHtml(embed.og.description)}` : ""}</p>`);
	}
	return parts.join("");
}

export interface SharedLink {
	url: string;
	title?: string;
	description?: string;
	image?: string;
	alt?: string;
}

/**
 * The first link of a message (LINK_EMOJI), with its preview: the first
 * http(s) URL in its text, or else of its embeds, and the `og` of the embed
 * with that URL, which the server fetched (§4.8).
 */
export function sharedLink(text: string, embeds: readonly Embed[]): SharedLink | undefined {
	const inText = /https?:\/\/[^\s<>()[\]"'`]+[^\s<>()[\]"'`.,;:!?]/i.exec(text)?.[0];
	const url = safeUrl(inText) ?? embeds.map((embed) => safeUrl(embed.url)).find(Boolean);
	if (!url) return undefined;
	const embed = embeds.find((entry) => safeUrl(entry.url) === url);
	const og = embed?.og;
	return { url, title: og?.title ?? embed?.title, description: og?.description, image: safeUrl(og?.image?.url), alt: og?.image?.alt };
}

/** Whether an item is the full post (someone reacted with PUBLISH_EMOJI), or only its first link. */
export function isFullItem(item: Item): boolean {
	return item.full_publishers.length > 0;
}

/** A link to a message that any Apron client can open (protocol Appendix A.4). */
export function messageLink(server: string, roomId: string, messageId: string): string {
	const pairs = new URLSearchParams({ server, room: roomId, message: messageId }).toString().replace(/%3A/gi, ":").replace(/%2F/gi, "/");
	return `https://link.apron.chat/#${pairs}`;
}

/** A link to a server alone, which any Apron client can open (protocol Appendix A.4). */
export function serverLink(server: string): string {
	return `https://link.apron.chat/#${new URLSearchParams({ server }).toString().replace(/%3A/gi, ":").replace(/%2F/gi, "/")}`;
}

/** A server's host, to name it in a link. */
function serverHost(server: string): string {
	try {
		return new URL(server).host || server;
	} catch {
		return server;
	}
}

/** When a message was posted: its message_id is the log_id of its creation, Unix epoch milliseconds (§2.1). */
export function postedAt(messageId: string): string {
	return formatTime(Number(messageId));
}

function formatTime(ms: number): string {
	const date = new Date(ms);
	if (Number.isNaN(date.getTime())) return "";
	return `${date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" })}, ${date.toISOString().slice(11, 16)} UTC`;
}

function rfc822(ms: number): string {
	return new Date(ms).toUTCString();
}

export interface ItemView {
	title: string;
	/** Where the item points: the shared link, or the original post when ITEM_LINKS is on. */
	link?: string;
	/** The item as HTML, ending with its byline. */
	html: string;
	image?: { url: string; alt?: string };
	full: boolean;
	/** For the bot's page, which lays these out itself: the message's embeds, its first link (shared links), and its permalink, which may be only the server's (serverOnly). */
	embeds: Embed[];
	shared?: SharedLink;
	permalink?: string;
	/** Whether `permalink` opens only the server, not the message. */
	serverOnly?: boolean;
}

/** How an item reads in the feed, and on the bot's page. */
export function itemView(meta: Pick<FeedMeta, "server" | "itemLinks" | "roomIds">, item: Item, room: RoomInfo | undefined): ItemView {
	const author = authorName(item);
	const place = itemPlace(meta, item, room);
	// A link to the message needs its room; an anonymous item's would show its author. Without either, ITEM_LINKS links only the server.
	const serverOnly = item.anonymous || !meta.roomIds;
	const permalink = serverOnly ? serverLink(meta.server) : messageLink(meta.server, item.room_id, item.message_id);
	const embeds = JSON.parse(item.embeds) as Embed[];
	const full = isFullItem(item);
	const shared = full ? undefined : sharedLink(item.text, embeds);
	let title: string;
	let html: string;
	let link: string | undefined = meta.itemLinks ? permalink : undefined;
	// Who wrote or shared it, where, when, and the link to the original post: last, so a reposting bot can tell it from a preview.
	const byline = (verb: string) =>
		`<p>${verb} by ${escapeHtml(author)}${place.room ? ` in ${escapeHtml(place.room)}` : ""}, ${escapeHtml(place.time)}${meta.itemLinks ? ` · <a href="${escapeHtml(permalink)}">${serverOnly ? escapeHtml(serverHost(meta.server)) : "Original post"}</a>` : ""}</p>`;
	const sharedBy = byline("Shared");
	let image: { url: string; alt?: string } | undefined;
	if (full) {
		title = titleFrom(item.text) || embeds[0]?.title || `Message from ${author}`;
		html = bodyHtml(item.text, item.format) + embedsHtml(embeds) + byline("Posted");
		image = embeds.map(embedImage).find(Boolean);
	} else if (shared) {
		if (shared.image) image = { url: shared.image, alt: shared.alt };
		// Only the link and its preview: the message's text stays in the chat.
		link = shared.url;
		title = shared.title || shared.url;
		html = (shared.image ? `<p><img src="${escapeHtml(shared.image)}" alt="${escapeHtml(shared.alt ?? title)}"></p>` : "")
			+ (shared.description ? `<p>${escapeHtml(shared.description)}</p>` : "")
			+ sharedBy;
	} else {
		// The link is gone from the message: its author and room alone.
		title = place.room ? `${author} in ${place.room}` : `Shared by ${author}`;
		html = sharedBy;
	}
	return { title, link, html, image, full, embeds, shared, permalink: meta.itemLinks ? permalink : undefined, serverOnly };
}

export function renderFeed(meta: FeedMeta, items: readonly Item[], rooms: (roomId: string) => RoomInfo | undefined): string {
	const updated = items.reduce((latest, item) => Math.max(latest, item.updated_at), 0);
	const out: string[] = [
		`<?xml version="1.0" encoding="UTF-8"?>`,
		`<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:media="http://search.yahoo.com/mrss/" xmlns:apron="${APRON_NS}">`,
		`<channel>`,
		`<title>${escapeXml(meta.title)}</title>`,
		`<link>${escapeXml(meta.link)}</link>`,
		`<description>${escapeXml(meta.description)}</description>`,
		`<atom:link href="${escapeXml(meta.selfUrl)}" rel="self" type="application/rss+xml"/>`,
		...(meta.firstUrl ? [`<atom:link href="${escapeXml(meta.firstUrl)}" rel="first" type="application/rss+xml"/>`] : []),
		...(meta.nextUrl ? [`<atom:link href="${escapeXml(meta.nextUrl)}" rel="next" type="application/rss+xml"/>`] : []),
		`<generator>${escapeXml(meta.generator)}</generator>`,
		`<ttl>${meta.ttlMinutes}</ttl>`,
	];
	if (meta.image) out.push(`<image><url>${escapeXml(meta.image)}</url><title>${escapeXml(meta.title)}</title><link>${escapeXml(meta.link)}</link></image>`);
	if (updated) out.push(`<lastBuildDate>${rfc822(updated)}</lastBuildDate>`);
	for (const item of items) {
		const room = rooms(item.room_id);
		const { title, link, html, image, full } = itemView(meta, item, room);
		const place = itemPlace(meta, item, room);
		out.push(`<item>`);
		out.push(`<title>${escapeXml(title)}</title>`);
		if (link) out.push(`<link>${escapeXml(link)}</link>`);
		out.push(`<guid isPermaLink="false">${escapeXml(`${meta.guidPrefix}${publicKey(item)}`)}</guid>`);
		out.push(`<pubDate>${rfc822(item.published_at)}</pubDate>`);
		out.push(`<dc:creator>${escapeXml(authorName(item))}</dc:creator>`);
		// Media RSS: the preview image, which readers show as the item's thumbnail.
		if (image) out.push(`<media:content url="${escapeXml(image.url)}" medium="image">${image.alt ? `<media:description type="plain">${escapeXml(image.alt)}</media:description>` : ""}</media:content>`, `<media:thumbnail url="${escapeXml(image.url)}"/>`);
		if (place.room && room?.title) out.push(`<category>${escapeXml(room.title)}</category>`);
		out.push(`<description>${escapeXml(html)}</description>`);
		// Without item links, the feed leaves the server's address out too. An anonymous item: no message, room, or author at all.
		if (!item.anonymous) {
			out.push(meta.itemLinks ? `<apron:message server="${escapeXml(meta.server)}" id="${escapeXml(item.message_id)}"/>` : `<apron:message id="${escapeXml(item.message_id)}"/>`);
			if (place.room) out.push(place.roomId ? `<apron:room id="${escapeXml(place.roomId)}">${escapeXml(place.room)}</apron:room>` : `<apron:room>${escapeXml(place.room)}</apron:room>`);
			out.push(`<apron:author id="${escapeXml(item.author_id)}">${escapeXml(authorName(item))}</apron:author>`);
		}
		if (full) out.push(`<apron:text format="${escapeXml(item.format)}">${escapeXml(item.text)}</apron:text>`);
		out.push(`</item>`);
	}
	out.push(`</channel>`, `</rss>`);
	return out.join("\n") + "\n";
}
