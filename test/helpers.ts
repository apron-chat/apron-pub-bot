/** Stand-ins for the tests: SQLite storage, a small Apron server, and a webhook signer. */

import { DatabaseSync } from "node:sqlite";
import type { Message, ReactionSet, Room, SocketFactory, SocketLike, User } from "../src/apron.ts";
import { loadConfig, type Config, type Env } from "../src/config.ts";
import { Store, type Sql } from "../src/store.ts";
import { base64Encode, verificationResponse } from "../src/webhook.ts";

export function memorySql(): Sql {
	const db = new DatabaseSync(":memory:");
	return {
		exec(query, ...bindings) {
			const statement = db.prepare(query);
			const reads = /^\s*(SELECT|WITH|PRAGMA)/i.test(query);
			const rows = reads ? (statement.all(...(bindings as never[])) as Record<string, unknown>[]) : (statement.run(...(bindings as never[])), []);
			return { toArray: () => rows.map((row) => ({ ...row })) };
		},
	};
}

export function memoryStore(): Store {
	return new Store(memorySql());
}

export function testConfig(overrides: Partial<Env> = {}): Config {
	return loadConfig({
		BOT: undefined as never,
		APRON_SERVER: "wss://chat.test/ws",
		BOT_TOKEN: "bot-token",
		PUBLIC_URL: "https://bot.test",
		// On by default: the tests of consent turn it on, and the rest publish at once.
		CONSENT: "off",
		...overrides,
	});
}

export interface Signer {
	publicText: string;
	sign(endpointId: string, webhookId: string, timestamp: number, body: string): Promise<string>;
}

export async function newSigner(): Promise<Signer> {
	const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
	const raw = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
	return {
		publicText: `whpk_${base64Encode(raw)}`,
		async sign(endpointId, webhookId, timestamp, body) {
			const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${endpointId}.${webhookId}.${timestamp}.${body}`));
			return `v2a,${base64Encode(new Uint8Array(await crypto.subtle.sign("Ed25519", pair.privateKey, digest)))}`;
		},
	};
}

type Sent = { method: string; id?: string; params: any; user: string };

/**
 * A tiny Apron server, enough for the bot: auth, me, room_list, history,
 * message, reactions, push_register. Frames that the bot sends are in `sent`.
 */
export class FakeApron {
	logId = 1_700_000_000_000;
	users = new Map<string, User>();
	tokens = new Map<string, string>();
	rooms = new Map<string, Room & { members: Set<string> }>();
	messages = new Map<string, Message>();
	records: ({ kind: "message"; record: Message } | { kind: "reactions"; record: ReactionSet })[] = [];
	reactionSets = new Map<string, Map<string, string[]>>();
	sent: Sent[] = [];
	connections = 0;
	triggers = ["mentions", "replies", "private", "joined", "records"];
	endpointId = "wh_test1";
	pushRegistrations: any[] = [];
	historyAcrossRooms = true;
	roomListings = 0;
	title: string | undefined = "Test Chat";
	capabilities = ["rooms", "history", "reactions"];
	/** Refuse ext.push_filters.reactions.all_public_rooms, as a server's policy may. */
	denyAllPublicRooms = false;
	/** Refuse ext.push_filters.reactions.emojis_on_mine, as a server from before it does. */
	denyEmojisOnMine = false;
	/** The state that push_register answers. */
	pushState = "verifying";
	description: string | undefined;
	avatar: string | undefined;

	constructor(public signer: Signer) {
		this.addUser({ user_id: "pub", name: "pub", roles: ["bot"] }, "bot-token");
		this.addUser({ user_id: "alice", name: "Alice", roles: ["admin"] }, "alice-token");
		this.addUser({ user_id: "bob", name: "Bob" }, "bob-token");
		this.addRoom({ room_id: "general", title: "General" }, ["pub", "alice", "bob"]);
		this.addRoom({ room_id: "secret", title: "Secret", private: true }, ["pub", "alice"]);
	}

	addUser(user: User, token: string): void {
		this.users.set(user.user_id, user);
		this.tokens.set(token, user.user_id);
	}

	addRoom(room: Room, members: string[]): void {
		this.rooms.set(room.room_id, { ...room, latest_log_id: this.nextLog(), members: new Set(members) });
	}

	nextLog(): string {
		return String(++this.logId);
	}

	post(userId: string, roomId: string, body: Message["body"], replyTo?: string): Message {
		const id = this.nextLog();
		// A recorded object: user_id and name only, as servers send it (§3.3.1).
		const user = this.users.get(userId)!;
		const message: Message = { message_id: id, log_id: id, room_id: roomId, from: { user_id: user.user_id, name: user.name }, body, ...(replyTo ? { reply_to: { message_id: replyTo } } : {}) };
		this.messages.set(id, message);
		this.records.push({ kind: "message", record: message });
		return message;
	}

	edit(messageId: string, change: Partial<Message>): Message {
		const message = { ...this.messages.get(messageId)!, ...change, log_id: this.nextLog() };
		this.messages.set(messageId, message);
		this.records.push({ kind: "message", record: message });
		return message;
	}

	react(userId: string, messageId: string, emojis: string[]): ReactionSet {
		const message = this.messages.get(messageId)!;
		const sets = this.reactionSets.get(messageId) ?? new Map();
		sets.set(userId, emojis);
		this.reactionSets.set(messageId, sets);
		const record: ReactionSet = { log_id: this.nextLog(), message_id: messageId, room_id: message.room_id!, reactions: [{ from: { user_id: userId, name: this.users.get(userId)?.name }, emojis }] };
		this.records.push({ kind: "reactions", record });
		return record;
	}

	/** The room as listed: its latest_log_id is its newest record's. */
	roomRecord(room: Room & { members?: Set<string> }): Room {
		const { members: _members, ...rest } = room;
		const latest = this.records.filter(({ record }) => record.room_id === room.room_id).at(-1)?.record.log_id;
		return { ...rest, latest_log_id: latest ?? room.latest_log_id };
	}

	/** A signed webhook call to the bot, as a Request. */
	async call(params: Record<string, unknown>, options: { webhookId?: string; timestamp?: number; challenge?: string; endpointId?: string } = {}): Promise<Request> {
		const body = JSON.stringify({ method: "webhook", params: { server: "wss://chat.test/ws", you: this.users.get("pub"), ...params } });
		const webhookId = options.webhookId ?? `msg_${this.logId}`;
		const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			"webhook-id": webhookId,
			"webhook-timestamp": String(timestamp),
			"webhook-signature": await this.signer.sign(options.endpointId ?? this.endpointId, webhookId, timestamp, body),
		};
		if (options.challenge) headers["webhook-challenge"] = options.challenge;
		return new Request("https://bot.test/apron", { method: "POST", headers, body });
	}

	/** A full call that carries records, as the server would send it after `records` match. */
	async recordsCall(records: { messages?: Message[]; reactions?: ReactionSet[] }, extra: Record<string, unknown> = {}): Promise<Request> {
		const logIds = [...(records.messages ?? []).map((m) => m.log_id!), ...(records.reactions ?? []).map((r) => r.log_id)].map(Number);
		const rooms = new Set([...(records.messages ?? []).map((m) => m.room_id!), ...(records.reactions ?? []).map((r) => r.room_id)]);
		return this.call({
			attempt: 1,
			first_log_id: String(Math.min(...logIds)),
			last_log_id: String(Math.max(...logIds)),
			matches: (records.messages ?? []).map((m) => ({ message_id: m.message_id, triggers: ["records"] })),
			rooms: [...rooms].map((id) => this.roomRecord(this.rooms.get(id)!)),
			users: [...this.users.values()].filter((user) => user.user_id !== "pub"),
			...records,
			...extra,
		});
	}

	async challengeAnswer(challenge: string): Promise<string | null> {
		return verificationResponse(this.signer.publicText, this.endpointId, challenge);
	}

	sockets: SocketFactory = async () => {
		this.connections++;
		const listeners: Record<string, ((event: any) => void)[]> = {};
		let userId: string | undefined;
		const emit = (frame: unknown) => setTimeout(() => listeners.message?.forEach((listener) => listener({ data: JSON.stringify(frame) })), 0);
		const socket: SocketLike = {
			addEventListener: (type: string, listener: (event: any) => void) => {
				(listeners[type] ??= []).push(listener);
			},
			close: () => undefined,
			send: (data: string) => {
				const frame = JSON.parse(data);
				if (frame.method === "auth") {
					userId = this.tokens.get(frame.params.token);
					if (!userId) return emit({ id: frame.id, error: { code: -32001, message: "Token is not valid" } });
					return emit({ id: frame.id, result: { you: this.users.get(userId) } });
				}
				if (!userId) return emit({ id: frame.id, error: { code: -32001, message: "Sign in first" } });
				this.sent.push({ method: frame.method, id: frame.id, params: frame.params, user: userId });
				try {
					emit({ id: frame.id, result: this.handle(userId, frame.method, frame.params ?? {}) });
				} catch (error: any) {
					emit({ id: frame.id, error: { code: error.code ?? -32602, message: error.message } });
				}
			},
		};
		emit({ method: "server", params: { apron: 11, title: this.title, description: this.description, avatar: this.avatar, auth: ["token"], capabilities: this.capabilities, push: { webhook: { signature_keys: [this.signer.publicText], triggers: this.triggers, modes: ["full", "thin"] } } } });
		return socket;
	};

	/** Runs a frame as the user; the frames that a webhook response carries go through here too. */
	handle(userId: string, method: string, params: any): unknown {
		switch (method) {
			case "me": {
				const user = { ...this.users.get(userId)!, ...params };
				this.users.set(userId, user);
				return { you: user };
			}
			case "push_register":
				if (this.denyAllPublicRooms && params.ext?.push_filters?.reactions?.all_public_rooms) throw Object.assign(new Error("all_public_rooms is not allowed"), { code: -32001 });
				if (this.denyEmojisOnMine && params.ext?.push_filters?.reactions?.emojis_on_mine) throw Object.assign(new Error("ext.push_filters.reactions.emojis_on_mine is not a filter that this server applies"), { code: -32602 });
				this.pushRegistrations.push(params);
				return { endpoint_id: this.endpointId, state: this.pushState };
			case "room_list": {
				this.roomListings++;
				// A private room is listed only to its members; unjoined threads only by room_id (§4.2.1).
				const rooms = [...this.rooms.values()].filter((room) => (!params.room_id || room.room_id === params.room_id) && (!params.parent_room_id || room.parent_room_id === params.parent_room_id) && (!room.private || room.members.has(userId)));
				const filter = params.filter ?? "all";
				const joined = rooms.filter((room) => room.members.has(userId)).map((room) => this.roomRecord(room));
				const notJoined = rooms.filter((room) => !room.members.has(userId) && (params.room_id || params.parent_room_id || !room.parent_room_id)).map((room) => this.roomRecord(room));
				const users = params.members ? rooms.flatMap((room) => [...room.members]).filter((id) => !params.user_id || id === params.user_id).map((id) => this.users.get(id)) : undefined;
				return { ...(filter !== "not_joined" ? { joined } : {}), ...(filter !== "joined" ? { not_joined: notJoined } : {}), ...(users ? { users } : {}) };
			}
			case "history": {
				if (!params.room_id && !this.historyAcrossRooms) throw Object.assign(new Error("Unsupported"), { code: -32601 });
				const room = params.room_id ? this.rooms.get(params.room_id) : undefined;
				if (params.room_id && (!room || (room.private && !room.members.has(userId)))) throw Object.assign(new Error("Unknown room"), { code: -32602 });
				const joined = new Set([...this.rooms.values()].filter((room) => room.members.has(userId)).map((room) => room.room_id));
				const inScope = this.records.filter(({ record }) => (params.room_id ? record.room_id === params.room_id : joined.has(record.room_id!)));
				const bounded = inScope.filter(({ record }) => (!params.after || Number(record.log_id) >= Number(params.after)) && (!params.before || Number(record.log_id) <= Number(params.before)));
				const limit = params.limit ?? 100;
				const slice = params.after ? bounded.slice(0, limit) : bounded.slice(-limit);
				const more = bounded.length > slice.length;
				return {
					messages: slice.filter((entry) => entry.kind === "message").map((entry) => entry.record),
					reactions: slice.filter((entry) => entry.kind === "reactions").map((entry) => entry.record),
					...(slice.length ? { first_log_id: slice[0].record.log_id, last_log_id: slice.at(-1)!.record.log_id } : {}),
					more,
					latest_log_id: String(this.logId),
					history_log_id: "1",
				};
			}
			case "message": {
				if (!params.message_id) return { message_id: this.post(userId, params.room_id, params.body, params.reply_to?.message_id).message_id };
				const message = this.messages.get(params.message_id);
				if (!message || message.from.user_id !== userId) throw Object.assign(new Error("Not your message"), { code: -32003 });
				this.edit(params.message_id, params.deleted ? { deleted: true, body: undefined } : { body: params.body });
				return { message_id: params.message_id };
			}
			case "reactions":
				this.react(userId, params.message_id, params.emojis);
				return {};
			default:
				throw Object.assign(new Error("Unsupported method"), { code: -32601 });
		}
	}

	/** Runs the frames of a webhook response, one a line, as the bot. */
	runResponse(body: string): Sent[] {
		const frames = body.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line));
		for (const frame of frames) {
			this.sent.push({ ...frame, user: "pub" });
			this.handle("pub", frame.method, frame.params);
		}
		return frames;
	}

	sentBy(method: string): Sent[] {
		return this.sent.filter((frame) => frame.method === method);
	}
}

/** A fetch stand-in that answers from a map of URL to handler. */
export function fakeFetch(routes: Record<string, (request: Request) => Response | Promise<Response>>): typeof fetch & { requests: Request[] } {
	const requests: Request[] = [];
	const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		requests.push(request);
		const handler = routes[request.url];
		if (!handler) return new Response("not found", { status: 404 });
		return handler(request);
	}) as typeof fetch & { requests: Request[] };
	fetcher.requests = requests;
	return fetcher;
}
