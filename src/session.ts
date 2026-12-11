/**
 * What the bot sends while it handles one webhook call or one scheduled
 * run. Frames wait in a queue. At the end they go back in the webhook's
 * response when they fit (protocol §4.9.4; recipes/bot.md step 12), or else
 * over a connection. The session opens a connection only when it needs to
 * read something, or has more frames than a response may carry.
 */

import { ApronConnection, ApronError, type Frame, type SocketFactory } from "./apron.ts";

export interface SessionOptions {
	server: string;
	/** The bot's long-lived token. */
	token: string;
	/** A webhook call's short-lived token, tried first (recipes/bot.md step 13). */
	callToken?: string;
	/** Frames may go back in the response of a webhook call. */
	inResponse: boolean;
	/** The most frames that the response may carry (§4.9.4: at least two for each message). */
	responseFrames?: number;
	sockets?: SocketFactory;
	log?: (message: string) => void;
	/** Called for each frame that the server refused, or that could not be sent. */
	onFailed?: (frame: Frame) => void;
}

export class Session {
	private queue: Frame[] = [];
	private conn?: ApronConnection;
	private opening?: Promise<ApronConnection>;

	constructor(private options: SessionOptions) {}

	get connected(): boolean {
		return this.conn !== undefined;
	}

	/** The connection, opened on first use: with the call's token, else the bot's own. */
	connection(): Promise<ApronConnection> {
		if (this.conn) return Promise.resolve(this.conn);
		this.opening ??= (async () => {
			const { server, token, callToken, sockets } = this.options;
			let conn: ApronConnection;
			if (callToken) {
				try {
					conn = await ApronConnection.open(server, callToken, sockets);
				} catch (error) {
					this.options.log?.(`call token did not sign in (${error instanceof Error ? error.message : String(error)}); using the bot token`);
					conn = await ApronConnection.open(server, token, sockets);
				}
			} else {
				conn = await ApronConnection.open(server, token, sockets);
			}
			this.conn = conn;
			return conn;
		})();
		return this.opening;
	}

	async request<T = Record<string, unknown>>(method: string, params: Record<string, unknown>): Promise<T> {
		return (await this.connection()).request<T>(method, params);
	}

	/** Queues a frame to send at the end, in order. */
	send(frame: Frame): void {
		this.queue.push(frame);
	}

	get pending(): readonly Frame[] {
		return this.queue;
	}

	get inResponse(): boolean {
		return this.options.inResponse;
	}

	/**
	 * Sends the queued frames over the connection now, such as before the
	 * bot moves its read position past the records that they answer, or when
	 * a call fails after it decided on them.
	 */
	async flush(): Promise<void> {
		const frames = this.queue.splice(0);
		if (frames.length) await this.sendOver(frames);
	}

	/**
	 * Sends the queued frames, and closes the connection. Returns the body of
	 * a webhook response: the frames as JSON lines when they go back in it,
	 * else empty.
	 */
	async finish(): Promise<string> {
		const frames = this.queue.splice(0);
		try {
			// The response is enough when the frames fit, even after a connection was opened to read.
			const fits = this.options.inResponse && frames.length <= (this.options.responseFrames ?? 2);
			if (fits || !frames.length) return frames.map((frame) => JSON.stringify(frame)).join("\n");
			await this.sendOver(frames);
			return "";
		} finally {
			this.close();
		}
	}

	private async sendOver(frames: Frame[]): Promise<void> {
		let conn: ApronConnection;
		try {
			conn = await this.connection();
		} catch (error) {
			for (const frame of frames) this.options.onFailed?.(frame);
			throw error;
		}
		for (const frame of frames) {
			try {
				await conn.send(frame);
			} catch (error) {
				const detail = error instanceof ApronError ? `${error.code} ${error.message}` : error instanceof Error ? error.message : String(error);
				this.options.log?.(`${frame.method} ${frame.id ?? ""} failed: ${detail}`);
				this.options.onFailed?.(frame);
			}
		}
	}

	close(): void {
		this.conn?.close();
		this.conn = undefined;
		this.opening = undefined;
	}
}
