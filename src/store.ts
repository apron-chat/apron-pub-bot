/**
 * The bot's state, in its Durable Object's SQLite storage: one consistent
 * place for its webhook endpoint, its read position, the published items, and
 * the feeds that it follows (recipes/bot.md open question 7: KV is
 * eventually consistent; a Durable Object is not).
 */

/** The part of a Durable Object's `ctx.storage.sql` that the store uses, so tests can stand in SQLite. */
export interface Sql {
	exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] };
}

const SCHEMA = [
	`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS rooms (room_id TEXT PRIMARY KEY, title TEXT, private INTEGER NOT NULL DEFAULT 0, parent_room_id TEXT)`,
	`CREATE TABLE IF NOT EXISTS items (
		message_id TEXT PRIMARY KEY,
		room_id TEXT NOT NULL,
		author_id TEXT NOT NULL,
		author_name TEXT,
		author_avatar TEXT,
		text TEXT NOT NULL,
		format TEXT NOT NULL DEFAULT 'plain',
		embeds TEXT NOT NULL DEFAULT '[]',
		publishers TEXT NOT NULL,
		full_publishers TEXT NOT NULL DEFAULT '[]',
		published_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	)`,
	`CREATE INDEX IF NOT EXISTS items_published ON items (published_at)`,
	`CREATE TABLE IF NOT EXISTS feeds (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		url TEXT NOT NULL,
		room_id TEXT NOT NULL,
		added_by TEXT,
		title TEXT,
		etag TEXT,
		last_modified TEXT,
		next_poll_at INTEGER NOT NULL DEFAULT 0,
		failures INTEGER NOT NULL DEFAULT 0,
		last_error TEXT,
		last_ok_at INTEGER,
		notified_failing INTEGER NOT NULL DEFAULT 0,
		created_at INTEGER NOT NULL,
		UNIQUE (url, room_id)
	)`,
	`CREATE TABLE IF NOT EXISTS feed_seen (feed_id INTEGER NOT NULL, key TEXT NOT NULL, seen_at INTEGER NOT NULL, PRIMARY KEY (feed_id, key))`,
	`CREATE TABLE IF NOT EXISTS handled (message_id TEXT PRIMARY KEY, at INTEGER NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS reconcile (message_id TEXT PRIMARY KEY, at INTEGER NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS room_cursors (room_id TEXT PRIMARY KEY, log_id TEXT NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS reaction_seen (message_id TEXT NOT NULL, user_id TEXT NOT NULL, log_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (message_id, user_id))`,
	`CREATE TABLE IF NOT EXISTS announcements (message_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, announcement_id TEXT NOT NULL, text TEXT NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS proposals (
		message_id TEXT PRIMARY KEY,
		room_id TEXT NOT NULL,
		author_id TEXT NOT NULL,
		proposer_id TEXT NOT NULL,
		publishers TEXT NOT NULL,
		full_publishers TEXT NOT NULL DEFAULT '[]',
		answer TEXT NOT NULL DEFAULT 'pending',
		prompt_id TEXT,
		prompt_tries INTEGER NOT NULL DEFAULT 0,
		post_answer TEXT NOT NULL DEFAULT 'none',
		post_anonymous INTEGER NOT NULL DEFAULT 0,
		created_at INTEGER NOT NULL
	)`,
	`CREATE INDEX IF NOT EXISTS proposals_prompt ON proposals (prompt_id)`,
];

export interface Item {
	message_id: string;
	room_id: string;
	author_id: string;
	author_name: string | null;
	/** The author's avatar, from their current user object when it was last seen: an https URL. Only the bot's page shows it. */
	author_avatar?: string | null;
	text: string;
	format: string;
	embeds: string;
	publishers: string[];
	/** Those of `publishers` who reacted with PUBLISH_EMOJI: with any, the item is the full post; else its first link (LINK_EMOJI). */
	full_publishers: string[];
	published_at: number;
	updated_at: number;
	/** The author asked to be left out (CONSENT's anonymous answer): the feed, page, and announcement show neither them nor where or when they posted it. */
	anonymous?: boolean;
	/** A random id that stands for an anonymous item in public, in place of its message_id; set when it is first saved anonymous. */
	public_id?: string | null;
}

/** The author's answer to a proposal: none yet, yes, no, or yes without their name. */
export type Answer = "pending" | "accepted" | "declined" | "anonymous";

/** What the author's own reactions on their post say: REMOVE_EMOJI is no, a publish emoji yes, else nothing. */
export type PostAnswer = "none" | "yes" | "declined";

/**
 * Someone else's message that people reacted to publish (CONSENT): the bot
 * asked its author in a reply (`prompt_id`), and publishes it only while
 * the author's answer is yes. It holds the publishers, as an item does,
 * whether or not the message is published.
 */
export interface Proposal {
	message_id: string;
	room_id: string;
	author_id: string;
	/** Who reacted first, whom the prompt names. */
	proposer_id: string;
	publishers: string[];
	full_publishers: string[];
	/** The author's answer on the question, from their current reactions there. */
	answer: Answer;
	/** The author's answer on the post itself, from their current reactions there. */
	post_answer: PostAnswer;
	/** Whether the author's current reactions on the post hold ANONYMOUS_EMOJI. */
	post_anonymous: boolean;
	/** The bot's reply that asks the author; null until it is posted. */
	prompt_id: string | null;
	created_at: number;
}

export interface FeedRow {
	id: number;
	url: string;
	room_id: string;
	added_by: string | null;
	title: string | null;
	etag: string | null;
	last_modified: string | null;
	next_poll_at: number;
	failures: number;
	last_error: string | null;
	last_ok_at: number | null;
	notified_failing: number;
	created_at: number;
}

export interface RoomRow {
	room_id: string;
	title: string | null;
	private: boolean;
	parent_room_id: string | null;
}

function itemFrom(row: Record<string, unknown>): Item {
	return { ...(row as unknown as Item), publishers: JSON.parse(String(row.publishers)) as string[], full_publishers: JSON.parse(String(row.full_publishers ?? "[]")) as string[], anonymous: Boolean(row.anonymous) };
}

function proposalFrom(row: Record<string, unknown>): Proposal {
	return {
		message_id: String(row.message_id),
		room_id: String(row.room_id),
		author_id: String(row.author_id),
		proposer_id: String(row.proposer_id),
		publishers: JSON.parse(String(row.publishers)) as string[],
		full_publishers: JSON.parse(String(row.full_publishers ?? "[]")) as string[],
		answer: String(row.answer) as Answer,
		post_answer: String(row.post_answer ?? "none") as PostAnswer,
		post_anonymous: Boolean(row.post_anonymous),
		prompt_id: row.prompt_id === null || row.prompt_id === undefined ? null : String(row.prompt_id),
		created_at: Number(row.created_at),
	};
}

export class Store {
	constructor(private sql: Sql) {
		for (const statement of SCHEMA) sql.exec(statement);
		// Items from before LINK_EMOJI were full posts.
		try {
			sql.exec(`SELECT full_publishers FROM items LIMIT 0`);
		} catch {
			sql.exec(`ALTER TABLE items ADD COLUMN full_publishers TEXT NOT NULL DEFAULT '[]'`);
			sql.exec(`UPDATE items SET full_publishers = publishers`);
		}
		// Items from before the page showed avatars have none.
		try {
			sql.exec(`SELECT author_avatar FROM items LIMIT 0`);
		} catch {
			sql.exec(`ALTER TABLE items ADD COLUMN author_avatar TEXT`);
		}
		// Items from before CONSENT show their author.
		try {
			sql.exec(`SELECT anonymous FROM items LIMIT 0`);
		} catch {
			sql.exec(`ALTER TABLE items ADD COLUMN anonymous INTEGER NOT NULL DEFAULT 0`);
		}
		try {
			sql.exec(`SELECT public_id FROM items LIMIT 0`);
		} catch {
			sql.exec(`ALTER TABLE items ADD COLUMN public_id TEXT`);
		}
		// Archive pages past an anonymous item find it by its public id.
		sql.exec(`CREATE INDEX IF NOT EXISTS items_public ON items (public_id)`);
	}

	get(key: string): string | undefined {
		const row = this.sql.exec(`SELECT value FROM meta WHERE key = ?`, key).toArray()[0];
		return row ? String(row.value) : undefined;
	}

	set(key: string, value: string | undefined): void {
		if (value === undefined) this.sql.exec(`DELETE FROM meta WHERE key = ?`, key);
		else this.sql.exec(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, key, value);
	}

	getJson<T>(key: string): T | undefined {
		const raw = this.get(key);
		return raw === undefined ? undefined : (JSON.parse(raw) as T);
	}

	setJson(key: string, value: unknown): void {
		this.set(key, JSON.stringify(value));
	}

	// Rooms

	room(roomId: string): RoomRow | undefined {
		const row = this.sql.exec(`SELECT * FROM rooms WHERE room_id = ?`, roomId).toArray()[0];
		return row ? { room_id: String(row.room_id), title: (row.title as string | null) ?? null, private: Boolean(row.private), parent_room_id: (row.parent_room_id as string | null) ?? null } : undefined;
	}

	saveRoom(room: { room_id: string; title?: string; private?: boolean; parent_room_id?: string }): void {
		this.sql.exec(
			`INSERT INTO rooms (room_id, title, private, parent_room_id) VALUES (?, ?, ?, ?)
			 ON CONFLICT (room_id) DO UPDATE SET title = excluded.title, private = excluded.private, parent_room_id = excluded.parent_room_id`,
			room.room_id, room.title ?? null, room.private ? 1 : 0, room.parent_room_id ?? null,
		);
	}

	// Published items

	item(messageId: string): Item | undefined {
		const row = this.sql.exec(`SELECT * FROM items WHERE message_id = ?`, messageId).toArray()[0];
		return row ? itemFrom(row) : undefined;
	}

	/** Saves an item; an anonymous one gets its public_id the first time, which it keeps. */
	saveItem(item: Item): void {
		const publicId = item.public_id ?? (item.anonymous ? (this.item(item.message_id)?.public_id ?? crypto.randomUUID()) : null);
		this.sql.exec(
			`INSERT INTO items (message_id, room_id, author_id, author_name, author_avatar, text, format, embeds, publishers, full_publishers, published_at, updated_at, anonymous, public_id)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT (message_id) DO UPDATE SET room_id = excluded.room_id, author_name = excluded.author_name, author_avatar = excluded.author_avatar, text = excluded.text,
			   format = excluded.format, embeds = excluded.embeds, publishers = excluded.publishers, full_publishers = excluded.full_publishers, updated_at = excluded.updated_at, anonymous = excluded.anonymous,
			   public_id = COALESCE(excluded.public_id, items.public_id)`,
			item.message_id, item.room_id, item.author_id, item.author_name, item.author_avatar ?? null, item.text, item.format, item.embeds, JSON.stringify(item.publishers), JSON.stringify(item.full_publishers), item.published_at, item.updated_at, item.anonymous ? 1 : 0, publicId,
		);
	}

	/**
	 * Deletes the oldest items past the newest `keep`, with their proposals (so a
	 * later reaction can't publish them again unasked); returns how many went.
	 * Their announcements' records stay, so deleting a message still takes its
	 * announcement down.
	 */
	pruneItems(keep: number): number {
		const old = this.sql.exec(`SELECT message_id FROM items ORDER BY published_at DESC, rowid DESC LIMIT -1 OFFSET ?`, keep).toArray().map((row) => String(row.message_id));
		for (const messageId of old) {
			this.sql.exec(`DELETE FROM items WHERE message_id = ?`, messageId);
			this.sql.exec(`DELETE FROM proposals WHERE message_id = ?`, messageId);
		}
		return old.length;
	}


	deleteItem(messageId: string): void {
		this.sql.exec(`DELETE FROM items WHERE message_id = ?`, messageId);
	}

	latestItems(limit: number): Item[] {
		return this.sql.exec(`SELECT * FROM items ORDER BY published_at DESC, rowid DESC LIMIT ?`, limit).toArray().map(itemFrom);
	}

	/**
	 * The items after one in the feed's order (newest first): the archive's
	 * next page. `key` is the item's public key (publicKey): a named item's
	 * message_id, or an anonymous item's `a-<public_id>`. Items published in
	 * the same millisecond are ordered by when the bot saved them, never by
	 * message_id, and a key that names no item there (one unpublished since,
	 * or made up) pages on from the millisecond alone: so a cursor can't be
	 * used to guess an anonymous item's message_id.
	 */
	itemsBefore(publishedAt: number, key: string, limit: number): Item[] {
		const anonymous = key.startsWith("a-");
		const at = this.sql
			.exec(`SELECT rowid FROM items WHERE published_at = ? AND ${anonymous ? "public_id = ?" : "anonymous = 0 AND message_id = ?"}`, publishedAt, anonymous ? key.slice(2) : key)
			.toArray()[0];
		const rows = at
			? this.sql.exec(`SELECT * FROM items WHERE published_at < ? OR (published_at = ? AND rowid < ?) ORDER BY published_at DESC, rowid DESC LIMIT ?`, publishedAt, publishedAt, Number(at.rowid), limit)
			: this.sql.exec(`SELECT * FROM items WHERE published_at < ? ORDER BY published_at DESC, rowid DESC LIMIT ?`, publishedAt, limit);
		return rows.toArray().map(itemFrom);
	}

	/** Changes on each publish, edit, and unpublish, for the feed's ETag. */
	feedVersion(): string {
		return this.get("feed_version") ?? "0";
	}

	bumpFeedVersion(now: number): void {
		this.set("feed_version", String(Math.max(now, Number(this.feedVersion()) + 1)));
	}

	// Followed feeds

	feeds(roomId?: string): FeedRow[] {
		const rows = roomId === undefined ? this.sql.exec(`SELECT * FROM feeds ORDER BY id`).toArray() : this.sql.exec(`SELECT * FROM feeds WHERE room_id = ? ORDER BY id`, roomId).toArray();
		return rows as unknown as FeedRow[];
	}

	feed(id: number): FeedRow | undefined {
		return this.sql.exec(`SELECT * FROM feeds WHERE id = ?`, id).toArray()[0] as unknown as FeedRow | undefined;
	}

	findFeed(url: string, roomId: string): FeedRow | undefined {
		return this.sql.exec(`SELECT * FROM feeds WHERE url = ? AND room_id = ?`, url, roomId).toArray()[0] as unknown as FeedRow | undefined;
	}

	addFeed(input: { url: string; room_id: string; added_by: string | null; now: number }): FeedRow {
		this.sql.exec(`INSERT INTO feeds (url, room_id, added_by, created_at, next_poll_at) VALUES (?, ?, ?, ?, 0) ON CONFLICT (url, room_id) DO NOTHING`, input.url, input.room_id, input.added_by, input.now);
		return this.findFeed(input.url, input.room_id)!;
	}

	removeFeed(id: number): void {
		this.sql.exec(`DELETE FROM feed_seen WHERE feed_id = ?`, id);
		this.sql.exec(`DELETE FROM feeds WHERE id = ?`, id);
	}

	updateFeed(id: number, fields: Partial<Omit<FeedRow, "id" | "room_id" | "created_at">>): void {
		const entries = Object.entries(fields).filter(([, value]) => value !== undefined);
		if (!entries.length) return;
		this.sql.exec(`UPDATE feeds SET ${entries.map(([key]) => `${key} = ?`).join(", ")} WHERE id = ?`, ...entries.map(([, value]) => value), id);
	}

	dueFeeds(now: number, limit: number): FeedRow[] {
		return this.sql.exec(`SELECT * FROM feeds WHERE next_poll_at <= ? ORDER BY next_poll_at LIMIT ?`, now, limit).toArray() as unknown as FeedRow[];
	}

	/** The keys of a feed's entries that the bot has seen, or none before its first poll. */
	seenKeys(feedId: number): Set<string> {
		return new Set(this.sql.exec(`SELECT key FROM feed_seen WHERE feed_id = ?`, feedId).toArray().map((row) => String(row.key)));
	}

	markSeen(feedId: number, keys: readonly string[], now: number): void {
		for (const key of keys) this.sql.exec(`INSERT INTO feed_seen (feed_id, key, seen_at) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET seen_at = excluded.seen_at`, feedId, key, now);
	}

	/** Forgets entries that left the feed long ago, so the table stays the size of the feeds. */
	pruneSeen(feedId: number, before: number): void {
		this.sql.exec(`DELETE FROM feed_seen WHERE feed_id = ? AND seen_at < ?`, feedId, before);
	}

	// Commands that the bot already answered, so a catch-up does not answer them again.

	handled(messageId: string): boolean {
		return this.sql.exec(`SELECT 1 FROM handled WHERE message_id = ?`, messageId).toArray().length > 0;
	}

	markHandled(messageId: string, now: number): void {
		this.sql.exec(`INSERT INTO handled (message_id, at) VALUES (?, ?) ON CONFLICT DO NOTHING`, messageId, now);
		this.sql.exec(`DELETE FROM handled WHERE at < ?`, now - 7 * 24 * 3600_000);
	}

	// Messages whose confirming reaction may not match their state, because a frame failed.

	markReconcile(messageId: string, now: number): void {
		this.sql.exec(`INSERT INTO reconcile (message_id, at) VALUES (?, ?) ON CONFLICT DO NOTHING`, messageId, now);
	}

	hasReconcile(): boolean {
		return this.sql.exec(`SELECT 1 FROM reconcile LIMIT 1`).toArray().length > 0;
	}

	takeReconcile(limit: number): string[] {
		const ids = this.sql.exec(`SELECT message_id FROM reconcile ORDER BY at LIMIT ?`, limit).toArray().map((row) => String(row.message_id));
		for (const id of ids) this.sql.exec(`DELETE FROM reconcile WHERE message_id = ?`, id);
		return ids;
	}

	// The newest set of each user's reactions on each message that the bot
	// applied (§4.7: each set replaces that user's): the webhook and history
	// can both bring one, in either order.

	reactionSeen(messageId: string, userId: string): string | undefined {
		const row = this.sql.exec(`SELECT log_id FROM reaction_seen WHERE message_id = ? AND user_id = ?`, messageId, userId).toArray()[0];
		return row ? String(row.log_id) : undefined;
	}

	markReactionSeen(messageId: string, userId: string, logId: string, now: number): void {
		this.sql.exec(`INSERT INTO reaction_seen (message_id, user_id, log_id, at) VALUES (?, ?, ?, ?) ON CONFLICT (message_id, user_id) DO UPDATE SET log_id = excluded.log_id, at = excluded.at`, messageId, userId, logId, now);
		this.sql.exec(`DELETE FROM reaction_seen WHERE at < ?`, now - 30 * 24 * 3600_000);
	}

	// The bot's post in ANNOUNCE_ROOM for each published message.

	announcement(messageId: string): { room_id: string; announcement_id: string; text: string } | undefined {
		const row = this.sql.exec(`SELECT room_id, announcement_id, text FROM announcements WHERE message_id = ?`, messageId).toArray()[0];
		return row ? { room_id: String(row.room_id), announcement_id: String(row.announcement_id), text: String(row.text) } : undefined;
	}

	saveAnnouncement(messageId: string, roomId: string, announcementId: string, text: string): void {
		this.sql.exec(`INSERT INTO announcements (message_id, room_id, announcement_id, text) VALUES (?, ?, ?, ?) ON CONFLICT (message_id) DO UPDATE SET room_id = excluded.room_id, announcement_id = excluded.announcement_id, text = excluded.text`, messageId, roomId, announcementId, text);
	}

	deleteAnnouncement(messageId: string): void {
		this.sql.exec(`DELETE FROM announcements WHERE message_id = ?`, messageId);
	}

	// Proposals that wait for, or follow, their author's answer (CONSENT).

	proposal(messageId: string): Proposal | undefined {
		const row = this.sql.exec(`SELECT * FROM proposals WHERE message_id = ?`, messageId).toArray()[0];
		return row ? proposalFrom(row) : undefined;
	}

	/** The proposal that a message of the bot's asks about. */
	proposalByPrompt(promptId: string): Proposal | undefined {
		const row = this.sql.exec(`SELECT * FROM proposals WHERE prompt_id = ?`, promptId).toArray()[0];
		return row ? proposalFrom(row) : undefined;
	}

	/** Proposals whose prompt is not posted yet, as when posting it failed. */
	unprompted(limit: number): Proposal[] {
		// Fewest tries first, so a few that always fail don't hold up the rest; after 5, it's given up.
		return this.sql.exec(`SELECT * FROM proposals WHERE prompt_id IS NULL AND answer = 'pending' AND post_answer = 'none' AND prompt_tries < 5 ORDER BY prompt_tries, created_at LIMIT ?`, limit).toArray().map(proposalFrom);
	}

	/** Proposals with no answer from their author, on the question or the post, since before `before`, a few at a time. */
	expiredProposals(before: number, limit = 20): Proposal[] {
		return this.sql.exec(`SELECT * FROM proposals WHERE answer = 'pending' AND post_answer = 'none' AND created_at < ? ORDER BY created_at LIMIT ?`, before, limit).toArray().map(proposalFrom);
	}

	saveProposal(proposal: Proposal): void {
		this.sql.exec(
			`INSERT INTO proposals (message_id, room_id, author_id, proposer_id, publishers, full_publishers, answer, post_answer, post_anonymous, prompt_id, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT (message_id) DO UPDATE SET room_id = excluded.room_id, publishers = excluded.publishers, full_publishers = excluded.full_publishers,
			   answer = excluded.answer, post_answer = excluded.post_answer, post_anonymous = excluded.post_anonymous, prompt_id = excluded.prompt_id`,
			proposal.message_id, proposal.room_id, proposal.author_id, proposal.proposer_id, JSON.stringify(proposal.publishers), JSON.stringify(proposal.full_publishers), proposal.answer, proposal.post_answer, proposal.post_anonymous ? 1 : 0, proposal.prompt_id, proposal.created_at,
		);
	}

	/** A question that failed to post: tried again later, after the others. */
	promptFailed(messageId: string): void {
		this.sql.exec(`UPDATE proposals SET prompt_tries = prompt_tries + 1 WHERE message_id = ?`, messageId);
	}

	deleteProposal(messageId: string): void {
		this.sql.exec(`DELETE FROM proposals WHERE message_id = ?`, messageId);
	}

	// Where the bot last read each public room that it has not joined.

	roomCursors(): Map<string, string> {
		return new Map(this.sql.exec(`SELECT room_id, log_id FROM room_cursors`).toArray().map((row) => [String(row.room_id), String(row.log_id)]));
	}

	setRoomCursor(roomId: string, logId: string): void {
		this.sql.exec(`INSERT INTO room_cursors (room_id, log_id) VALUES (?, ?) ON CONFLICT (room_id) DO UPDATE SET log_id = excluded.log_id`, roomId, logId);
	}

	/** Forgets where history was read: every room's cursor, and where each parent's threads were last listed. */
	clearRoomCursors(): void {
		this.sql.exec(`DELETE FROM room_cursors`);
		this.sql.exec(`DELETE FROM meta WHERE key LIKE 'threads_head:%'`);
	}

	deleteRoomCursor(roomId: string): void {
		this.sql.exec(`DELETE FROM room_cursors WHERE room_id = ?`, roomId);
	}
}
