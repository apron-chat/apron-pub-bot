/**
 * The bot's configuration: wrangler.toml `[vars]` and `wrangler secret`s,
 * read once for each request. README.md lists every setting.
 */

import { sameEmoji } from "./apron.ts";

export interface Env {
	BOT: DurableObjectNamespace;

	/** The Apron server's address (protocol §1), such as `wss://chat.example/ws`, or its host alone. */
	APRON_SERVER: string;
	/** Secret: the bot account's bearer token (protocol §3.2.1). */
	BOT_TOKEN: string;
	/** This Worker's public origin, such as `https://pub-bot.example.workers.dev`. Absent: learned from the first visit (bot.ts). */
	PUBLIC_URL?: string;

	BOT_NAME?: string;
	PUBLISH_EMOJI?: string;
	/** A reaction that publishes only the first link of a message, with its preview; "none": off. */
	LINK_EMOJI?: string;
	CONFIRM_EMOJI?: string;
	PUBLISH_ROOMS?: string;
	PUBLISH_PRIVATE?: string;
	PUBLISH_ROLES?: string;
	COMMAND_ROLES?: string;
	/** A room_id where the bot posts each message as it publishes it. */
	ANNOUNCE_ROOM?: string;
	/** Whether someone else's message waits for its author's yes before it is published; on by default. */
	CONSENT?: string;
	ACCEPT_EMOJI?: string;
	DECLINE_EMOJI?: string;
	ANONYMOUS_EMOJI?: string;
	/** The author's reaction on their own post that takes it out of the feed, whoever wants it. */
	REMOVE_EMOJI?: string;

	FEED_TITLE?: string;
	FEED_DESCRIPTION?: string;
	FEED_MAX_ITEMS?: string;
	/** Items that the bot keeps at most, past which the oldest are deleted; unset: all. */
	FEED_ARCHIVE_MAX_ITEMS?: string;
	FEED_ACCESS?: string;
	/** Secret: `name=key` pairs for a private feed. */
	FEED_KEYS?: string;
	ITEM_LINKS?: string;
	/** Whether the feed and page show room ids, not only room titles. */
	ROOM_IDS?: string;
	/** Seconds that Cloudflare's cache keeps the public feed and page; 0: off. */
	CACHE_SECONDS?: string;

	FEEDS?: string;
	POLL_MIN_MINUTES?: string;
	POLL_MAX_MINUTES?: string;
	FEED_POSTS_PER_POLL?: string;
	USER_AGENT?: string;
	/** Development only: accept an `http:` APRON_SERVER and webhook URL, and fetch feeds over `http:`. */
	ALLOW_INSECURE?: string;
}

export type FeedAccess = "public" | "private";

export interface FeedKey {
	name: string;
	key: string;
}

export interface StaticFeed {
	url: string;
	room_id: string;
}

export interface Config {
	server: string;
	token: string;
	/** Absent: the origin of the Worker's first visit (bot.ts publicUrl). */
	publicUrl?: string;
	/** Absent: DEFAULT_BOT_NAME, for an account without a name of its own (bot.ts). */
	botName?: string;
	/** A reaction that publishes the full post. */
	publishEmoji: string;
	/** A reaction that publishes only the post's first link, with its preview; absent: off. */
	linkEmoji?: string;
	confirmEmoji: string;
	publishRooms: string[];
	publishPrivate: boolean;
	publishRoles: string[];
	commandRoles: string[];
	announceRoom?: string;
	/** Whether the bot asks a message's author before it publishes someone else's reaction to it. */
	consent: boolean;
	/** The author's answers, as reactions to the bot's question. */
	acceptEmoji: string;
	declineEmoji: string;
	anonymousEmoji: string;
	/** The author's reaction on their own post that unpublishes it and keeps it out. */
	removeEmoji: string;
	/** Absent: "<server title> - Published Feed" (bot.ts feedTitle). */
	feedTitle?: string;
	feedDescription?: string;
	feedMaxItems: number;
	/** Items kept at most; the oldest past it are deleted. Absent: every item is kept. */
	archiveMaxItems?: number;
	/** Seconds that the edge cache keeps public feed pages and `/`; 0: off. */
	cacheSeconds: number;
	feedAccess: FeedAccess;
	feedKeys: FeedKey[];
	itemLinks: boolean;
	/** Whether the feed and page show room ids where they show rooms (ROOM_IDS); titles either way. */
	roomIds: boolean;
	staticFeeds: StaticFeed[];
	pollMinMs: number;
	pollMaxMs: number;
	postsPerPoll: number;
	userAgent: string;
	allowInsecure: boolean;
}

export const DEFAULT_BOT_NAME = "Publicist Bot";
export const DEFAULT_USER_AGENT = "ApronPublicistBot/0.1 (+https://github.com/apron-chat/apron-pub-bot)";

function list(raw: string | undefined): string[] {
	return (raw ?? "").split(/[\s,]+/).map((entry) => entry.trim()).filter(Boolean);
}

/** Who may add and remove feeds when COMMAND_ROLES is empty. */
export const DEFAULT_COMMAND_ROLES = ["admin", "mod"] as const;

/**
 * A role list (PUBLISH_ROLES, COMMAND_ROLES): roles that let someone in, any
 * one of them, and `!role`s that keep their holders out. Empty: anyone.
 * `guest` also matches a guest's user_id, `guest_<n>` (protocol §3.2), as
 * servers give guests no role. Bots are kept out whatever the list says.
 */
export function parseRoles(name: string, raw: string | undefined): string[] {
	const roles = list(raw);
	for (const role of roles) if (role === "!" || role.startsWith("!!")) throw new Error(`${name}: ${role} is not a role or !role`);
	return roles;
}

function flag(raw: string | undefined, fallback: boolean): boolean {
	if (raw === undefined || raw.trim() === "") return fallback;
	return /^(1|true|yes|on)$/i.test(raw.trim());
}

function integer(raw: string | undefined, fallback: number, min: number, max: number): number {
	const value = Number.parseInt(raw ?? "", 10);
	if (!Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(min, value));
}

/** `name=key` pairs, separated by commas or whitespace. A bare key is named after its position. */
export function parseFeedKeys(raw: string | undefined): FeedKey[] {
	return list(raw).map((entry, index) => {
		const at = entry.indexOf("=");
		const [name, key] = at > 0 ? [entry.slice(0, at), entry.slice(at + 1)] : [`key${index + 1}`, entry];
		if (key.length < 16) throw new Error(`FEED_KEYS: the key for ${name} is shorter than 16 characters`);
		if (!/^[A-Za-z0-9_-]+$/.test(key)) throw new Error(`FEED_KEYS: the key for ${name} has characters other than A-Z, a-z, 0-9, _ and -`);
		return { name, key };
	});
}

function parseStaticFeeds(raw: string | undefined): StaticFeed[] {
	if (!raw?.trim()) return [];
	const parsed: unknown = JSON.parse(raw);
	if (!Array.isArray(parsed)) throw new Error("FEEDS must be a JSON array of {url, room_id}");
	return parsed.map((entry) => {
		if (!entry || typeof entry.url !== "string" || typeof entry.room_id !== "string") throw new Error("FEEDS must be a JSON array of {url, room_id}");
		return { url: entry.url, room_id: entry.room_id };
	});
}

/**
 * APRON_SERVER as a WebSocket address: `server.apron.chat` and
 * `https://server.apron.chat` both mean `wss://server.apron.chat/`
 * (`http://` means `ws://`, which needs ALLOW_INSECURE).
 */
export function serverAddress(raw: string): string {
	let address = raw.trim();
	if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(address)) address = `wss://${address}`;
	address = address.replace(/^https:\/\//i, "wss://").replace(/^http:\/\//i, "ws://");
	try {
		const url = new URL(address);
		return url.pathname === "" ? `${url.origin}/` : url.toString();
	} catch {
		return address;
	}
}

/** Whether a URL can be the bot's public origin: https (http only with ALLOW_INSECURE). */
export function isPublicOrigin(url: string, allowInsecure: boolean): boolean {
	return /^https:\/\/[^/]+$/.test(url) || (allowInsecure && /^http:\/\/[^/]+$/.test(url));
}

export function loadConfig(env: Env): Config {
	const allowInsecure = flag(env.ALLOW_INSECURE, false);
	if (!env.APRON_SERVER) throw new Error("APRON_SERVER is not set");
	if (!env.BOT_TOKEN) throw new Error("BOT_TOKEN is not set");
	const server = serverAddress(env.APRON_SERVER);
	if (!/^wss:\/\//.test(server) && !(allowInsecure && /^ws:\/\//.test(server))) throw new Error("APRON_SERVER must be a wss:// address");
	const publicUrl = env.PUBLIC_URL?.trim().replace(/\/+$/, "") || undefined;
	if (publicUrl && !isPublicOrigin(publicUrl, allowInsecure)) throw new Error("PUBLIC_URL must be an https:// origin");
	const access = (env.FEED_ACCESS ?? "public").trim().toLowerCase();
	if (access !== "public" && access !== "private") throw new Error("FEED_ACCESS must be public or private");
	const feedKeys = parseFeedKeys(env.FEED_KEYS);
	const itemLinks = flag(env.ITEM_LINKS, true);
	const publishEmoji = env.PUBLISH_EMOJI?.trim() || "📣";
	const linkSetting = env.LINK_EMOJI?.trim() || "🔗";
	const linkEmoji = linkSetting.toLowerCase() === "none" ? undefined : linkSetting;
	if (linkEmoji !== undefined && sameEmoji(linkEmoji, publishEmoji)) throw new Error("LINK_EMOJI must differ from PUBLISH_EMOJI");
	if (access === "private" && !feedKeys.length) throw new Error("FEED_ACCESS is private, but FEED_KEYS lists no key");
	const answers = [env.ACCEPT_EMOJI?.trim() || "👍", env.DECLINE_EMOJI?.trim() || "👎", env.ANONYMOUS_EMOJI?.trim() || "🥷"] as const;
	if (answers.some((emoji, i) => answers.slice(0, i).some((other) => sameEmoji(other, emoji)))) throw new Error("ACCEPT_EMOJI, DECLINE_EMOJI and ANONYMOUS_EMOJI must differ");
	if (answers.some((emoji) => sameEmoji(emoji, publishEmoji) || (linkEmoji !== undefined && sameEmoji(emoji, linkEmoji)))) throw new Error("ACCEPT_EMOJI, DECLINE_EMOJI and ANONYMOUS_EMOJI must differ from PUBLISH_EMOJI and LINK_EMOJI");
	const removeEmoji = env.REMOVE_EMOJI?.trim() || "🚫";
	// The same as DECLINE_EMOJI is allowed: one reaction is then the no on the question and on the post.
	if ([publishEmoji, linkEmoji, answers[0], answers[2]].some((emoji) => emoji !== undefined && sameEmoji(emoji, removeEmoji))) throw new Error("REMOVE_EMOJI must differ from PUBLISH_EMOJI, LINK_EMOJI, ACCEPT_EMOJI and ANONYMOUS_EMOJI");
	return {
		server,
		token: env.BOT_TOKEN.trim(),
		publicUrl,
		botName: env.BOT_NAME?.trim() || undefined,
		publishEmoji,
		linkEmoji,
		confirmEmoji: env.CONFIRM_EMOJI?.trim() || "✅",
		publishRooms: list(env.PUBLISH_ROOMS),
		publishPrivate: flag(env.PUBLISH_PRIVATE, false),
		publishRoles: parseRoles("PUBLISH_ROLES", env.PUBLISH_ROLES),
		// Feed changes are for admins and mods, unless COMMAND_ROLES says otherwise.
		commandRoles: env.COMMAND_ROLES?.trim() ? parseRoles("COMMAND_ROLES", env.COMMAND_ROLES) : [...DEFAULT_COMMAND_ROLES],
		announceRoom: env.ANNOUNCE_ROOM?.trim() || undefined,
		consent: flag(env.CONSENT, true),
		acceptEmoji: answers[0],
		declineEmoji: answers[1],
		anonymousEmoji: answers[2],
		removeEmoji,
		feedTitle: env.FEED_TITLE?.trim() || undefined,
		feedDescription: env.FEED_DESCRIPTION?.trim() || undefined,
		feedMaxItems: integer(env.FEED_MAX_ITEMS, 50, 1, 500),
		archiveMaxItems: env.FEED_ARCHIVE_MAX_ITEMS?.trim() ? integer(env.FEED_ARCHIVE_MAX_ITEMS, 500, 1, 1_000_000) : undefined,
		cacheSeconds: integer(env.CACHE_SECONDS, 30, 0, 3600),
		feedAccess: access,
		feedKeys,
		itemLinks,
		roomIds: flag(env.ROOM_IDS, true),
		staticFeeds: parseStaticFeeds(env.FEEDS),
		pollMinMs: integer(env.POLL_MIN_MINUTES, 60, 15, 24 * 60) * 60_000,
		pollMaxMs: integer(env.POLL_MAX_MINUTES, 24 * 60, 60, 7 * 24 * 60) * 60_000,
		postsPerPoll: integer(env.FEED_POSTS_PER_POLL, 5, 1, 20),
		userAgent: env.USER_AGENT?.trim() || DEFAULT_USER_AGENT,
		allowInsecure,
	};
}
