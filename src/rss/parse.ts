/**
 * Reads RSS 2.0, RSS 1.0 (RDF), Atom, and JSON Feed into one shape. Each
 * entry gets a stable key (its guid or id, else its link, else a hash of
 * its title and date), so the bot posts each entry once.
 */

import { XMLParser } from "fast-xml-parser";
import { htmlToText, safeUrl, shortHash } from "../text.ts";

/** The namespace of the `apron:` elements that this bot writes into its feed (rss/render.ts). */
export const APRON_NS = "https://apron.chat/ns/rss/1";

export interface ApronSource {
	server?: string;
	message_id?: string;
	room_id?: string;
	room_title?: string;
	author_id?: string;
	author_name?: string;
	text?: string;
	format?: string;
}

export interface FeedEntry {
	key: string;
	title?: string;
	link?: string;
	summary?: string;
	author?: string;
	publishedMs?: number;
	apron?: ApronSource;
}

export interface ParsedFeed {
	kind: "rss" | "rdf" | "atom" | "json";
	title?: string;
	link?: string;
	/** RSS `<ttl>`, or `sy:updatePeriod` and `sy:updateFrequency`, in minutes. */
	ttlMinutes?: number;
	entries: FeedEntry[];
}

export class FeedParseError extends Error {}

const parser = new XMLParser({
	ignoreAttributes: false,
	attributeNamePrefix: "@_",
	textNodeName: "#text",
	parseTagValue: false,
	parseAttributeValue: false,
	trimValues: true,
	cdataPropName: false,
	processEntities: true,
	htmlEntities: true,
	isArray: (name) => ["item", "entry", "link", "category", "author"].includes(name),
});

function array<T>(value: T | T[] | undefined): T[] {
	if (value === undefined || value === null) return [];
	return Array.isArray(value) ? value : [value];
}

/** The text of a node: a string, or an object's `#text`. */
function text(node: unknown): string | undefined {
	if (node === undefined || node === null) return undefined;
	if (typeof node === "string") return node;
	if (typeof node === "number" || typeof node === "boolean") return String(node);
	if (Array.isArray(node)) return text(node[0]);
	if (typeof node === "object" && "#text" in (node as object)) return text((node as Record<string, unknown>)["#text"]);
	return undefined;
}

function attr(node: unknown, name: string): string | undefined {
	if (!node || typeof node !== "object" || Array.isArray(node)) return undefined;
	const value = (node as Record<string, unknown>)[`@_${name}`];
	return typeof value === "string" ? value : undefined;
}

function date(raw: string | undefined): number | undefined {
	if (!raw) return undefined;
	const parsed = Date.parse(raw.trim());
	return Number.isFinite(parsed) ? parsed : undefined;
}

/** The prefix that a document binds to a namespace, from the root's `xmlns:` attributes. */
function prefixFor(root: Record<string, unknown>, namespace: string): string | undefined {
	for (const [key, value] of Object.entries(root)) {
		if (key.startsWith("@_xmlns:") && value === namespace) return key.slice("@_xmlns:".length);
	}
	return undefined;
}

function apronSource(node: Record<string, unknown>, prefix: string | undefined): ApronSource | undefined {
	if (!prefix) return undefined;
	const get = (name: string) => node[`${prefix}:${name}`];
	const source: ApronSource = {};
	const message = get("message");
	if (message !== undefined) {
		source.server = attr(message, "server");
		source.message_id = attr(message, "id");
	}
	const room = get("room");
	if (room !== undefined) {
		source.room_id = attr(room, "id");
		source.room_title = text(room);
	}
	const author = get("author");
	if (author !== undefined) {
		source.author_id = attr(author, "id");
		source.author_name = text(author);
	}
	const body = get("text");
	if (body !== undefined) {
		source.text = text(body);
		source.format = attr(body, "format");
	}
	return Object.values(source).some((value) => value !== undefined) ? source : undefined;
}

async function keyFor(entry: Omit<FeedEntry, "key">, id: string | undefined): Promise<string> {
	if (id?.trim()) return `id:${id.trim()}`;
	if (entry.link) return `link:${entry.link}`;
	return `hash:${await shortHash(`${entry.title ?? ""}\n${entry.publishedMs ?? ""}\n${entry.summary ?? ""}`)}`;
}

function minutesFromSy(channel: Record<string, unknown>): number | undefined {
	const period = text(channel["sy:updatePeriod"])?.trim().toLowerCase();
	if (!period) return undefined;
	const perPeriod: Record<string, number> = { hourly: 60, daily: 1440, weekly: 10080, monthly: 43200, yearly: 525600 };
	const minutes = perPeriod[period];
	if (!minutes) return undefined;
	const frequency = Number.parseInt(text(channel["sy:updateFrequency"]) ?? "1", 10);
	return minutes / (Number.isFinite(frequency) && frequency > 0 ? frequency : 1);
}

async function parseRss(root: Record<string, unknown>, kind: "rss" | "rdf"): Promise<ParsedFeed> {
	const channel = (kind === "rss" ? root.channel : root.channel ?? root["rss:channel"]) as Record<string, unknown> | undefined;
	if (!channel) throw new FeedParseError("Feed has no channel");
	const apronPrefix = prefixFor(root, APRON_NS);
	const items = kind === "rss" ? array(channel.item as unknown) : array((root.item ?? channel.item) as unknown);
	const base = safeUrl(text(array(channel.link as unknown)[0]));
	const entries: FeedEntry[] = [];
	for (const raw of items) {
		if (!raw || typeof raw !== "object") continue;
		const item = raw as Record<string, unknown>;
		const description = text(item["content:encoded"]) ?? text(item.description);
		const entry: Omit<FeedEntry, "key"> = {
			title: text(item.title) ? htmlToText(text(item.title)!) : undefined,
			link: safeUrl(text(array(item.link as unknown)[0]) ?? attr(item, "rdf:about"), base),
			summary: description ? htmlToText(description) : undefined,
			author: text(item["dc:creator"]) ?? text(array(item.author as unknown)[0]),
			publishedMs: date(text(item.pubDate) ?? text(item["dc:date"])),
			apron: apronSource(item, apronPrefix),
		};
		const guid = item.guid;
		const isPermaLink = attr(guid, "isPermaLink");
		const guidText = text(guid);
		if (!entry.link && guidText && isPermaLink !== "false") entry.link = safeUrl(guidText);
		entries.push({ key: await keyFor(entry, guidText ?? attr(item, "rdf:about")), ...entry });
	}
	const ttl = Number.parseInt(text(channel.ttl) ?? "", 10);
	return {
		kind,
		title: text(channel.title) ? htmlToText(text(channel.title)!) : undefined,
		link: base,
		ttlMinutes: Number.isFinite(ttl) && ttl > 0 ? ttl : minutesFromSy(channel),
		entries,
	};
}

/** An Atom link: the `alternate` one, or the first without `rel`. */
function atomLink(links: unknown, base?: string): string | undefined {
	const all = array(links as unknown);
	const alternate = all.find((link) => (attr(link, "rel") ?? "alternate") === "alternate");
	return safeUrl(attr(alternate, "href"), base);
}

async function parseAtom(root: Record<string, unknown>): Promise<ParsedFeed> {
	const apronPrefix = prefixFor(root, APRON_NS);
	const base = atomLink(root.link);
	const entries: FeedEntry[] = [];
	for (const raw of array(root.entry as unknown)) {
		if (!raw || typeof raw !== "object") continue;
		const item = raw as Record<string, unknown>;
		const content = text(item.summary) ?? text(item.content);
		const author = array(item.author as unknown)[0] as Record<string, unknown> | undefined;
		const entry: Omit<FeedEntry, "key"> = {
			title: text(item.title) ? htmlToText(text(item.title)!) : undefined,
			link: atomLink(item.link, base),
			summary: content ? htmlToText(content) : undefined,
			author: author ? text(author.name) : undefined,
			publishedMs: date(text(item.published) ?? text(item.updated)),
			apron: apronSource(item, apronPrefix),
		};
		entries.push({ key: await keyFor(entry, text(item.id)), ...entry });
	}
	return { kind: "atom", title: text(root.title) ? htmlToText(text(root.title)!) : undefined, link: base, entries };
}

async function parseJsonFeed(body: string): Promise<ParsedFeed> {
	let feed: any;
	try {
		feed = JSON.parse(body);
	} catch {
		throw new FeedParseError("Feed is not valid JSON");
	}
	if (!feed || typeof feed !== "object" || typeof feed.version !== "string" || !feed.version.startsWith("https://jsonfeed.org/version/")) {
		throw new FeedParseError("JSON is not a JSON Feed");
	}
	const entries: FeedEntry[] = [];
	for (const item of Array.isArray(feed.items) ? feed.items : []) {
		if (!item || typeof item !== "object") continue;
		const summary = typeof item.summary === "string" ? item.summary : typeof item.content_text === "string" ? item.content_text : typeof item.content_html === "string" ? htmlToText(item.content_html) : undefined;
		const entry: Omit<FeedEntry, "key"> = {
			title: typeof item.title === "string" ? item.title : undefined,
			link: safeUrl(item.url ?? item.external_url, feed.home_page_url),
			summary: summary?.replace(/\s+/g, " ").trim(),
			author: typeof item.authors?.[0]?.name === "string" ? item.authors[0].name : typeof item.author?.name === "string" ? item.author.name : undefined,
			publishedMs: date(item.date_published ?? item.date_modified),
		};
		entries.push({ key: await keyFor(entry, item.id === undefined ? undefined : String(item.id)), ...entry });
	}
	return { kind: "json", title: typeof feed.title === "string" ? feed.title : undefined, link: safeUrl(feed.home_page_url), entries };
}

export async function parseFeed(body: string, contentType = ""): Promise<ParsedFeed> {
	const trimmed = body.trimStart();
	if (/json/i.test(contentType) || trimmed.startsWith("{")) return parseJsonFeed(trimmed);
	let document: Record<string, unknown>;
	try {
		document = parser.parse(trimmed) as Record<string, unknown>;
	} catch (error) {
		throw new FeedParseError(`Feed is not valid XML: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (document.rss && typeof document.rss === "object") return parseRss(document.rss as Record<string, unknown>, "rss");
	if (document["rdf:RDF"] && typeof document["rdf:RDF"] === "object") return parseRss(document["rdf:RDF"] as Record<string, unknown>, "rdf");
	if (document.feed && typeof document.feed === "object") return parseAtom(document.feed as Record<string, unknown>);
	throw new FeedParseError("Document is not an RSS, Atom, or JSON feed");
}
