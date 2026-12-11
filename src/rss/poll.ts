/**
 * Fetches a followed feed the way a well-behaved feed reader does:
 *
 * - Conditional GET: the stored `ETag` and `Last-Modified` go back exactly as
 *   received, as `If-None-Match` and `If-Modified-Since`, and are replaced
 *   after every 200 (Brent Simmons, "NetNewsWire and Conditional GET Issues",
 *   2024; ctrl.blog, "Best practices for syndication feed caching").
 * - A polling interval of at least POLL_MIN_MINUTES (an hour by default),
 *   longer when the feed asks for it with `Cache-Control: max-age`,
 *   `Expires`, RSS `<ttl>`, or `sy:updatePeriod`, and with some jitter so
 *   that many bots do not arrive together.
 * - `Retry-After` on 429 and 503, and exponential backoff on other failures.
 * - Permanent redirects (301, 308) update the stored URL; temporary ones do
 *   not. 410 Gone stops following the feed.
 * - An honest `User-Agent` with a URL for the feed's owner, no cookies, a
 *   time limit, and a size limit.
 */

import { FeedParseError, parseFeed, type ParsedFeed } from "./parse.ts";

export const FETCH_TIMEOUT_MS = 15_000;
export const MAX_FEED_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;

export interface PollState {
	url: string;
	etag: string | null;
	last_modified: string | null;
	failures: number;
}

export interface PollOptions {
	userAgent: string;
	minMs: number;
	maxMs: number;
	allowInsecure: boolean;
	now: number;
	fetcher?: typeof fetch;
	/** 0 to 1; jitter is ±10% of the interval. Tests pass 0.5 for none. */
	random?: () => number;
}

export type PollOutcome =
	| { kind: "updated"; feed: ParsedFeed; etag: string | null; lastModified: string | null; url: string; nextPollAt: number }
	| { kind: "not_modified"; url: string; nextPollAt: number; etag?: string | null; lastModified?: string | null }
	| { kind: "gone"; url: string }
	| { kind: "failed"; url: string; error: string; nextPollAt: number };

/** A URL the bot may fetch: `https:` (or `http:` when allowed), with no credentials in it. Credentials go in a header. */
export function feedRequest(raw: string, allowInsecure: boolean): { url: string; authorization?: string } {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new FeedParseError("Feed URL is not a valid URL");
	}
	if (url.protocol !== "https:" && !(url.protocol === "http:" && allowInsecure)) throw new FeedParseError("Feed URL must start with https://");
	let authorization: string | undefined;
	if (url.username || url.password) {
		authorization = `Basic ${btoa(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`)}`;
		url.username = "";
		url.password = "";
	}
	url.hash = "";
	return { url: url.toString(), authorization };
}

/** Puts the credentials of `original` back into a redirect target on the same origin, so the stored URL keeps them. */
function withCredentials(original: string, target: string): string {
	const from = new URL(original);
	const to = new URL(target);
	if (from.origin === to.origin && (from.username || from.password)) {
		to.username = from.username;
		to.password = from.password;
	}
	return to.toString();
}

function retryAfterMs(value: string | null, now: number): number | undefined {
	if (!value) return undefined;
	if (/^\d+$/.test(value.trim())) return Number(value.trim()) * 1000;
	const at = Date.parse(value);
	return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

/** How long the response says that it stays fresh, from `Cache-Control: max-age` or `Expires`. */
function freshnessMs(headers: Headers, now: number): number | undefined {
	const cacheControl = headers.get("cache-control") ?? "";
	const maxAge = /(?:^|,)\s*(?:s-maxage|max-age)\s*=\s*"?(\d+)/i.exec(cacheControl);
	if (maxAge) return Number(maxAge[1]) * 1000;
	const expires = headers.get("expires");
	if (expires) {
		const at = Date.parse(expires);
		if (Number.isFinite(at)) return Math.max(0, at - now);
	}
	return undefined;
}

export function nextPoll(input: { now: number; minMs: number; maxMs: number; askedMs?: number; failures?: number; random?: () => number }): number {
	let interval = Math.max(input.minMs, input.askedMs ?? 0);
	if (input.failures) interval = input.minMs * 2 ** Math.min(input.failures, 10);
	interval = Math.min(input.maxMs, Math.max(input.minMs, interval));
	const jitter = ((input.random ?? Math.random)() - 0.5) * 0.2 * interval;
	return Math.round(input.now + interval + jitter);
}

async function boundedText(response: Response): Promise<string> {
	const declared = Number(response.headers.get("content-length") ?? "");
	if (Number.isFinite(declared) && declared > MAX_FEED_BYTES) {
		await response.body?.cancel();
		throw new FeedParseError(`Feed is larger than ${MAX_FEED_BYTES / 1024 / 1024} MiB`);
	}
	if (!response.body) return "";
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > MAX_FEED_BYTES) {
			await reader.cancel();
			throw new FeedParseError(`Feed is larger than ${MAX_FEED_BYTES / 1024 / 1024} MiB`);
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(bytes);
}

export async function pollFeed(state: PollState, options: PollOptions): Promise<PollOutcome> {
	const fetcher = options.fetcher ?? fetch;
	const failed = (error: string, url = state.url, retryMs?: number): PollOutcome => ({
		kind: "failed",
		url,
		error,
		nextPollAt: retryMs !== undefined
			? options.now + Math.min(options.maxMs, Math.max(options.minMs, retryMs))
			: nextPoll({ now: options.now, minMs: options.minMs, maxMs: options.maxMs, failures: state.failures + 1, random: options.random }),
	});

	let storedUrl = state.url;
	let current = state.url;
	let permanent = true;
	let response: Response | undefined;
	const deadline = AbortSignal.timeout(FETCH_TIMEOUT_MS);
	try {
		for (let hop = 0; ; hop++) {
			const request = feedRequest(current, options.allowInsecure);
			const headers: Record<string, string> = {
				"User-Agent": options.userAgent,
				Accept: "application/rss+xml, application/atom+xml, application/feed+json, application/xml;q=0.9, text/xml;q=0.8, application/json;q=0.7, */*;q=0.1",
			};
			if (request.authorization) headers.Authorization = request.authorization;
			// Validators only for the URL that they came from.
			if (current === state.url) {
				if (state.etag) headers["If-None-Match"] = state.etag;
				if (state.last_modified) headers["If-Modified-Since"] = state.last_modified;
			}
			response = await fetcher(request.url, { headers, redirect: "manual", signal: deadline });
			if (![301, 302, 303, 307, 308].includes(response.status)) break;
			const location = response.headers.get("location");
			await response.body?.cancel();
			if (!location || hop >= MAX_REDIRECTS) return failed(location ? "too many redirects" : "redirect without a Location");
			const target = withCredentials(current, new URL(location, request.url).toString());
			permanent &&= response.status === 301 || response.status === 308;
			// Credentials never follow a redirect to another origin.
			if (new URL(target).origin !== new URL(current).origin && request.authorization) return failed("redirect to another origin, with credentials");
			current = target;
			if (permanent) storedUrl = current;
		}
	} catch (error) {
		if (error instanceof FeedParseError) return failed(error.message, storedUrl);
		const timedOut = deadline.aborted;
		return failed(timedOut ? "no answer within 15 seconds" : "could not connect", storedUrl);
	}

	const status = response!.status;
	if (status === 304) {
		await response!.body?.cancel();
		const asked = freshnessMs(response!.headers, options.now);
		return {
			kind: "not_modified",
			url: storedUrl,
			nextPollAt: nextPoll({ now: options.now, minMs: options.minMs, maxMs: options.maxMs, askedMs: asked, random: options.random }),
			// A 304 may carry fresher validators; keep them when it does.
			...(response!.headers.get("etag") ? { etag: response!.headers.get("etag") } : {}),
			...(response!.headers.get("last-modified") ? { lastModified: response!.headers.get("last-modified") } : {}),
		};
	}
	if (status === 410) {
		await response!.body?.cancel();
		return { kind: "gone", url: storedUrl };
	}
	if (status === 429 || status === 503) {
		await response!.body?.cancel();
		return failed(`HTTP ${status}`, storedUrl, retryAfterMs(response!.headers.get("retry-after"), options.now));
	}
	if (status < 200 || status >= 300) {
		await response!.body?.cancel();
		return failed(`HTTP ${status}`, storedUrl);
	}
	let feed: ParsedFeed;
	try {
		feed = await parseFeed(await boundedText(response!), response!.headers.get("content-type") ?? "");
	} catch (error) {
		return failed(error instanceof Error ? error.message : String(error), storedUrl);
	}
	const asked = Math.max(freshnessMs(response!.headers, options.now) ?? 0, (feed.ttlMinutes ?? 0) * 60_000);
	return {
		kind: "updated",
		feed,
		url: storedUrl,
		etag: response!.headers.get("etag"),
		lastModified: response!.headers.get("last-modified"),
		nextPollAt: nextPoll({ now: options.now, minMs: options.minMs, maxMs: options.maxMs, askedMs: asked, random: options.random }),
	};
}
