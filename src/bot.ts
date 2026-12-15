/**
 * The Publicist Bot: everything but the Worker's routing and the Durable
 * Object around it (index.ts), so that tests can run it with stand-ins.
 *
 * It follows shazow/apron's recipes/bot.md for a webhook bot:
 *
 * - A scheduled run registers its webhook for mentions and reactions
 *   (`reactions` with ext:push_filters, else `records`; again every 6 hours,
 *   which keeps the endpoint_id) and sets its name. While the webhook brings
 *   reactions from every public room, a run connects only when something is
 *   due; otherwise it also reads `history` from where it last read, for
 *   edits, deletes, and reactions that no call brought.
 * - It checks each call's signature, answers the endpoint verification, and
 *   answers in the response where it can.
 * - A reaction with the publish emoji publishes the message to the feed,
 *   and the bot confirms with its own reaction. When nobody's reactions
 *   hold the emoji any more, the bot takes the message down again.
 * - Someone else's message waits for its author's consent (CONSENT): the
 *   bot asks them in a reply, and their reaction to that reply answers yes,
 *   no, or yes without their name. Only the author's reaction counts.
 * - A mention is a command (commands.ts).
 * - On each run it also polls the feeds that are due (rss/poll.ts), and
 *   posts their new entries in their rooms.
 */

import { ApronError, hasEmoji, type Embed, sameAddress, logIdAfter, nextLogId, type HistoryResult, type Message, type ReactionSet, type Records, type Room, type ServerFrame, type SocketFactory, type User, type WebhookParams } from "./apron.ts";
import { helpText, parseCommand, who, type Command } from "./commands.ts";
import { DEFAULT_BOT_NAME, isPublicOrigin, type Config } from "./config.ts";
import { feedRequest, pollFeed, type PollOutcome } from "./rss/poll.ts";
import { ANONYMOUS_NAME, bodyHtml, isFullItem, messageLink, publicKey, renderFeed, sharedLink, type FeedMeta } from "./rss/render.ts";
import type { FeedEntry } from "./rss/parse.ts";
import { renderPage, type PageOptions } from "./page.ts";
import { Session } from "./session.ts";
import type { Answer, FeedRow, Item, Proposal, Store } from "./store.ts";
import { escapeHtml, escapeMarkdown, htmlToText, redactUrl, safeUrl, shortHash, truncate } from "./text.ts";
import { checkSignature, verificationResponse } from "./webhook.ts";

/**
 * The triggers that the bot asks for, of those that the server offers
 * (protocol §4.9.2): `reactions` where offered, else `records`, which
 * carries reactions too, with every other record of the bot's rooms.
 */
function wantedTriggers(offered: readonly string[]): string[] {
	const triggers = offered.includes("mentions") ? ["mentions"] : [];
	if (offered.includes("reactions")) triggers.push("reactions");
	else if (offered.includes("records")) triggers.push("records");
	return triggers;
}
/** Register again at least this often, to see the webhook's state. */
const REREGISTER_MS = 6 * 3600_000;
/** Refresh the server's signature keys at most this often (recipes/bot.md step 11). */
const KEY_REFRESH_MS = 60_000;
/** History pages that one run reads at most, so one run stays short. */
const HISTORY_PAGES = 10;
const HISTORY_LIMIT = 200;
/**
 * History pages that one run reads at most from public rooms the bot has not
 * joined. With the joined rooms' page, it stays under a server's per-minute
 * history allowance (apron-server-cloudflare's free plan: 10 a minute).
 */
const ROOM_PAGES = 6;
/** Feeds that one run polls at most: a Worker has a few dozen subrequests. */
const FEEDS_PER_RUN = 5;
/** Feeds the bot follows at most. */
const MAX_FEEDS = 50;
/** Consecutive failures after which the bot tells the room once. */
const FAILURES_BEFORE_NOTICE = 8;
/** How long to remember an entry that left a feed. */
const SEEN_RETENTION_MS = 30 * 24 * 3600_000;
/** How long a webhook call may wait for the registration that it verifies. */
const REGISTRATION_WAIT_MS = 10_000;
/** Prompts that one run posts at most again, after posting them failed. */
const PROMPTS_PER_RUN = 5;
/** How long a proposal waits for its author's answer. */
const PROPOSAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface BotDeps {
	config: Config;
	store: Store;
	sockets?: SocketFactory;
	fetcher?: typeof fetch;
	now?: () => number;
	log?: (message: string) => void;
	random?: () => number;
}

interface Context {
	session: Session;
	self: User;
	users: Map<string, User>;
	/** Messages that this batch carries, by message_id: the latest snapshot of each. */
	messages: Map<string, Message>;
	/** Rooms that this batch lists. */
	rooms: Map<string, Room>;
	/**
	 * In a webhook call, the messages that called it (`matches`): only those can
	 * be commands, since a call also carries the messages that reactions are on.
	 * Absent: any message (history).
	 */
	commands?: Set<string>;
}

class Mutex {
	private tail: Promise<unknown> = Promise.resolve();
	run<T>(task: () => Promise<T>): Promise<T> {
		const result = this.tail.then(task, task);
		this.tail = result.catch(() => undefined);
		return result;
	}
}

export class PublicistBot {
	private config: Config;
	private store: Store;
	private now: () => number;
	private log: (message: string) => void;
	private lock = new Mutex();
	private registering?: Promise<void>;

	constructor(private deps: BotDeps) {
		this.config = deps.config;
		this.store = deps.store;
		this.now = deps.now ?? Date.now;
		this.log = deps.log ?? ((message) => console.log(message));
	}

	private session(inResponse: boolean, callToken?: string, responseFrames?: number): Session {
		return new Session({ server: this.config.server, token: this.config.token, callToken, inResponse, responseFrames, sockets: this.deps.sockets, log: this.log, onFailed: (frame) => this.onFrameFailed(frame.method, frame.id) });
	}

	/** A confirming reaction that failed: set it right on the next run. */
	private onFrameFailed(method: string, id: string | undefined): void {
		const match = method === "reactions" && id ? /^(?:pub|unpub|fix)-(\d+)-/.exec(id) : null;
		if (match) this.store.markReconcile(match[1], this.now());
	}

	private get recordsMode(): boolean {
		return (this.store.getJson<string[]>("triggers") ?? []).includes("records");
	}

	// Scheduled runs

	/** One scheduled run: register, catch up, poll the feeds that are due. */
	async tick(): Promise<void> {
		try {
			await this.lock.run(() => this.chatRun());
		} catch (error) {
			// A read limit or a server error: the next run goes on from what was saved, and feeds are polled meanwhile.
			this.log(`run failed: ${error instanceof Error ? error.message : String(error)}`);
		}
		await this.pollFeeds();
	}

	private async chatRun(): Promise<void> {
		// While the webhook brings every reaction and mention, a run connects only when something is due.
		const covered = this.webhookCovers();
		if (covered) this.store.set("history_paused", "1");
		if (covered && !this.maintenanceDue()) return;
		{
			const session = this.session(false);
			try {
				const conn = await session.connection();
				const server = await conn.serverFrame();
				const you = conn.you!;
				this.store.setJson("you", you);
				this.saveKeys(server);
				const name = this.nameToSet(you);
				if (name) {
					const result = await conn.request<{ you?: User }>("me", { name });
					this.store.setJson("you", result?.you ?? { ...you, name });
					// A server may change the name (§1): what was asked is not asked again on that account.
					this.store.set("name_sent", `${you.user_id}\n${name}`);
				}
				await this.register(session, server);
				if (this.webhookCovers()) {
					// Edits and deletes of published posts come with the next reaction on them (any call carries
					// the message's snapshot), so history is not read. Should the webhook stop covering, reading
					// starts over at the newest records rather than at an old position.
					this.store.set("history_paused", "1");
				} else {
					if (this.store.get("history_paused")) {
						this.store.set("checkpoint", undefined);
						this.store.set("rooms_head", undefined);
						this.store.clearRoomCursors();
						this.store.set("history_paused", undefined);
					}
					// The rooms, with where each one's log ends: history is read only where something changed,
					// since a server allows few history requests a day (apron-server-cloudflare's free plan: 1000).
					const listing = await this.listRooms(session);
					const checkpoint = this.store.get("checkpoint");
					const joinedMoved = !listing || checkpoint === undefined || (listing.joined ?? []).some((room) => !room.latest_log_id || logIdAfter(room.latest_log_id, checkpoint));
					// Edits, deletes, commands, and reactions that no call brought, in the joined rooms.
					if (joinedMoved) await this.catchUp(session, you);
					if (listing) await this.watchRooms(session, you, listing);
				}
				// The newest server frame: a server MAY send one after sign-in, with more in it (§3.1).
				this.saveServerInfo(conn.server ?? server);
				this.reconcile(session);
				await this.expireProposals(session);
				await this.promptAgain(session);
				await session.finish();
			} finally {
				session.close();
			}
		}
	}

	/**
	 * Whether the webhook brings everything that the bot acts on: reactions with the publish emojis in
	 * every public room, the answers on its consent prompts, and mentions, under the registration that
	 * this configuration asks for. Otherwise each run reads history.
	 */
	private webhookCovers(): boolean {
		if (this.store.get("webhook_state") !== "on" || !this.store.get("endpoint_id")) return false;
		if (this.store.get("registration_config") !== this.registrationConfig()) return false;
		const triggers = this.store.getJson<string[]>("triggers") ?? [];
		if (!triggers.includes("reactions") || !triggers.includes("mentions")) return false;
		const filter = this.store.getJson<{ reactions?: { all_public_rooms?: boolean; emojis_on_mine?: string[] } } | null>("push_filters");
		// Without a filter, every reaction in the bot's rooms comes, but none from rooms it has not joined.
		if (!filter?.reactions?.all_public_rooms) return false;
		return !this.config.consent || Boolean(filter.reactions.emojis_on_mine?.length);
	}

	/** What a registration depends on in this configuration: a change registers again. */
	private registrationConfig(): string {
		const publicUrl = this.publicUrl();
		return JSON.stringify({
			url: publicUrl ? `${publicUrl}/apron` : null,
			emojis: this.filterEmojis(),
			consent: this.config.consent ? [this.config.acceptEmoji, this.config.declineEmoji] : null,
		});
	}

	/** The emojis whose changes call the webhook, where the server offers ext:push_filters. */
	private filterEmojis(): string[] {
		const { publishEmoji, linkEmoji, anonymousEmoji, removeEmoji } = this.config;
		return [publishEmoji, ...(linkEmoji ? [linkEmoji] : []), anonymousEmoji, removeEmoji];
	}

	/** Whether a run has something to do on the chat server, other than reading history. */
	private maintenanceDue(): boolean {
		if (this.now() - Number(this.store.get("registered_at") ?? 0) >= REREGISTER_MS) return true;
		const you = this.store.getJson<User>("you");
		if (!you) return true;
		const name = this.nameToSet(you);
		if (name && this.store.get("name_sent") !== `${you.user_id}\n${name}`) return true;
		if (this.store.hasReconcile()) return true;
		if (this.config.consent && (this.store.unprompted(1).length || this.store.expiredProposals(this.now() - PROPOSAL_TTL_MS, 1).length)) return true;
		return false;
	}

	/** Every room that the bot can see, joined or not (§4.2.1); undefined where the server cannot list them. */
	private async listRooms(session: Session): Promise<{ joined?: Room[]; not_joined?: Room[] } | undefined> {
		try {
			return await session.request("room_list", { filter: "all" });
		} catch (error) {
			if (!(error instanceof ApronError && error.code === -32601)) this.log(`room_list failed: ${error instanceof Error ? error.message : String(error)}`);
			return undefined;
		}
	}

	/** Sends the confirming reaction again for messages where it may have failed, from the published state. */
	private reconcile(session: Session): void {
		for (const messageId of this.store.takeReconcile(20)) {
			const emojis = this.store.item(messageId) ? [this.config.confirmEmoji] : [];
			session.send({ method: "reactions", id: `fix-${messageId}-${this.now()}`, params: { message_id: messageId, emojis } });
		}
	}

	/**
	 * BOT_NAME when it is set, so the config decides. Without it, the
	 * default name only for an account without one of its own (none, or its
	 * user_id), so a name given in chat stays.
	 */
	private nameToSet(you: User): string | undefined {
		if (this.config.botName) return you.name === this.config.botName ? undefined : this.config.botName;
		return !you.name?.trim() || you.name === you.user_id ? DEFAULT_BOT_NAME : undefined;
	}

	/** What the feed shows of the server, unless FEED_TITLE and FEED_DESCRIPTION say otherwise (§3.1). */
	private saveServerInfo(server: ServerFrame): void {
		this.store.set("server_title", server.title?.trim() || undefined);
		this.store.set("server_description", server.description?.trim() || undefined);
		const avatar = server.avatar && safeUrl(server.avatar);
		this.store.set("server_avatar", avatar?.startsWith("https:") ? avatar : undefined);
	}

	/** PUBLIC_URL, else the origin that the Worker was first visited at. */
	publicUrl(): string | undefined {
		return this.config.publicUrl ?? this.store.get("public_url");
	}

	/**
	 * Without PUBLIC_URL, the first visit to the Worker's page or feed tells
	 * the bot its origin, which it keeps: only hosts routed to the Worker
	 * reach it. The next run registers the webhook there.
	 */
	learnPublicUrl(request: Request): void {
		if (this.publicUrl()) return;
		const origin = new URL(request.url).origin;
		if (!isPublicOrigin(origin, this.config.allowInsecure)) return;
		this.store.set("public_url", origin);
		this.log(`public URL is ${origin}, from the first visit; set PUBLIC_URL to change it`);
	}

	/** FEED_TITLE, else "<server> - Published Feed". */
	feedTitle(): string {
		return this.config.feedTitle ?? `${this.serverName()} - Published Feed`;
	}

	/** The server's title, else its host. */
	serverName(): string {
		const title = this.store.get("server_title");
		if (title) return title;
		try {
			return new URL(this.config.server).host;
		} catch {
			return "Apron";
		}
	}

	/** FEED_DESCRIPTION, else the server's description as plain text, else a sentence with the server's name. */
	feedDescription(): string {
		if (this.config.feedDescription) return this.config.feedDescription;
		const described = this.store.get("server_description");
		const text = described && truncate(htmlToText(bodyHtml(described, "markdown")), 500);
		return text || `Messages picked for publishing on ${this.serverName()}`;
	}

	private saveKeys(server: ServerFrame): void {
		const keys = server.push?.webhook?.signature_keys;
		if (keys?.length) this.store.setJson("signature_keys", keys);
		this.store.set("keys_refreshed_at", String(this.now()));
	}

	private async register(session: Session, server: ServerFrame): Promise<void> {
		const offered = server.push?.webhook;
		if (!offered) {
			this.store.set("webhook_state", "unsupported");
			this.store.setJson("triggers", []);
			return;
		}
		const publicUrl = this.publicUrl();
		if (!publicUrl) {
			// Reading history still sees reactions and commands in the meantime.
			this.log("no webhook yet: set PUBLIC_URL, or open the Worker's URL once so the bot learns it");
			return;
		}
		const webhookUrl = `${publicUrl}/apron`;
		const triggers = wantedTriggers(offered.triggers);
		// With ext:push_filters, only changes to the publish emoji, ANONYMOUS_EMOJI (an author's own
		// toggle) and REMOVE_EMOJI (an author's no on their own post), in every public room too, and to the answers on the bot's own messages (its consent prompts). The server may refuse emojis_on_mine or
		// all_public_rooms, and then each next choice is tried, down to no filter: without emojis_on_mine,
		// answers come with the next run's history instead.
		const filters: (Record<string, unknown> | undefined)[] = [undefined];
		if (triggers.includes("reactions") && server.capabilities?.includes("ext:push_filters")) {
			const emojis = this.filterEmojis();
			const mine = this.config.consent ? { emojis_on_mine: [this.config.acceptEmoji, this.config.declineEmoji, this.config.anonymousEmoji] } : undefined;
			filters.unshift(
				...(mine ? [{ reactions: { emojis, ...mine, all_public_rooms: true } }] : []),
				{ reactions: { emojis, all_public_rooms: true } },
				...(mine ? [{ reactions: { emojis, ...mine } }] : []),
				{ reactions: { emojis } },
			);
		}
		const wanted = JSON.stringify({ triggers, filters: filters[0] ?? null });
		const unchanged = this.store.get("webhook_url") === webhookUrl && this.store.get("registration") === wanted;
		const fresh = this.now() - Number(this.store.get("registered_at") ?? 0) < REREGISTER_MS;
		if (unchanged && fresh && this.store.get("endpoint_id") && this.store.get("webhook_state") === "on") return;
		if (!triggers.length) {
			this.store.set("webhook_state", "unsupported");
			this.store.setJson("triggers", []);
			return;
		}
		let release!: () => void;
		this.registering = new Promise<void>((resolve) => (release = resolve));
		try {
			let result: { endpoint_id?: string; state?: string; reason?: string } | undefined;
			let applied: Record<string, unknown> | undefined;
			for (const [index, filter] of filters.entries()) {
				try {
					result = await session.request("push_register", { kind: "webhook", url: webhookUrl, triggers, mode: "full", ...(filter ? { ext: { push_filters: filter } } : {}) });
					applied = filter;
					break;
				} catch (error) {
					// Only a refusal of the filter (invalid_params, denied) tries the next; a read limit or a failure tries again next run.
					const refused = error instanceof ApronError && (error.code === -32602 || error.code === -32001);
					if (!refused || index === filters.length - 1) throw error;
					this.log(`push filters ${JSON.stringify(filter)} refused: ${error.message}`);
				}
			}
			if (!result) return;
			// Save the endpoint_id before anything else: the verification can come right away.
			if (result.endpoint_id) this.store.set("endpoint_id", result.endpoint_id);
			this.store.set("webhook_url", webhookUrl);
			this.store.set("registration", wanted);
			this.store.setJson("push_filters", applied ?? null);
			this.store.setJson("triggers", triggers);
			this.store.set("webhook_state", result.state ?? "on");
			this.store.set("registered_at", String(this.now()));
			this.store.set("registration_config", this.registrationConfig());
			if (result.reason) this.log(`webhook ${result.state}: ${result.reason}`);
		} finally {
			release();
			this.registering = undefined;
		}
	}

	/**
	 * Reads `history` of every joined room after where the bot last read
	 * (protocol §4.3.5), and applies it. Without a position, it starts at the
	 * newest record, so a new bot does not act on old reactions. Returns
	 * whether it read to the end; one run reads at most HISTORY_PAGES pages.
	 */
	private async catchUp(session: Session, self: User): Promise<boolean> {
		const checkpoint = this.store.get("checkpoint");
		if (checkpoint === undefined) {
			const latest = await session.request<HistoryResult>("history", { limit: 1 });
			this.store.set("checkpoint", latest.latest_log_id ?? "0");
			return true;
		}
		let after = nextLogId(checkpoint);
		for (let page = 0; page < HISTORY_PAGES; page++) {
			let result: HistoryResult;
			try {
				result = await session.request<HistoryResult>("history", { after, limit: HISTORY_LIMIT });
			} catch (error) {
				if (error instanceof ApronError && error.code === -32601) {
					this.log("server does not read history across rooms; reactions reach the bot only through the webhook");
					return true;
				}
				throw error;
			}
			// History before the effective lower bound is gone (§4.3.3): start there.
			if (result.history_log_id && logIdAfter(result.history_log_id, after)) after = result.history_log_id;
			if (!result.last_log_id) {
				this.store.set("checkpoint", logIdAfter(result.latest_log_id, checkpoint) ? result.latest_log_id : checkpoint);
				return true;
			}
			await this.apply(result, { session, self, users: new Map(), messages: new Map(), rooms: new Map() });
			// Send what the page decided before moving past it, so a later failure does not lose it.
			if (!session.inResponse) await session.flush();
			this.store.set("checkpoint", result.last_log_id);
			if (!result.more) return true;
			after = nextLogId(result.last_log_id);
		}
		return false;
	}

	/**
	 * Reads the public rooms that the bot has not joined, each by its room_id,
	 * since `history` without one reads only joined rooms (§4.3), and any
	 * non-private room's log can be read without joining it (§4.3.1). So the
	 * bot sees reactions in every public room without joining them. Only
	 * rooms whose `latest_log_id` moved past where the bot last read them are
	 * read, at most ROOM_PAGES pages a run; the rest wait for the next run.
	 * Unjoined threads are listed only by their parent (§4.2.1), and a listing
	 * counts against a per-minute allowance, so each run lists the threads of
	 * one public top-level room, in turn, and reads those that changed. On a
	 * webhook call this does not run: a call's token reaches only the bot's rooms.
	 */
	private async watchRooms(session: Session, self: User, listing: { joined?: Room[]; not_joined?: Room[] }): Promise<void> {
		const listed = [...(listing.joined ?? []), ...(listing.not_joined ?? [])];
		const saveRooms = (rooms: Room[]) => {
			for (const room of rooms) if (room.title !== undefined || room.private !== undefined || room.parent_room_id) this.store.saveRoom(room);
		};
		saveRooms(listed);
		const wanted = (room: Room) => !room.private && (!this.config.publishRooms.length || this.config.publishRooms.includes(room.parent_room_id ?? room.room_id));
		const joinedIds = new Set((listing.joined ?? []).map((room) => room.room_id));
		// Rooms first seen now start where the last run's listing ended, so a new room's first records are read; on the first run, at their newest.
		const previousHead = this.store.get("rooms_head");
		const cursors = this.store.roomCursors();
		const watched = (listing.not_joined ?? []).filter((room) => !room.parent_room_id && wanted(room));
		const start = new Map<string, string | undefined>(watched.map((room) => [room.room_id, previousHead]));
		let head = previousHead;
		const raise = (rooms: Room[]) => {
			for (const room of rooms) if (room.latest_log_id && (head === undefined || logIdAfter(room.latest_log_id, head))) head = room.latest_log_id;
		};
		raise(listed);

		// This run's turn of threads: those of one public top-level room, joined or not, that the bot has not joined.
		const parents = listed.filter((room) => !room.parent_room_id && wanted(room)).sort((a, b) => (a.room_id < b.room_id ? -1 : 1));
		let threadParent: string | undefined;
		if (parents.length) {
			const turn = Number(this.store.get("thread_turn") ?? 0) % parents.length;
			this.store.set("thread_turn", String((turn + 1) % parents.length));
			threadParent = parents[turn].room_id;
			try {
				const result = await session.request<{ not_joined?: Room[] }>("room_list", { parent_room_id: threadParent, filter: "not_joined" });
				const threads = (result.not_joined ?? []).filter((room) => wanted(room) && !joinedIds.has(room.room_id)).map((room) => ({ ...room, parent_room_id: room.parent_room_id ?? threadParent }));
				saveRooms(threads);
				raise(threads);
				// A thread first seen starts where its parent's threads were last listed.
				const threadsHead = this.store.get(`threads_head:${threadParent}`);
				for (const thread of threads) start.set(thread.room_id, threadsHead);
				watched.push(...threads);
			} catch (error) {
				this.log(`room_list of ${threadParent}'s threads failed: ${error instanceof Error ? error.message : String(error)}`);
				threadParent = undefined;
			}
		}
		const watchedIds = new Set(watched.map((room) => room.room_id));
		// Joined rooms are read with the rest (catchUp). A top-level room gone from the listing is not read, nor
		// a thread gone from its parent's; other threads keep their place until their parent's turn.
		for (const roomId of cursors.keys()) {
			if (watchedIds.has(roomId)) continue;
			const parent = this.store.room(roomId)?.parent_room_id;
			if (joinedIds.has(roomId) || !parent || parent === threadParent) this.store.deleteRoomCursor(roomId);
		}

		// Every room gets its place before any is read, so one that this run does not reach keeps its records for the next.
		for (const room of watched) {
			const cursor = cursors.get(room.room_id) ?? start.get(room.room_id) ?? room.latest_log_id;
			if (cursor !== undefined && !cursors.has(room.room_id)) {
				this.store.setRoomCursor(room.room_id, cursor);
				cursors.set(room.room_id, cursor);
			}
		}
		let pages = 0;
		for (const room of watched) {
			if (pages >= ROOM_PAGES) break;
			let cursor = cursors.get(room.room_id);
			if (cursor === undefined || !room.latest_log_id || !logIdAfter(room.latest_log_id, cursor)) continue;
			try {
				while (pages < ROOM_PAGES) {
					pages++;
					let after = nextLogId(cursor);
					const result = await session.request<HistoryResult>("history", { room_id: room.room_id, after, limit: HISTORY_LIMIT });
					if (result.history_log_id && logIdAfter(result.history_log_id, after)) after = result.history_log_id;
					if (!result.last_log_id) {
						cursor = logIdAfter(result.latest_log_id, cursor) ? result.latest_log_id : cursor;
						this.store.setRoomCursor(room.room_id, cursor);
						break;
					}
					await this.apply(result, { session, self, users: new Map(), messages: new Map(), rooms: new Map([[room.room_id, room]]) });
					await session.flush();
					cursor = result.last_log_id;
					this.store.setRoomCursor(room.room_id, cursor);
					if (!result.more) break;
				}
			} catch (error) {
				// The cursor keeps what was read. A read limit stops this run; a room that failed alone does not stop the others.
				this.log(`reading ${room.room_id} failed: ${error instanceof Error ? error.message : String(error)}`);
				if (isRetryAfter(error)) break;
			}
		}
		if (head !== undefined) {
			this.store.set("rooms_head", head);
			if (threadParent) this.store.set(`threads_head:${threadParent}`, head);
		}
	}

	// Webhook calls

	async handleWebhook(request: Request): Promise<Response> {
		if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
		const body = await request.text();
		let endpointId = this.store.get("endpoint_id");
		if (!endpointId && this.registering) {
			// The verification can come before the push_register result (recipes/bot.md step 9).
			await Promise.race([this.registering, new Promise((resolve) => setTimeout(resolve, REGISTRATION_WAIT_MS))]);
			endpointId = this.store.get("endpoint_id");
		}
		if (!endpointId) return new Response("Not registered yet", { status: 503, headers: { "Retry-After": "10" } });

		const signed = {
			endpointId,
			webhookId: request.headers.get("webhook-id"),
			timestamp: request.headers.get("webhook-timestamp"),
			signature: request.headers.get("webhook-signature"),
			body,
			nowMs: this.now(),
		};
		let check = await checkSignature({ ...signed, keys: this.store.getJson<string[]>("signature_keys") ?? [] });
		if (check === "unknown_key" && this.now() - Number(this.store.get("keys_refreshed_at") ?? 0) > KEY_REFRESH_MS) {
			// The server may have changed its keys: read them again, at most once a minute.
			const session = this.session(false);
			try {
				this.saveKeys(await (await session.connection()).serverFrame());
			} catch (error) {
				this.log(`could not refresh the signature keys: ${error instanceof Error ? error.message : String(error)}`);
			} finally {
				session.close();
			}
			check = await checkSignature({ ...signed, keys: this.store.getJson<string[]>("signature_keys") ?? [] });
		}
		if (check !== "valid") return new Response("Signature does not verify", { status: 401 });

		let frame: { method?: string; params?: WebhookParams };
		try {
			frame = JSON.parse(body);
		} catch {
			return new Response("Body is not JSON", { status: 400 });
		}
		const params = frame.params;
		if (frame.method !== "webhook" || !params || !sameAddress(params.server, this.config.server)) return new Response("Call is not for this bot", { status: 401 });

		const challenge = request.headers.get("webhook-challenge");
		if (challenge !== null) {
			const key = (this.store.getJson<string[]>("signature_keys") ?? [])[0];
			const answer = key ? await verificationResponse(key, endpointId, challenge) : null;
			if (!answer) return new Response("No signature key", { status: 503, headers: { "Retry-After": "10" } });
			return new Response(null, { status: 200, headers: { "webhook-challenge-response": answer } });
		}
		if (params.errors) {
			for (const error of params.errors) {
				this.log(`frame ${error.id ?? "(not a frame)"} failed: ${error.error.code} ${error.error.message}`);
				// The error call does not say the method; only reaction frames have these ids.
				this.onFrameFailed("reactions", error.id);
			}
			return new Response(null, { status: 204 });
		}
		if (params.skipped) this.log(`server skipped ${params.skipped} calls for a limit`);
		// A signed call means that deliveries go: the registration's state is "on" (§4.9.4).
		const state = this.store.get("webhook_state");
		if (state === "verifying" || state === "failing") this.store.set("webhook_state", "on");

		try {
			const text = await this.lock.run(() => this.handleCall(params));
			return new Response(text, { status: 200, headers: { "Content-Type": "application/jsonl" } });
		} catch (error) {
			this.log(`call failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
			return new Response("Try again later", { status: 503, headers: { "Retry-After": "30" } });
		}
	}

	private async handleCall(params: WebhookParams): Promise<string> {
		this.store.setJson("you", params.you);
		const messageCount = params.messages?.length ?? 0;
		const session = this.session(true, params.token, Math.max(2, 2 * messageCount));
		try {
			const context: Context = { session, self: params.you, users: new Map((params.users ?? []).map((user) => [user.user_id, user])), messages: new Map(), rooms: new Map(), commands: new Set((params.matches ?? []).map((match) => match.message_id)) };
			for (const room of [...(params.rooms ?? []), ...(params.joined ?? [])]) context.rooms.set(room.room_id, room);
			let caughtUp = true;
			try {
				if (this.recordsMode) {
					// A call that does not follow on from where the bot last read means that calls were missed (§4.9.4).
					const checkpoint = this.store.get("checkpoint");
					if (checkpoint !== undefined && (params.since === undefined || logIdAfter(params.since, checkpoint))) caughtUp = await this.catchUp(session, params.you);
				}
				await this.apply(params, context);
			} catch (error) {
				// The state already says what was decided: send it before the call fails, as a retry will not decide it again.
				await session.flush().catch(() => undefined);
				throw error;
			}
			// Move past the call only when nothing before it is left to read; the next run reads the rest.
			if (this.recordsMode && caughtUp && params.last_log_id && logIdAfter(params.last_log_id, this.store.get("checkpoint"))) this.store.set("checkpoint", params.last_log_id);
			return await session.finish();
		} finally {
			session.close();
		}
	}

	// Records

	/** Applies records in log order, as any client does (§2.3). */
	private async apply(records: Records, context: Context): Promise<void> {
		for (const room of records.rooms ?? []) {
			context.rooms.set(room.room_id, room);
			if (room.title !== undefined || room.private !== undefined) this.store.saveRoom(room);
		}
		for (const room of context.rooms.values()) if (room.title !== undefined || room.private !== undefined) this.store.saveRoom(room);
		for (const message of records.messages ?? []) {
			if (!message.message_id) continue;
			const kept = context.messages.get(message.message_id);
			if (!kept || logIdAfter(message.log_id, kept.log_id)) context.messages.set(message.message_id, message);
		}
		type Entry = { logId: number; message?: Message; reactions?: ReactionSet };
		const timeline: Entry[] = [
			...(records.messages ?? []).map((message) => ({ logId: Number(message.log_id ?? message.message_id), message })),
			...(records.reactions ?? []).map((reactions) => ({ logId: Number(reactions.log_id), reactions })),
		].sort((a, b) => a.logId - b.logId);
		for (const entry of timeline) {
			if (entry.message) await this.onMessage(entry.message, context);
			else if (entry.reactions) await this.onReactions(entry.reactions, context);
		}
	}

	private async onMessage(message: Message, context: Context): Promise<void> {
		const messageId = message.message_id;
		if (!messageId) return;
		// A deleted message is no longer proposed: its prompt goes too.
		const proposal = message.deleted && logIdAfter(message.log_id, messageId) ? this.store.proposal(messageId) : undefined;
		if (proposal) {
			this.store.deleteProposal(messageId);
			await this.deletePrompt(proposal, context);
		}
		// A deleted question (by a moderator, say) ends a proposal still waiting, and a new publish
		// reaction asks again. An answered one keeps its answer, which the author's reactions on the
		// post can still change.
		const asked = message.deleted ? this.store.proposalByPrompt(messageId) : undefined;
		if (asked) {
			this.log(`the question about ${asked.message_id} was deleted`);
			if (this.decision(asked) === "pending") this.store.deleteProposal(asked.message_id);
			else this.store.saveProposal({ ...asked, prompt_id: null });
		}
		const item = this.store.item(messageId);
		// An item FEED_ARCHIVE_MAX_ITEMS deleted keeps its announcement, until its message is deleted.
		if (!item && message.deleted && logIdAfter(message.log_id, messageId)) await this.retract(messageId, context);
		if (item && logIdAfter(message.log_id, messageId)) {
			if (message.deleted) {
				this.store.deleteItem(messageId);
				this.store.bumpFeedVersion(this.now());
				await this.retract(messageId, context);
			} else if (message.body && this.contentChanged(item, message)) {
				const updated = { ...item, ...this.itemContent(message, context), room_id: message.room_id ?? item.room_id, updated_at: this.now() };
				this.store.saveItem(updated);
				this.store.bumpFeedVersion(this.now());
				await this.announce(updated, context);
			} else if (message.body) {
				// Only the page shows avatars: a new one is saved quietly, without touching the feed or the announcement.
				const avatar = this.authorAvatar(message, context);
				if (avatar !== undefined && avatar !== (item.author_avatar ?? null)) this.store.saveItem({ ...item, author_avatar: avatar });
			}
		}
		// A new message that mentions the bot is a command.
		if (message.deleted || message.log_id !== messageId || !message.body) return;
		if (!message.body.mentions?.includes(context.self.user_id)) return;
		if (context.commands && !context.commands.has(messageId)) return;
		const from = context.users.get(message.from.user_id) ?? message.from;
		if (from.user_id === context.self.user_id || from.roles?.includes("bot")) return;
		if (this.store.handled(messageId)) return;
		this.store.markHandled(messageId, this.now());
		await this.onCommand(message, from, context);
	}

	/** Whether a snapshot of a published message shows anything other than its item: a call carries a reacted message's snapshot, unchanged. The avatar, which only the page shows, is not content. */
	private contentChanged(item: Item, message: Message): boolean {
		const content = this.itemContent(message);
		return content.text !== item.text || content.format !== item.format || content.embeds !== item.embeds || content.author_name !== item.author_name || (message.room_id ?? item.room_id) !== item.room_id;
	}

	/** An item's content from a message; with `context`, also the author's avatar where one is known. */
	private itemContent(message: Message, context?: Context): Pick<Item, "text" | "format" | "embeds" | "author_name" | "author_avatar"> {
		const avatar = context ? this.authorAvatar(message, context) : undefined;
		return {
			text: message.body?.text ?? "",
			format: message.body?.format === "markdown" ? "markdown" : "plain",
			embeds: JSON.stringify((message.body?.embeds ?? []).map(({ kind, title, url, og }) => ({ kind, title, url, og }))),
			author_name: message.from.name ?? null,
			// Unknown: left out, so the item keeps the one it has.
			...(avatar !== undefined ? { author_avatar: avatar } : {}),
		};
	}

	/**
	 * The author's avatar for the bot's page, https only (as the server's), or
	 * null where they have none; undefined where no object here says. A
	 * message's recorded `from` leaves `avatar` out (§3.3.1); a webhook call's
	 * `users` and `room_list` members carry the current one.
	 */
	private authorAvatar(message: Message, context: Context): string | null | undefined {
		const raw = context.users.get(message.from.user_id)?.avatar ?? message.from.avatar;
		if (raw === undefined) return undefined;
		const url = safeUrl(raw);
		return url?.startsWith("https:") ? url : null;
	}

	/** The author's current object, from the call or from the room's members, for their avatar; best effort. */
	private async lookUpAuthor(message: Message, roomId: string, context: Context): Promise<void> {
		if (context.users.has(message.from.user_id) || message.from.avatar !== undefined) return;
		try {
			const result = await context.session.request<{ users?: User[] }>("room_list", { room_id: roomId, members: true, user_id: message.from.user_id });
			const user = result.users?.find((entry) => entry.user_id === message.from.user_id);
			if (user) context.users.set(user.user_id, user);
		} catch (error) {
			this.log(`room_list members ${roomId} for an avatar failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	private async onReactions(set: ReactionSet, context: Context): Promise<void> {
		for (const { from, emojis } of set.reactions) {
			if (from.user_id === context.self.user_id) continue;
			// A set no newer than one already applied for this user on this message: history after a webhook call, or a retried call.
			const seen = this.store.reactionSeen(set.message_id, from.user_id);
			if (seen !== undefined && !logIdAfter(set.log_id, seen)) continue;
			await this.applyReaction(set, from, emojis, context);
			this.store.markReactionSeen(set.message_id, from.user_id, set.log_id, this.now());
		}
	}

	private async applyReaction(set: ReactionSet, from: User, emojis: string[], context: Context): Promise<void> {
		// A reaction to the bot's question about a proposal: the author's answer.
		const asked = this.store.proposalByPrompt(set.message_id);
		if (asked) {
			await this.onAnswer(asked, set, from, emojis, context);
			return;
		}
		// PUBLISH_EMOJI asks for the full post, LINK_EMOJI for its first link; the full post wins.
		const full = hasEmoji(emojis, this.config.publishEmoji);
		const wants = full || (this.config.linkEmoji !== undefined && hasEmoji(emojis, this.config.linkEmoji));
		// A proposal holds its publishers, published or not.
		const proposal = this.store.proposal(set.message_id);
		if (proposal) {
			await this.onProposalReaction(proposal, set, from, emojis, wants, full, context);
			return;
		}
		const item = this.store.item(set.message_id);
		if (!item) {
			if (wants) await this.publish(set, from, emojis, full, context);
			return;
		}
		const listed = item.publishers.includes(from.user_id);
		if (from.user_id === item.author_id) {
			// The author's REMOVE_EMOJI on their own post takes it out, whoever wants it. It's kept as their no, in a
			// proposal without a question, which their own publish reaction (without the no) takes back.
			if (hasEmoji(emojis, this.config.removeEmoji)) {
				this.log(`${from.user_id} declined their own ${set.message_id}`);
				const others = item.publishers.filter((id) => id !== from.user_id);
				this.store.saveProposal({ message_id: item.message_id, room_id: item.room_id, author_id: item.author_id, proposer_id: others[0] ?? from.user_id, publishers: others, full_publishers: item.full_publishers.filter((id) => id !== from.user_id), answer: "pending", post_answer: "declined", post_anonymous: this.wantsAnonymous(emojis), prompt_id: null, created_at: this.now() });
				await this.unpublish(set.message_id, set.log_id, context);
				return;
			}
			// Taking their own publish reaction off takes it out too; someone else's next one asks them first.
			if (listed && !wants) {
				await this.unpublish(set.message_id, set.log_id, context);
				return;
			}
			// Here only the author's own reactions make it anonymous: their current ones say whether it is.
			if (!wants) {
				if (this.wantsAnonymous(emojis) !== Boolean(item.anonymous)) await this.updateItem(item, { ...item, anonymous: this.wantsAnonymous(emojis) }, context);
				return;
			}
		}
		if (wants) {
			// Only people who may publish keep a message published; others' reactions are ignored.
			if (!listed && !(await this.hasRole(this.config.publishRoles, from, set.room_id, context))) return;
			const others = item.full_publishers.filter((id) => id !== from.user_id);
			// The author's own reactions say whether it is anonymous: with ANONYMOUS_EMOJI among them, it is.
			const anonymous = from.user_id === item.author_id ? this.wantsAnonymous(emojis) : item.anonymous;
			await this.updateItem(item, { ...item, publishers: listed ? item.publishers : [...item.publishers, from.user_id], full_publishers: full ? [...others, from.user_id] : others, anonymous }, context);
		} else if (listed) {
			const publishers = item.publishers.filter((id) => id !== from.user_id);
			if (publishers.length) {
				await this.updateItem(item, { ...item, publishers, full_publishers: item.full_publishers.filter((id) => id !== from.user_id) }, context);
				return;
			}
			await this.unpublish(set.message_id, set.log_id, context);
		}
	}

	/** Takes a message out of the feed, takes the confirming reaction off, and deletes its announcement. */
	private async unpublish(messageId: string, logId: string | undefined, context: Context): Promise<void> {
		this.store.deleteItem(messageId);
		this.store.bumpFeedVersion(this.now());
		context.session.send({ method: "reactions", id: `unpub-${messageId}-${logId ?? this.now()}`, params: { message_id: messageId, emojis: [] } });
		await this.retract(messageId, context);
	}

	// Consent (CONSENT)

	/** A publisher's reaction to a proposed message: as for an item, its publishers change, and the proposal settles. */
	private async onProposalReaction(proposal: Proposal, set: ReactionSet, from: User, emojis: string[], wants: boolean, full: boolean, context: Context): Promise<void> {
		const listed = proposal.publishers.includes(from.user_id);
		const others = proposal.full_publishers.filter((id) => id !== from.user_id);
		if (from.user_id === proposal.author_id) {
			// The author's reactions on their own post are an answer too, kept apart from the one on the question.
			const declined = hasEmoji(emojis, this.config.removeEmoji);
			const publishes = wants && !declined;
			const may = publishes && (listed || (await this.hasRole(this.config.publishRoles, from, set.room_id, context)));
			await this.settle({
				...proposal,
				post_answer: declined ? "declined" : wants ? "yes" : "none",
				post_anonymous: this.wantsAnonymous(emojis),
				publishers: may ? (listed ? proposal.publishers : [...proposal.publishers, from.user_id]) : proposal.publishers.filter((id) => id !== from.user_id),
				full_publishers: may && full ? [...others, from.user_id] : others,
			}, set.log_id, context);
			return;
		}
		if (wants) {
			if (!listed && !(await this.hasRole(this.config.publishRoles, from, set.room_id, context))) return;
			await this.settle({ ...proposal, publishers: listed ? proposal.publishers : [...proposal.publishers, from.user_id], full_publishers: full ? [...others, from.user_id] : others }, set.log_id, context);
		} else if (listed) {
			await this.settle({ ...proposal, publishers: proposal.publishers.filter((id) => id !== from.user_id), full_publishers: others }, set.log_id, context);
		}
	}

	/**
	 * The author's decision, from their current answers on the question and on
	 * the post: a no on either wins; else a yes on either publishes, without
	 * their name where 🥷 is among either. Without CONSENT, no answer is a yes.
	 */
	private decision(proposal: Proposal): Answer {
		if (proposal.answer === "declined" || proposal.post_answer === "declined") return "declined";
		const yes = proposal.answer === "accepted" || proposal.answer === "anonymous" || proposal.post_answer === "yes" || !this.config.consent;
		if (!yes) return "pending";
		return proposal.answer === "anonymous" || proposal.post_anonymous ? "anonymous" : "accepted";
	}

	/** Whether an author's own reactions on their message ask to publish it without their name. */
	private wantsAnonymous(emojis: readonly string[]): boolean {
		return hasEmoji(emojis, this.config.anonymousEmoji);
	}

	/** The author's reaction set on the bot's question: their answer. Anyone else's is not an answer. */
	private async onAnswer(proposal: Proposal, set: ReactionSet, from: User, emojis: string[], context: Context): Promise<void> {
		if (from.user_id !== proposal.author_id) return;
		// No wins over yes, and yes without the name over yes, so the more careful answer holds when the set has several.
		const answer: Answer = hasEmoji(emojis, this.config.declineEmoji) ? "declined"
			: hasEmoji(emojis, this.config.anonymousEmoji) ? "anonymous"
			: hasEmoji(emojis, this.config.acceptEmoji) ? "accepted"
			: "pending";
		if (answer === proposal.answer) return;
		this.log(`${proposal.author_id} answered ${answer} for ${proposal.message_id}`);
		await this.settle({ ...proposal, answer }, set.log_id, context);
	}

	/**
	 * Saves a proposal and brings the feed in line with it: published while
	 * someone wants it and the author said yes (or reacted to publish it
	 * themselves), else not. Without publishers it is withdrawn, and its
	 * question deleted.
	 */
	private async settle(proposal: Proposal, logId: string, context: Context): Promise<void> {
		const item = this.store.item(proposal.message_id);
		const answer = this.decision(proposal);
		if (!proposal.publishers.length && answer !== "declined") {
			this.store.deleteProposal(proposal.message_id);
			if (item) await this.unpublish(proposal.message_id, logId, context);
			await this.deletePrompt(proposal, context);
			return;
		}
		// A no is kept, with its question, even with no one left who wants the post: asking for it
		// again neither asks the author again nor publishes it, until they change their answer.
		this.store.saveProposal(proposal);
		if (answer !== "accepted" && answer !== "anonymous") {
			if (item) await this.unpublish(proposal.message_id, logId, context);
			return;
		}
		const anonymous = answer === "anonymous";
		if (item) {
			await this.updateItem(item, { ...item, publishers: proposal.publishers, full_publishers: proposal.full_publishers, anonymous }, context);
			return;
		}
		// The room may have changed since the proposal: private now, or no longer in PUBLISH_ROOMS.
		const refusal = await this.roomRefusal(proposal.room_id, context);
		if (refusal) {
			this.log(`not publishing ${proposal.message_id}: ${refusal}`);
			return;
		}
		const message = context.messages.get(proposal.message_id) ?? (await this.readMessage(proposal.room_id, proposal.message_id, logId, context));
		if (!message || message.deleted || !message.body) {
			this.log(`not publishing ${proposal.message_id}: message not found`);
			return;
		}
		const { text, embeds } = this.itemContent(message);
		if (!proposal.full_publishers.length && !sharedLink(text, JSON.parse(embeds) as Embed[])) {
			this.log(`not publishing ${proposal.message_id}: no link to share`);
			return;
		}
		await this.createItem(message, proposal.room_id, proposal.publishers, proposal.full_publishers, anonymous, logId, context);
	}

	/** Asks a message's author whether the bot may publish it, in a reply that mentions them. */
	private async propose(message: Message, roomId: string, from: User, full: boolean, context: Context): Promise<void> {
		const proposal: Proposal = {
			message_id: message.message_id!,
			room_id: roomId,
			author_id: message.from.user_id,
			proposer_id: from.user_id,
			publishers: [from.user_id],
			full_publishers: full ? [from.user_id] : [],
			answer: "pending",
			post_answer: "none",
			post_anonymous: false,
			prompt_id: null,
			created_at: this.now(),
		};
		this.store.saveProposal(proposal);
		this.log(`asking ${proposal.author_id} to publish ${proposal.message_id}, for ${from.user_id}`);
		await this.withOwnSession(context, (session) => this.postPrompt(proposal, session), "consent prompt");
	}

	/** The question, as a reply to the proposed message. The prompt_id is saved once it is posted. */
	private async postPrompt(proposal: Proposal, session: Session): Promise<void> {
		const where = this.config.announceRoom ? `via #${this.config.announceRoom}` : `to ${escapeMarkdown(this.feedTitle())}`;
		const text = `@${proposal.author_id} Your post was proposed for publishing ${where} by @${proposal.proposer_id}. React with ${this.config.acceptEmoji} to accept, ${this.config.declineEmoji} to decline, ${this.config.anonymousEmoji} to post the content anonymously.`;
		const server = await (await session.connection()).serverFrame();
		const result = await session.request<{ message_id?: string }>("message", {
			room_id: proposal.room_id,
			reply_to: { message_id: proposal.message_id },
			body: { text, format: "markdown", mentions: [proposal.author_id] },
			// The answers as reactions to tap, offered to the author only (ext:suggest_reactions). The text lists them too, for clients without it.
			// They stay after an answer, as the author can change it until the question is deleted.
			...(server.capabilities?.includes("ext") ? { ext: { suggest_reactions: this.answerSuggestions() } } : {}),
		});
		if (!result.message_id) throw new Error("the server gave the question no message_id");
		if (!this.store.proposal(proposal.message_id)) {
			await session.request("message", { message_id: result.message_id, room_id: proposal.room_id, deleted: true });
			return;
		}
		this.store.saveProposal({ ...this.store.proposal(proposal.message_id)!, prompt_id: result.message_id });
	}

	/** The consent question's answers, for ext:suggest_reactions: shown only to the users it mentions (the author), each with what it does. */
	private answerSuggestions(): { emojis: string[]; scope: "mentioned"; labels: Record<string, string> } {
		const { acceptEmoji, declineEmoji, anonymousEmoji } = this.config;
		return {
			emojis: [acceptEmoji, declineEmoji, anonymousEmoji],
			scope: "mentioned",
			labels: { [acceptEmoji]: "Publish", [declineEmoji]: "Don't publish", [anonymousEmoji]: "Publish without my name" },
		};
	}

	/** Posts the questions that failed to post before, a few a run. */
	private async promptAgain(session: Session): Promise<void> {
		if (!this.config.consent) return;
		for (const proposal of this.store.unprompted(PROMPTS_PER_RUN)) {
			try {
				await this.postPrompt(proposal, session);
			} catch (error) {
				this.log(`asking ${proposal.author_id} about ${proposal.message_id} failed: ${error instanceof Error ? error.message : String(error)}`);
				this.store.promptFailed(proposal.message_id);
				if (isRetryAfter(error)) return;
			}
		}
	}

	/** Proposals with no answer after PROPOSAL_TTL_MS end, and their questions go. */
	private async expireProposals(session: Session): Promise<void> {
		for (const proposal of this.store.expiredProposals(this.now() - PROPOSAL_TTL_MS)) {
			try {
				// The question goes first: a failed delete keeps the proposal, for the next run.
				if (proposal.prompt_id) await session.request("message", { message_id: proposal.prompt_id, room_id: proposal.room_id, deleted: true });
			} catch (error) {
				this.log(`deleting the question about ${proposal.message_id} failed: ${error instanceof Error ? error.message : String(error)}`);
				if (isRetryAfter(error)) return;
				// invalid_params: the question is gone already (deleted by someone, unseen without history).
				if (!(error instanceof ApronError && error.code === -32602)) continue;
			}
			this.log(`no answer about ${proposal.message_id} in 7 days: the proposal ends`);
			this.store.deleteProposal(proposal.message_id);
		}
	}

	/** Deletes the bot's question about a proposal that is withdrawn. */
	private async deletePrompt(proposal: Proposal, context: Context): Promise<void> {
		if (!proposal.prompt_id) return;
		const promptId = proposal.prompt_id;
		await this.withOwnSession(context, (session) => session.request("message", { message_id: promptId, room_id: proposal.room_id, deleted: true }), "deleting a consent prompt");
	}

	/** Saves a published item's publishers; when that turns it from a link into the full post or back, or changes whether it is anonymous, the feed and announcement follow. */
	private async updateItem(before: Item, after: Item, context: Context): Promise<void> {
		this.store.saveItem(after);
		if (isFullItem(before) === isFullItem(after) && Boolean(before.anonymous) === Boolean(after.anonymous)) return;
		this.store.bumpFeedVersion(this.now());
		if (Boolean(before.anonymous) !== Boolean(after.anonymous)) {
			// An edit would keep the earlier version in the room's log: the announcement is posted anew.
			await this.retract(after.message_id, context);
			if (this.store.announcement(after.message_id)) return;
		}
		await this.announce(after, context);
	}

	private async publish(set: ReactionSet, from: User, emojis: string[], full: boolean, context: Context): Promise<void> {
		const roomId = set.room_id;
		const refusal = await this.publishRefusal(roomId, from, context);
		if (refusal) {
			this.log(`not publishing ${set.message_id} for ${from.user_id}: ${refusal}`);
			return;
		}
		const message = context.messages.get(set.message_id) ?? (await this.readMessage(roomId, set.message_id, set.log_id, context));
		if (!message || message.deleted || !message.body) {
			this.log(`not publishing ${set.message_id}: message not found`);
			return;
		}
		if (message.from.user_id === context.self.user_id) {
			this.log(`not publishing ${set.message_id}: the bot's own message`);
			return;
		}
		const { text, embeds } = this.itemContent(message);
		if (!full && !sharedLink(text, JSON.parse(embeds) as Embed[])) {
			this.log(`not publishing ${set.message_id}: no link to share`);
			return;
		}
		// Someone else's message waits for its author's yes, unless the author is a bot, which cannot answer.
		const author = message.from.user_id;
		if (this.config.consent && author !== from.user_id && !(await this.isBot(message.from, message.room_id ?? roomId, context))) {
			await this.propose(message, message.room_id ?? roomId, from, full, context);
			return;
		}
		// The author's own ANONYMOUS_EMOJI next to their publish reaction: published without their name.
		await this.createItem(message, message.room_id ?? roomId, [from.user_id], full ? [from.user_id] : [], author === from.user_id && this.wantsAnonymous(emojis), set.log_id, context);
	}

	/** Publishes a message: saves its item, confirms with the bot's reaction, and announces it. */
	private async createItem(message: Message, roomId: string, publishers: string[], fullPublishers: string[], anonymous: boolean, logId: string, context: Context): Promise<void> {
		const messageId = message.message_id!;
		await this.lookUpAuthor(message, roomId, context);
		const content = this.itemContent(message, context);
		const now = this.now();
		const item: Item = {
			message_id: messageId,
			room_id: roomId,
			author_id: message.from.user_id,
			...content,
			publishers,
			full_publishers: fullPublishers,
			published_at: now,
			updated_at: now,
			anonymous,
		};
		this.store.saveItem(item);
		// FEED_ARCHIVE_MAX_ITEMS: the oldest items past it go. Their messages keep the bot's reaction and announcement, as chat history.
		const pruned = this.config.archiveMaxItems ? this.store.pruneItems(this.config.archiveMaxItems) : 0;
		if (pruned) this.log(`FEED_ARCHIVE_MAX_ITEMS: deleted the ${pruned} oldest items`);
		this.store.bumpFeedVersion(now);
		context.session.send({ method: "reactions", id: `pub-${messageId}-${logId}`, params: { message_id: messageId, emojis: [this.config.confirmEmoji] } });
		await this.announce(item, context);
	}

	// ANNOUNCE_ROOM

	/**
	 * Posts a published message in ANNOUNCE_ROOM, as a followed feed's entry
	 * would look, or edits that post when what it shows changed. Not for a
	 * message in that room itself. A failure is logged: the feed has the item.
	 */
	private async announce(item: Item, context: Context): Promise<void> {
		const roomId = this.config.announceRoom;
		if (!roomId || item.room_id === roomId) return;
		const room = await this.roomInfo(item.room_id, context);
		const publicUrl = this.publicUrl();
		// Anonymous: no name, and no link to the post, which shows it.
		const links = this.config.itemLinks && !item.anonymous;
		const author = item.anonymous ? ANONYMOUS_NAME : item.author_name ?? item.author_id;
		const roomTitle = room?.title ?? item.room_id;
		const permalink = links ? messageLink(this.config.server, item.room_id, item.message_id) : undefined;
		// An anonymous item says nothing of where its post is either.
		const source = item.anonymous ? { author_name: author } : { author_id: item.author_id, author_name: author, room_title: roomTitle, room_id: item.room_id, message_id: item.message_id, ...(links ? { server: this.config.server } : {}) };
		const shared = isFullItem(item) ? undefined : sharedLink(item.text, JSON.parse(item.embeds) as Embed[]);
		const entry: FeedEntry = isFullItem(item)
			? { key: item.message_id, link: permalink, apron: { ...source, text: item.text, format: item.format } }
			: { key: item.message_id, title: shared?.title ?? shared?.url ?? (item.anonymous ? `Shared by ${author}` : `${author} in ${roomTitle}`), link: shared?.url ?? permalink, summary: shared?.description, author, apron: source };
		const text = formatEntry(entry, this.feedTitle(), this.config.feedAccess === "public" && publicUrl ? `${publicUrl}/feed.xml` : undefined);
		const existing = this.store.announcement(item.message_id);
		if (existing?.text === text) return;
		await this.withOwnSession(context, async (session) => {
			if (existing) {
				await session.request("message", { message_id: existing.announcement_id, room_id: existing.room_id, body: { text, format: "markdown" } });
				this.store.saveAnnouncement(item.message_id, existing.room_id, existing.announcement_id, text);
				return;
			}
			const result = await session.request<{ message_id?: string }>("message", { room_id: roomId, body: { text, format: "markdown" } });
			if (result.message_id) this.store.saveAnnouncement(item.message_id, roomId, result.message_id, text);
		});
	}

	/** Deletes the announcement of a message that is no longer published. */
	private async retract(messageId: string, context: Context): Promise<void> {
		const existing = this.store.announcement(messageId);
		if (!existing) return;
		await this.withOwnSession(context, async (session) => {
			await session.request("message", { message_id: existing.announcement_id, room_id: existing.room_id, deleted: true });
			// Forgotten only once it is gone: a failed delete is tried again if the message is published and taken down again.
			this.store.deleteAnnouncement(messageId);
		});
	}

	/**
	 * Runs a task with the bot's own token: a webhook call's token reaches only
	 * the bot's rooms and the call's (recipes/bot.md step 13), and ANNOUNCE_ROOM
	 * may be neither. Posting needs no join.
	 */
	private async withOwnSession(context: Context, task: (session: Session) => Promise<unknown>, what = "announcement"): Promise<void> {
		const session = context.session.inResponse ? this.session(false) : context.session;
		try {
			await task(session);
		} catch (error) {
			this.log(`${what} failed: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			if (session !== context.session) session.close();
		}
	}

	/** Why a user may not publish from a room, or undefined when they may. */
	private async publishRefusal(roomId: string, from: User, context: Context): Promise<string | undefined> {
		const refusal = await this.roomRefusal(roomId, context);
		if (refusal) return refusal;
		if (!(await this.hasRole(this.config.publishRoles, from, roomId, context))) return "user has none of PUBLISH_ROLES";
		return undefined;
	}

	/** Why nobody may publish from a room, or undefined when its messages may be published. */
	private async roomRefusal(roomId: string, context: Context): Promise<string | undefined> {
		const room = await this.roomInfo(roomId, context);
		const parent = room?.parent_room_id ? await this.roomInfo(room.parent_room_id, context) : undefined;
		if (this.config.publishRooms.length && !this.config.publishRooms.includes(roomId) && !(room?.parent_room_id && this.config.publishRooms.includes(room.parent_room_id))) return "room is not in PUBLISH_ROOMS";
		if (!this.config.publishPrivate && (room?.private || parent?.private)) return "room is private";
		if (!this.config.publishPrivate && !room) return "room is unknown, so it may be private";
		return undefined;
	}

	private async roomInfo(roomId: string, context: Context): Promise<{ private: boolean; parent_room_id?: string | null; title?: string | null } | undefined> {
		const known = context.rooms.get(roomId);
		if (known && known.private !== undefined) return { private: Boolean(known.private), parent_room_id: known.parent_room_id, title: known.title };
		const stored = this.store.room(roomId);
		if (stored) return stored;
		try {
			const result = await context.session.request<{ joined?: Room[]; not_joined?: Room[] }>("room_list", { room_id: roomId });
			const room = [...(result.joined ?? []), ...(result.not_joined ?? [])].find((entry) => entry.room_id === roomId);
			if (!room) return undefined;
			this.store.saveRoom(room);
			context.rooms.set(roomId, room);
			return { private: Boolean(room.private), parent_room_id: room.parent_room_id, title: room.title };
		} catch (error) {
			// A read limit is not an answer: the record is applied again later, not refused for good.
			if (isRetryAfter(error)) throw error;
			this.log(`room_list ${roomId} failed: ${error instanceof Error ? error.message : String(error)}`);
			return undefined;
		}
	}

	/**
	 * Whether a user passes a role list (config.ts parseRoles): one of its
	 * roles, if it lists any, and none of its `!role`s. `!guest` also keeps
	 * out a guest's user_id. Bots never pass. The user's current roles are
	 * read only where the list needs them: `!guest` and `!bot` alone do not.
	 */
	private async hasRole(roles: readonly string[], from: User, roomId: string, context: Context): Promise<boolean> {
		const allowed = roles.filter((role) => !role.startsWith("!"));
		const denied = roles.filter((role) => role.startsWith("!")).map((role) => role.slice(1));
		if (denied.includes("guest") && /^guest_\d+$/.test(from.user_id)) return false;
		// Only `!guest` reads no roles. Without roles to go by, a list that needs them keeps the person out.
		const needsRoles = allowed.length > 0 || denied.some((role) => role !== "guest");
		const user = needsRoles ? await this.lookUpUser(from, roomId, context) : context.users.get(from.user_id) ?? from;
		if (!user) return false;
		const userRoles = user.roles ?? [];
		if (userRoles.includes("bot")) return false;
		if (denied.some((role) => userRoles.includes(role))) return false;
		return !allowed.length || allowed.some((role) => userRoles.includes(role));
	}

	/** Whether a user is a bot, by their current object's roles. */
	private async isBot(from: User, roomId: string, context: Context): Promise<boolean> {
		return ((await this.currentUser(from, roomId, context)).roles ?? []).includes("bot");
	}

	/** A user's current object, with their roles: from the call, else the room's members; the recorded one where neither has it. */
	private async currentUser(from: User, roomId: string, context: Context): Promise<User> {
		return (await this.lookUpUser(from, roomId, context)) ?? from;
	}

	/** A user's current object from the call or the room's members; undefined where neither has it. */
	private async lookUpUser(from: User, roomId: string, context: Context): Promise<User | undefined> {
		const known = context.users.get(from.user_id);
		if (known) return known;
		// Recorded objects may leave roles out (§3.3.1): read the member's current object.
		try {
			const result = await context.session.request<{ users?: User[] }>("room_list", { room_id: roomId, members: true, user_id: from.user_id });
			const user = result.users?.find((entry) => entry.user_id === from.user_id);
			if (user) {
				context.users.set(user.user_id, user);
				return user;
			}
		} catch (error) {
			if (isRetryAfter(error)) throw error;
			this.log(`room_list members ${roomId} failed: ${error instanceof Error ? error.message : String(error)}`);
		}
		return undefined;
	}

	/**
	 * A message's newest snapshot up to `before`: the room's log from the
	 * message's creation (§4.3.1), which a server may compact to the last
	 * snapshot of each message (§4.3.4). Reads a few pages at most.
	 */
	private async readMessage(roomId: string, messageId: string, before: string, context: Context): Promise<Message | undefined> {
		let found: Message | undefined;
		let after = messageId;
		for (let page = 0; page < 5; page++) {
			const result = await context.session.request<HistoryResult>("history", { room_id: roomId, after, before, limit: HISTORY_LIMIT });
			for (const message of result.messages ?? []) {
				if (message.message_id === messageId && (!found || !logIdAfter(found.log_id, message.log_id))) found = message;
			}
			if (!result.more || !result.last_log_id) break;
			after = nextLogId(result.last_log_id);
		}
		return found;
	}

	/** Whether a user can see a room: a member of it, as the server lists it to the bot. */
	private async isMember(roomId: string, userId: string, context: Context): Promise<boolean> {
		try {
			const result = await context.session.request<{ joined?: Room[]; not_joined?: Room[]; users?: User[] }>("room_list", { room_id: roomId, members: true, user_id: userId });
			const room = [...(result.joined ?? []), ...(result.not_joined ?? [])].find((entry) => entry.room_id === roomId) as (Room & { members?: User[] }) | undefined;
			return Boolean(room && ((room.members ?? []).some((member) => member.user_id === userId) || (result.users ?? []).some((user) => user.user_id === userId)));
		} catch (error) {
			this.log(`room_list ${roomId} failed: ${error instanceof Error ? error.message : String(error)}`);
			return false;
		}
	}

	// Commands

	private async onCommand(message: Message, from: User, context: Context): Promise<void> {
		const command = parseCommand(message.body?.text ?? "", context.self.user_id);
		if (command.kind === "none") return;
		const roomId = message.room_id ?? "";
		let reply: string;
		try {
			reply = await this.runCommand(command, roomId, from, context);
		} catch (error) {
			this.log(`command failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
			reply = "Something went wrong. Try again later.";
		}
		context.session.send({
			method: "message",
			id: `a-${message.message_id}`,
			params: { room_id: message.room_id, reply_to: { message_id: message.message_id }, body: { text: reply, format: "markdown" } },
		});
	}

	private async runCommand(command: Exclude<Command, { kind: "none" }>, roomId: string, from: User, context: Context): Promise<string> {
		if (command.kind === "help") {
			const publicUrl = this.publicUrl();
			return helpText({
				botId: context.self.user_id,
				publishEmoji: this.config.publishEmoji,
				linkEmoji: this.config.linkEmoji,
				confirmEmoji: this.config.confirmEmoji,
				consent: this.config.consent ? { accept: this.config.acceptEmoji, decline: this.config.declineEmoji, anonymous: this.config.anonymousEmoji } : undefined,
				removeEmoji: this.config.removeEmoji,
				publishRoles: this.config.publishRoles,
				commandRoles: this.config.commandRoles,
				feedUrl: this.config.feedAccess === "public" && publicUrl ? `${publicUrl}/feed.xml` : undefined,
				itemLinks: this.config.itemLinks,
				// Inside the announce room, its own messages are not announced again.
				announceRoom: this.config.announceRoom === roomId ? undefined : this.config.announceRoom,
				publishesHere: !(await this.roomRefusal(roomId, context)),
			});
		}
		if (command.kind === "published") {
			if (this.config.feedAccess === "private") return "My feed is private. Its owner gives each reader a key of their own.";
			const publicUrl = this.publicUrl();
			return publicUrl ? `My feed: ${publicUrl}/feed.xml` : "My feed has no address yet: open my Worker's URL once, or set PUBLIC_URL.";
		}
		const target = command.roomId ?? roomId;
		// Another room only for people in it, so nobody posts into or lists a room that they cannot see.
		if (target !== roomId && !(await this.isMember(target, from.user_id, context))) return `You can only manage the feeds of rooms that you are in, and #${target} is not one of them.`;
		if (command.kind === "feed_list") {
			const feeds = this.store.feeds(target);
			if (!feeds.length) return `I post no feeds in #${target}.`;
			return [`Feeds that I post in #${target}:`, ...feeds.map((feed, index) => `${index + 1}. ${this.describeFeed(feed)}`)].join("\n");
		}
		if (!(await this.hasRole(this.config.commandRoles, from, roomId, context))) return `You can't change my feeds: that's for ${who(this.config.commandRoles)}.`;
		if (command.kind === "feed_remove") {
			const feeds = this.store.feeds(target);
			const index = /^\d+$/.test(command.target) ? Number(command.target) - 1 : -1;
			const feed = feeds[index] ?? feeds.find((entry) => entry.url === command.target || redactUrl(entry.url) === redactUrl(command.target));
			if (!feed) return `I post no such feed in #${target}. \`feed list\` shows them.`;
			if (feed.added_by === "config") return "That feed is in my configuration (FEEDS); its owner removes it there.";
			this.store.removeFeed(feed.id);
			return `I stopped posting ${this.describeFeed(feed)} in #${target}.`;
		}
		// feed_add
		try {
			feedRequest(command.url, this.config.allowInsecure);
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
		if (this.isOwnFeed(command.url)) return "That is my own feed. To post what I publish in a room, my owner sets ANNOUNCE_ROOM.";
		const existing = this.store.findFeed(command.url, target);
		if (existing) return `I already post ${this.describeFeed(existing)} in #${target}.`;
		if (this.store.feeds().length >= MAX_FEEDS) return `I already follow ${MAX_FEEDS} feeds, my limit.`;
		const feed = this.store.addFeed({ url: command.url, room_id: target, added_by: from.user_id, now: this.now() });
		let outcome: PollOutcome;
		try {
			outcome = await this.pollOne(feed, { quiet: true });
		} catch (error) {
			this.store.removeFeed(feed.id);
			throw error;
		}
		if (outcome.kind === "failed" || outcome.kind === "gone") {
			this.store.removeFeed(feed.id);
			return `I could not read that feed: ${outcome.kind === "gone" ? "HTTP 410, it is gone" : outcome.error}.`;
		}
		const saved = this.store.feed(feed.id) ?? this.store.findFeed(outcome.url, target) ?? feed;
		const count = outcome.kind === "updated" ? outcome.feed.entries.length : 0;
		return `I follow ${this.describeFeed(saved)} now (${count} ${count === 1 ? "entry" : "entries"} so far), and post its new entries in #${target}. I check it at most every ${Math.round(this.config.pollMinMs / 60_000)} minutes.`;
	}

	private describeFeed(feed: FeedRow): string {
		const name = feed.title ? `**${escapeMarkdown(feed.title)}** (${redactUrl(feed.url)})` : redactUrl(feed.url);
		return feed.failures ? `${name}, failing: ${feed.last_error ?? "unknown error"}` : name;
	}

	// Feeds that the bot follows

	/** Whether a URL is this bot's own feed, which ANNOUNCE_ROOM posts at once instead. */
	private isOwnFeed(url: string): boolean {
		const publicUrl = this.publicUrl();
		try {
			return !!publicUrl && new URL(url).origin === new URL(publicUrl).origin;
		} catch {
			return false;
		}
	}

	private syncStaticFeeds(): void {
		const configured = new Set(this.config.staticFeeds.filter((feed) => !this.isOwnFeed(feed.url)).map((feed) => `${feed.room_id}\n${feed.url}`));
		for (const feed of this.store.feeds()) if (feed.added_by === "config" && !configured.has(`${feed.room_id}\n${feed.url}`)) this.store.removeFeed(feed.id);
		for (const feed of this.config.staticFeeds) if (!this.isOwnFeed(feed.url) && !this.store.findFeed(feed.url, feed.room_id)) this.store.addFeed({ ...feed, added_by: "config", now: this.now() });
	}

	async pollFeeds(): Promise<void> {
		this.syncStaticFeeds();
		const due = this.store.dueFeeds(this.now(), FEEDS_PER_RUN);
		if (!due.length) return;
		const session = this.session(false);
		try {
			for (const feed of due) {
				try {
					await this.pollOne(feed, { session });
				} catch (error) {
					this.log(`feed ${feed.id} failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
				}
			}
			await session.finish();
		} finally {
			session.close();
		}
	}

	/**
	 * Polls one feed and records the outcome. With `quiet`, as on its first
	 * poll, it marks every entry seen and posts nothing.
	 */
	private async pollOne(feed: FeedRow, options: { session?: Session; quiet?: boolean }): Promise<PollOutcome> {
		const now = this.now();
		const outcome = await pollFeed(feed, {
			userAgent: this.config.userAgent,
			minMs: this.config.pollMinMs,
			maxMs: this.config.pollMaxMs,
			allowInsecure: this.config.allowInsecure,
			now,
			fetcher: this.deps.fetcher,
			random: this.deps.random,
		});
		const post = (text: string, id: string) => options.session?.send({ method: "message", id, params: { room_id: feed.room_id, body: { text, format: "markdown" } } });
		// Removed while it was fetched: forget the outcome.
		if (!this.store.feed(feed.id)) return outcome;
		if (outcome.kind !== "gone" && outcome.url !== feed.url) {
			const duplicate = this.store.findFeed(outcome.url, feed.room_id);
			if (feed.added_by === "config") {
				// FEEDS is matched by its URL: keep it, and tell the owner to update the configuration.
				this.log(`FEEDS: ${redactUrl(feed.url)} moved permanently to ${redactUrl(outcome.url)}; update the configuration`);
				outcome.url = feed.url;
			} else if (duplicate && duplicate.id !== feed.id) {
				// It moved to a feed that this room already follows: keep that one.
				this.store.removeFeed(feed.id);
				return outcome;
			}
		}
		switch (outcome.kind) {
			case "gone":
				this.store.removeFeed(feed.id);
				post(`${this.describeFeed(feed)} is gone (HTTP 410), so I stopped following it.`, `rss-gone-${feed.id}`);
				return outcome;
			case "failed": {
				const failures = feed.failures + 1;
				this.store.updateFeed(feed.id, { url: outcome.url, failures, last_error: outcome.error, next_poll_at: outcome.nextPollAt });
				if (failures >= FAILURES_BEFORE_NOTICE && !feed.notified_failing) {
					this.store.updateFeed(feed.id, { notified_failing: 1 });
					const since = feed.last_ok_at ? ` since ${new Date(feed.last_ok_at).toISOString().slice(0, 10)}` : "";
					post(`I could not read ${this.describeFeed({ ...feed, failures: 0 })}${since}: ${outcome.error}. I keep trying, less often.`, `rss-failing-${feed.id}-${failures}`);
				}
				return outcome;
			}
			case "not_modified":
				this.store.updateFeed(feed.id, { url: outcome.url, failures: 0, last_error: null, notified_failing: 0, last_ok_at: now, next_poll_at: outcome.nextPollAt, etag: outcome.etag, last_modified: outcome.lastModified });
				return outcome;
			case "updated": {
				this.store.updateFeed(feed.id, {
					url: outcome.url,
					title: outcome.feed.title ?? feed.title,
					// Replace the validators after every 200, also with none.
					etag: outcome.etag,
					last_modified: outcome.lastModified,
					failures: 0,
					last_error: null,
					notified_failing: 0,
					last_ok_at: now,
					next_poll_at: outcome.nextPollAt,
				});
				const seen = this.store.seenKeys(feed.id);
				const first = feed.last_ok_at === null && seen.size === 0;
				const fresh = outcome.feed.entries.filter((entry) => !seen.has(entry.key));
				this.store.markSeen(feed.id, outcome.feed.entries.map((entry) => entry.key), now);
				this.store.pruneSeen(feed.id, now - SEEN_RETENTION_MS);
				if (first || options.quiet || !fresh.length) return outcome;
				// Oldest first; entries without a date keep the feed's order, newest at the top.
				const ordered = fresh.map((entry, index) => ({ entry, index })).sort((a, b) => (a.entry.publishedMs ?? -a.index) - (b.entry.publishedMs ?? -b.index) || b.index - a.index).map(({ entry }) => entry);
				const shown = ordered.slice(-this.config.postsPerPoll);
				const skipped = ordered.length - shown.length;
				const feedName = outcome.feed.title ?? feed.title ?? redactUrl(feed.url);
				if (skipped > 0) post(`${skipped} more ${skipped === 1 ? "entry" : "entries"} in **${escapeMarkdown(feedName)}** came at once; here are the latest ${shown.length}.`, `rss-${feed.id}-skip-${await shortHash(ordered[0].key)}`);
				for (const entry of shown) post(formatEntry(entry, feedName, outcome.feed.link), `rss-${feed.id}-${await shortHash(entry.key)}`);
				return outcome;
			}
		}
	}

	// The bot's own feed

	/** `origin`: the request's, where the bot does not know its own yet. */
	feedMeta(origin: string): FeedMeta {
		const base = this.publicUrl() ?? origin;
		return {
			title: this.feedTitle(),
			description: this.feedDescription(),
			link: `${base}/`,
			selfUrl: `${base}/feed.xml`,
			image: this.store.get("server_avatar"),
			server: this.config.server,
			guidPrefix: `${base}/#`,
			itemLinks: this.config.itemLinks,
			roomIds: this.config.roomIds,
			ttlMinutes: 30,
			generator: this.config.userAgent,
		};
	}

	/**
	 * A page's `before`: `<published_at>-<key>` of the last item of the page
	 * before it, where the key is its public one (publicKey), so a page of an
	 * anonymous item does not show its message_id. Null when absent or not one.
	 */
	private pageCursor(url: URL): { publishedAt: number; key: string; raw: string } | null {
		const raw = url.searchParams.get("before") ?? "";
		const match = /^(\d+)-(\d+|a-[0-9a-f-]{36})$/.exec(raw);
		return match ? { publishedAt: Number(match[1]), key: match[2], raw } : null;
	}

	/** Whether a request may read the feed: always when it is public, else with one of FEED_KEYS. */
	feedReader(request: Request): string | undefined {
		if (this.config.feedAccess === "public") return "public";
		const url = new URL(request.url);
		const candidates: string[] = [];
		const query = url.searchParams.get("key");
		if (query) candidates.push(query);
		const auth = request.headers.get("authorization");
		if (auth?.startsWith("Basic ")) {
			try {
				const decoded = atob(auth.slice(6).trim());
				candidates.push(decoded.slice(decoded.indexOf(":") + 1));
			} catch {
				// Not base64.
			}
		}
		for (const candidate of candidates) for (const key of this.config.feedKeys) if (constantTimeEqual(candidate, key.key)) return key.name;
		return undefined;
	}

	async serveFeed(request: Request): Promise<Response> {
		if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
		const reader = this.feedReader(request);
		const isPrivate = this.config.feedAccess === "private";
		if (!reader) return new Response("This feed needs a key", { status: 401, headers: { "WWW-Authenticate": `Basic realm="${this.feedTitle().replace(/[^\x20-\x7e]|["\\]/g, "").trim() || "Feed"}", charset="UTF-8"`, "Cache-Control": "no-store" } });
		this.learnPublicUrl(request);
		const url = new URL(request.url);
		const meta = this.feedMeta(url.origin);
		// The feed shows the newest FEED_MAX_ITEMS; /archive.xml pages back through every item kept (RFC 5005 paged feed).
		const archive = url.pathname === "/archive.xml";
		const cursor = archive ? this.pageCursor(url) : null;
		if (archive && url.searchParams.has("before") && !cursor) return new Response("before must be a page's cursor", { status: 400 });
		const size = this.config.feedMaxItems;
		const page = cursor ? this.store.itemsBefore(cursor.publishedAt, cursor.key, size + 1) : this.store.latestItems(size + 1);
		const items = page.slice(0, size);
		// A key given in the query goes on to the next page, which needs it as well.
		const key = url.searchParams.get("key");
		const pageUrl = (before?: string) => {
			const target = new URL(`${meta.link.replace(/\/$/, "")}${before === undefined ? "/feed.xml" : "/archive.xml"}`);
			if (before !== undefined) target.searchParams.set("before", before);
			if (key) target.searchParams.set("key", key);
			return target.toString();
		};
		const last = items.at(-1);
		if (page.length > size && last) meta.nextUrl = pageUrl(`${last.published_at}-${publicKey(last)}`);
		if (archive) {
			meta.firstUrl = pageUrl();
			meta.selfUrl = `${meta.link.replace(/\/$/, "")}/archive.xml${cursor ? `?before=${encodeURIComponent(cursor.raw)}` : ""}`;
		}
		const version = this.store.feedVersion();
		const etag = `"${version}-${(await shortHash(JSON.stringify(meta))).slice(0, 8)}"`;
		const lastModified = new Date(Number(version) || 0).toUTCString();
		const headers: Record<string, string> = {
			"Content-Type": "application/rss+xml; charset=utf-8",
			ETag: etag,
			"Last-Modified": lastModified,
			"Cache-Control": isPrivate ? "private, max-age=300" : "public, max-age=300",
			"Access-Control-Allow-Origin": isPrivate ? "null" : "*",
		};
		if (isPrivate) {
			headers["X-Robots-Tag"] = "noindex, nofollow";
			headers["Referrer-Policy"] = "no-referrer";
			headers.Vary = "Authorization";
		}
		const inm = request.headers.get("if-none-match");
		const ims = request.headers.get("if-modified-since");
		if (inm ? inm.split(",").some((tag) => tag.trim().replace(/^W\//, "") === etag) : ims !== null && Date.parse(ims) >= Date.parse(lastModified)) {
			return new Response(null, { status: 304, headers });
		}
		const body = renderFeed(meta, items, (roomId) => this.store.room(roomId));
		return new Response(request.method === "HEAD" ? null : body, { status: 200, headers });
	}

	/** The page at `/`: what the feed is, and its items, newest first; `?before=` pages back as /archive.xml does. */
	serveIndex(request: Request): Response {
		if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
		this.learnPublicUrl(request);
		const url = new URL(request.url);
		const meta = this.feedMeta(url.origin);
		const base = meta.link.replace(/\/$/, "");
		// A private feed's items only with a key; the page itself says what the feed is.
		const reader = this.feedReader(request);
		const cursor = this.pageCursor(url);
		if (url.searchParams.has("before") && !cursor) return new Response("before must be a page's cursor", { status: 400 });
		const size = this.config.feedMaxItems;
		const page = !reader ? [] : cursor ? this.store.itemsBefore(cursor.publishedAt, cursor.key, size + 1) : this.store.latestItems(size + 1);
		const items = page.slice(0, size);
		const key = url.searchParams.get("key");
		const pageUrl = (before?: string, withKey = true) => {
			const target = new URL(`${base}/`);
			if (before !== undefined) target.searchParams.set("before", before);
			if (key && withKey) target.searchParams.set("key", key);
			return target.toString();
		};
		const last = items.at(-1);
		return this.pageResponse(request, {
			meta,
			items,
			pageUrl: pageUrl(cursor ? url.searchParams.get("before")! : undefined, false),
			olderUrl: page.length > size && last ? pageUrl(`${last.published_at}-${publicKey(last)}`) : undefined,
			newestUrl: cursor ? pageUrl() : undefined,
		});
	}

	/** The server's avatar, for readers and browsers that ask for `/favicon.ico` without reading the page. */
	serveFavicon(): Response {
		const image = this.store.get("server_avatar");
		// An hour, so a new avatar shows within it; a 404, before the server's first frame, five minutes.
		if (!image) return new Response("Not found", { status: 404, headers: { "Cache-Control": "public, max-age=300" } });
		return new Response(null, { status: 302, headers: { Location: image, "Cache-Control": "public, max-age=3600" } });
	}

	private pageResponse(request: Request, options: Pick<PageOptions, "meta" | "items" | "pageUrl" | "olderUrl" | "newestUrl">): Response {
		const isPublic = this.config.feedAccess === "public";
		const base = options.meta.link.replace(/\/$/, "");
		const html = renderPage({
			...options,
			rooms: (roomId) => this.store.room(roomId),
			serverTitle: this.store.get("server_title"),
			serverWebUrl: webUrl(this.config.server),
			botName: this.store.getJson<User>("you")?.name || this.config.botName || DEFAULT_BOT_NAME,
			feedUrl: isPublic ? `${base}/feed.xml` : undefined,
		});
		const headers: Record<string, string> = {
			"Content-Type": "text/html; charset=utf-8",
			// Chat text is shown here: no script, and nothing loaded but images and the page's own style.
			"Content-Security-Policy": "default-src 'none'; img-src https: data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
			"X-Content-Type-Options": "nosniff",
			"Cache-Control": isPublic ? "public, max-age=60" : "private, no-store",
		};
		if (!isPublic) {
			headers["X-Robots-Tag"] = "noindex, nofollow";
			headers["Referrer-Policy"] = "no-referrer";
		}
		return new Response(request.method === "HEAD" ? null : html, { headers });
	}
}

/** Where people open an Apron server in a browser: its address with https (or http for ws). */
export function webUrl(server: string): string | undefined {
	try {
		const url = new URL(server);
		if (url.protocol !== "wss:" && url.protocol !== "ws:") return undefined;
		return `${url.protocol === "wss:" ? "https:" : "http:"}//${url.host}/`;
	} catch {
		return undefined;
	}
}


/** Whether a request was refused for a rate limit (`retry_after`, §1.3), to try again later. */
function isRetryAfter(error: unknown): boolean {
	return error instanceof ApronError && error.code === -32002;
}

/** A feed entry as a chat message. Entries from another Publicist Bot show their author and room. */
export function formatEntry(entry: FeedEntry, feedName: string, rawFeedLink?: string): string {
	const feedLink = rawFeedLink && markdownUrl(rawFeedLink);
	entry = { ...entry, link: entry.link && markdownUrl(entry.link) };
	const source = feedLink ? `[${escapeMarkdown(feedName)}](${feedLink})` : `**${escapeMarkdown(feedName)}**`;
	const apron = entry.apron;
	// The original post, for any client (link.apron.chat), where the feed names its server.
	const original = apron?.server && apron.room_id && apron.message_id ? markdownUrl(messageLink(apron.server, apron.room_id, apron.message_id)) : undefined;
	// A full Apron post: quoted, with its author and room.
	if (apron?.text) {
		const who = escapeMarkdown(apron.author_name ?? apron.author_id ?? entry.author ?? "Someone");
		const where = apron.room_title ? ` in *${escapeMarkdown(apron.room_title)}*` : "";
		const target = original ?? entry.link;
		const link = target ? ` ([original post](${target}))` : "";
		const quoted = truncate(apron.text, 1500)
			.split("\n")
			.map((line) => `> ${apron.format === "markdown" ? line : escapeMarkdown(line)}`)
			.join("\n");
		return `**${who}**${where}, via ${source}${link}:\n${quoted}`;
	}
	const title = entry.title ? escapeMarkdown(entry.title) : "New entry";
	const lines = [entry.link ? `**[${title}](${entry.link})**` : `**${title}**`];
	// A shared link of an Apron post (LINK_EMOJI): its feed's "Shared by" line is said below instead.
	const summary = apron?.author_id ? entry.summary?.replace(/\s*Shared by .*$/, "") : entry.summary;
	if (summary && summary !== entry.title) lines.push(escapeMarkdown(truncate(summary, 300)));
	const where = apron?.room_title ? ` in *${escapeMarkdown(apron.room_title)}*` : "";
	const originalLink = original ? ` · [original post](${original})` : "";
	const by = entry.author ? `, ${apron ? "shared by " : ""}${escapeMarkdown(entry.author)}${where}` : "";
	lines.push(`— ${source}${by}${originalLink}`);
	return lines.join("\n");
}

/** A URL that stays one link destination in CommonMark: the characters that end or nest one percent-encoded. */
export function markdownUrl(url: string): string {
	return url.replace(/[()[\]<>\s"'`\\]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
}

function constantTimeEqual(a: string, b: string): boolean {
	const left = new TextEncoder().encode(a);
	const right = new TextEncoder().encode(b);
	let difference = left.length ^ right.length;
	for (let index = 0; index < Math.max(left.length, right.length); index++) difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
	return difference === 0;
}
