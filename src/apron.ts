/**
 * The parts of the Apron Chat Protocol (shazow/apron, PROTOCOL.md v11) that
 * the bot uses, and a short-lived client connection: connect, `auth`, a few
 * requests, close (protocol Appendix B.2; recipes/bot.md step 13).
 */

export interface User {
	user_id: string;
	name?: string;
	/** Image URL (§4.8.7). */
	avatar?: string;
	roles?: string[];
}

export interface Embed {
	kind: string;
	title?: string;
	url?: string;
	og?: { title?: string; description?: string; image?: { url?: string; alt?: string } };
}

export interface Message {
	message_id?: string;
	log_id?: string;
	room_id?: string;
	from: User;
	body?: { text?: string; format?: string; mentions?: string[]; embeds?: Embed[] };
	reply_to?: { message_id: string } | Message;
	deleted?: boolean;
}

export interface Room {
	room_id: string;
	title?: string;
	private?: boolean;
	parent_room_id?: string;
	latest_log_id?: string;
}

export interface ReactionSet {
	log_id: string;
	message_id: string;
	room_id: string;
	reactions: { from: User; emojis: string[] }[];
}

/** Records split by kind, as in a `history` result (§4.3) or a webhook call (§4.9.4). */
export interface Records {
	rooms?: Room[];
	messages?: Message[];
	reactions?: ReactionSet[];
	memberships?: { log_id: string; room_id: string }[];
}

export interface HistoryResult extends Records {
	first_log_id?: string;
	last_log_id?: string;
	more: boolean;
	latest_log_id: string;
	history_log_id: string | null;
}

export interface WebhookParams extends Records {
	server: string;
	you: User;
	attempt?: number;
	since?: string;
	token?: string;
	token_expires?: string;
	skipped?: number;
	first_log_id?: string;
	last_log_id?: string;
	latest_log_id?: string;
	matches?: { message_id: string; triggers: string[] }[];
	joined?: Room[];
	left?: { room_id: string }[];
	users?: User[];
	errors?: { id?: string; error: { code: number; message: string } }[];
}

export interface ServerFrame {
	apron: number;
	auth: string[];
	title?: string;
	/** CommonMark (§3.1). */
	description?: string;
	avatar?: string;
	capabilities?: string[];
	push?: { webhook?: { signature_keys: string[]; triggers: string[]; modes?: string[] } };
}

export interface Frame {
	method: string;
	id?: string;
	params?: Record<string, unknown>;
}

export class ApronError extends Error {
	constructor(readonly code: number, message: string, readonly data?: unknown) {
		super(message);
		this.name = "ApronError";
	}
}

/**
 * Whether two server addresses are the same after normalization (§1): the
 * scheme and host compared without case, and an empty path the same as "/".
 */
export function sameAddress(a: string, b: string): boolean {
	const normalize = (address: string) => {
		try {
			const url = new URL(address);
			return `${url.protocol}//${url.host}${url.pathname || "/"}${url.search}`;
		} catch {
			return address;
		}
	};
	return normalize(a) === normalize(b);
}

/** Entries that differ only in U+FE0F are the same entry (§4.7). */
export function sameEmoji(a: string, b: string): boolean {
	return a.replace(/️/g, "") === b.replace(/️/g, "");
}

export function hasEmoji(emojis: readonly string[], emoji: string): boolean {
	return emojis.some((entry) => sameEmoji(entry, emoji));
}

/** `log_id`s compare as numbers (§2.1). */
export function logIdAfter(a: string | undefined, b: string | undefined): boolean {
	if (a === undefined) return false;
	if (b === undefined) return true;
	return Number(a) > Number(b);
}

export function nextLogId(logId: string): string {
	return String(Number(logId) + 1);
}

/** A minimal WebSocket, so tests can stand one in. */
export interface SocketLike {
	send(data: string): void;
	close(code?: number, reason?: string): void;
	addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
	addEventListener(type: "close" | "error", listener: (event: unknown) => void): void;
}

export type SocketFactory = (address: string) => Promise<SocketLike>;

/** Opens a WebSocket from a Worker: a fetch with `Upgrade: websocket` to the `https:` form of the address. */
export const workerSocket: SocketFactory = async (address) => {
	const url = address.replace(/^wss:/, "https:").replace(/^ws:/, "http:");
	const response = await fetch(url, { headers: { Upgrade: "websocket" } });
	const socket = (response as Response & { webSocket?: WebSocket | null }).webSocket;
	if (!socket) throw new Error(`Apron server did not accept a WebSocket (HTTP ${response.status})`);
	socket.accept();
	return socket as unknown as SocketLike;
};

const REQUEST_TIMEOUT_MS = 15_000;

/** One signed-in connection. Requests resolve with their result, or reject with an ApronError. */
export class ApronConnection {
	server?: ServerFrame;
	you?: User;
	private pending = new Map<string, { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
	private serverWaiters: ((frame: ServerFrame) => void)[] = [];
	private counter = 0;
	private closed = false;

	private constructor(private socket: SocketLike) {
		socket.addEventListener("message", (event) => this.receive(event.data));
		socket.addEventListener("close", () => this.fail(new Error("Apron connection closed")));
		socket.addEventListener("error", () => this.fail(new Error("Apron connection failed")));
	}

	static async open(address: string, token: string, factory: SocketFactory = workerSocket, agent = "apron-pub-bot/0.1"): Promise<ApronConnection> {
		const connection = new ApronConnection(await factory(address));
		try {
			// auth is a barrier (§3.2.2), so it can go before the server frame arrives.
			const result = await connection.request<{ you?: User }>("auth", { scheme: "token", token, agent });
			if (!result.you) throw new ApronError(-32001, "Sign-in returned no identity");
			connection.you = result.you;
			await connection.serverFrame();
			return connection;
		} catch (error) {
			connection.close();
			throw error;
		}
	}

	/** The latest `server` frame, waiting for the first one if it has not come yet. */
	serverFrame(): Promise<ServerFrame> {
		if (this.server) return Promise.resolve(this.server);
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("No server frame")), REQUEST_TIMEOUT_MS);
			this.serverWaiters.push((frame) => {
				clearTimeout(timer);
				resolve(frame);
			});
		});
	}

	request<T = Record<string, unknown>>(method: string, params: Record<string, unknown>, id?: string): Promise<T> {
		if (this.closed) return Promise.reject(new Error("Apron connection closed"));
		const requestId = id ?? `pb-${Date.now().toString(36)}-${++this.counter}`;
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(requestId);
				reject(new Error(`No reply to ${method}`));
			}, REQUEST_TIMEOUT_MS);
			this.pending.set(requestId, { resolve, reject, timer });
			this.socket.send(JSON.stringify({ method, id: requestId, params }));
		});
	}

	/** Sends a frame and waits for its reply when it is a request. */
	async send(frame: Frame): Promise<unknown> {
		if (frame.id === undefined) {
			this.socket.send(JSON.stringify(frame));
			return undefined;
		}
		return this.request(frame.method, frame.params ?? {}, frame.id);
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		try {
			this.socket.close(1000, "done");
		} catch {
			// Already closed.
		}
		this.fail(new Error("Apron connection closed"));
	}

	private receive(data: unknown): void {
		if (typeof data !== "string") return;
		let frame: any;
		try {
			frame = JSON.parse(data);
		} catch {
			return;
		}
		if (!frame || typeof frame !== "object") return;
		if (frame.method === "server" && frame.params) {
			this.server = frame.params as ServerFrame;
			for (const waiter of this.serverWaiters.splice(0)) waiter(this.server);
			return;
		}
		if (typeof frame.id === "string" && !frame.method) {
			const waiter = this.pending.get(frame.id);
			if (!waiter) return;
			this.pending.delete(frame.id);
			clearTimeout(waiter.timer);
			if (frame.error) waiter.reject(new ApronError(frame.error.code, frame.error.message, frame.error.data));
			else waiter.resolve(frame.result ?? {});
		} else if (frame.error && frame.id === undefined) {
			// An error that is not a reply (§1.1): the server is closing on us.
			this.fail(new ApronError(frame.error.code, frame.error.message, frame.error.data));
		}
	}

	private fail(error: Error): void {
		this.closed = true;
		for (const [id, waiter] of this.pending) {
			clearTimeout(waiter.timer);
			waiter.reject(error);
			this.pending.delete(id);
		}
	}
}
