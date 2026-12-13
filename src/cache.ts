/**
 * Cloudflare's edge cache in front of the bot's Durable Object, for the
 * public feed, its archive pages and the page at `/` (CACHE_SECONDS).
 *
 * The cache is per data center, and the bot cannot clear it everywhere, so a
 * change shows after up to CACHE_SECONDS. Requests that carry a key, in the
 * query or as Basic credentials, always reach the bot.
 */

export interface EdgeCache {
	match(request: Request): Promise<Response | undefined>;
	put(request: Request, response: Response): Promise<void>;
}

export interface CacheOptions {
	cache: EdgeCache;
	seconds: number;
	/** Whether the feed is public; a private feed is never cached. */
	isPublic: boolean;
	waitUntil(promise: Promise<unknown>): void;
}

/** Whether a request may be answered from, and stored in, the shared cache. */
export function cacheable(request: Request, options: Pick<CacheOptions, "seconds" | "isPublic">): boolean {
	if (options.seconds <= 0 || !options.isPublic || request.method !== "GET") return false;
	if (request.headers.has("authorization")) return false;
	return !new URL(request.url).searchParams.has("key");
}

/**
 * Answers from the cache, or else from `origin`, and stores a 200 for
 * `seconds`. The stored copy comes from a request without conditional
 * headers, so a reader's If-None-Match never caches a 304; the cache then
 * answers If-None-Match itself.
 */
export async function edgeCached(request: Request, origin: (request: Request) => Promise<Response>, options: CacheOptions): Promise<Response> {
	if (!cacheable(request, options)) return origin(request);
	// The URL alone is the key: the bot's answer for it is the same for every reader.
	const key = new Request(request.url, { method: "GET" });
	const hit = await options.cache.match(request);
	if (hit) return hit;
	const fresh = await origin(key);
	if (fresh.status !== 200) return fresh;
	const headers = new Headers(fresh.headers);
	headers.set("Cache-Control", `public, max-age=${options.seconds}`);
	const response = new Response(fresh.body, { status: 200, headers });
	const etag = headers.get("etag");
	const inm = request.headers.get("if-none-match");
	if (etag && inm?.split(",").some((tag) => tag.trim().replace(/^W\//, "") === etag)) {
		// The reader has it: store the body without a second copy that nobody reads.
		options.waitUntil(options.cache.put(key, response));
		return new Response(null, { status: 304, headers });
	}
	options.waitUntil(options.cache.put(key, response.clone()));
	return response;
}
