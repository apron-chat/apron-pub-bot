/**
 * The bot's configuration: wrangler.toml `[vars]` and `wrangler secret`s,
 * read once for each request. README.md lists every setting.
 */

export interface Env {
	BOT: DurableObjectNamespace;

	/** The Apron server's address (protocol §1), such as `wss://chat.example/ws`. */
	APRON_SERVER: string;
	/** Secret: the bot account's bearer token (protocol §3.2.1). */
	BOT_TOKEN: string;
	/** This Worker's public origin, such as `https://pub-bot.example.workers.dev`. */
	PUBLIC_URL: string;

	BOT_NAME?: string;
	PUBLISH_EMOJI?: string;
	CONFIRM_EMOJI?: string;
	PUBLISH_ROOMS?: string;
	PUBLISH_PRIVATE?: string;
	PUBLISH_ROLES?: string;
	COMMAND_ROLES?: string;

	FEED_TITLE?: string;
	FEED_DESCRIPTION?: string;
	FEED_MAX_ITEMS?: string;
	FEED_ACCESS?: string;
	/** Secret: `name=key` pairs for a private feed. */
	FEED_KEYS?: string;
	ITEM_LINKS?: string;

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
	publicUrl: string;
	webhookUrl: string;
	botName: string;
	publishEmoji: string;
	confirmEmoji: string;
	publishRooms: string[];
	publishPrivate: boolean;
	publishRoles: string[];
	commandRoles: string[];
	/** Absent: the server's title (bot.ts feedTitle). */
	feedTitle?: string;
	feedDescription?: string;
	feedMaxItems: number;
	feedAccess: FeedAccess;
	feedKeys: FeedKey[];
	itemLinks: boolean;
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

export function loadConfig(env: Env): Config {
	const allowInsecure = flag(env.ALLOW_INSECURE, false);
	if (!env.APRON_SERVER) throw new Error("APRON_SERVER is not set");
	if (!env.BOT_TOKEN) throw new Error("BOT_TOKEN is not set");
	if (!env.PUBLIC_URL) throw new Error("PUBLIC_URL is not set");
	const server = env.APRON_SERVER.trim();
	if (!/^wss:\/\//.test(server) && !(allowInsecure && /^ws:\/\//.test(server))) throw new Error("APRON_SERVER must be a wss:// address");
	const publicUrl = env.PUBLIC_URL.trim().replace(/\/+$/, "");
	if (!/^https:\/\//.test(publicUrl) && !(allowInsecure && /^http:\/\//.test(publicUrl))) throw new Error("PUBLIC_URL must be an https:// origin");
	const access = (env.FEED_ACCESS ?? "public").trim().toLowerCase();
	if (access !== "public" && access !== "private") throw new Error("FEED_ACCESS must be public or private");
	const feedKeys = parseFeedKeys(env.FEED_KEYS);
	if (access === "private" && !feedKeys.length) throw new Error("FEED_ACCESS is private, but FEED_KEYS lists no key");
	return {
		server,
		token: env.BOT_TOKEN.trim(),
		publicUrl,
		webhookUrl: `${publicUrl}/apron`,
		botName: env.BOT_NAME?.trim() || DEFAULT_BOT_NAME,
		publishEmoji: env.PUBLISH_EMOJI?.trim() || "📣",
		confirmEmoji: env.CONFIRM_EMOJI?.trim() || "✅",
		publishRooms: list(env.PUBLISH_ROOMS),
		publishPrivate: flag(env.PUBLISH_PRIVATE, false),
		publishRoles: list(env.PUBLISH_ROLES),
		// The same people publish and change feeds, unless COMMAND_ROLES says otherwise.
		commandRoles: env.COMMAND_ROLES?.trim() ? list(env.COMMAND_ROLES) : list(env.PUBLISH_ROLES),
		feedTitle: env.FEED_TITLE?.trim() || undefined,
		feedDescription: env.FEED_DESCRIPTION?.trim() || undefined,
		feedMaxItems: integer(env.FEED_MAX_ITEMS, 50, 1, 500),
		feedAccess: access,
		feedKeys,
		itemLinks: flag(env.ITEM_LINKS, true),
		staticFeeds: parseStaticFeeds(env.FEEDS),
		pollMinMs: integer(env.POLL_MIN_MINUTES, 60, 15, 24 * 60) * 60_000,
		pollMaxMs: integer(env.POLL_MAX_MINUTES, 24 * 60, 60, 7 * 24 * 60) * 60_000,
		postsPerPoll: integer(env.FEED_POSTS_PER_POLL, 5, 1, 20),
		userAgent: env.USER_AGENT?.trim() || DEFAULT_USER_AGENT,
		allowInsecure,
	};
}
