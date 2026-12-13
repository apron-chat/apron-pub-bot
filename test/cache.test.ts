import { describe, expect, it } from "vitest";
import { edgeCached, type EdgeCache } from "../src/cache.ts";

/** A cache keyed by URL that answers If-None-Match as Cloudflare's does. */
class FakeCache implements EdgeCache {
	entries = new Map<string, Response>();
	async match(request: Request) {
		const stored = this.entries.get(request.url);
		if (!stored) return undefined;
		const etag = stored.headers.get("etag");
		if (etag && request.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers: stored.headers });
		return stored.clone();
	}
	async put(request: Request, response: Response) {
		this.entries.set(request.url, response);
	}
}

function setup(seconds = 120, isPublic = true) {
	const cache = new FakeCache();
	const seen: Request[] = [];
	const pending: Promise<unknown>[] = [];
	const origin = async (request: Request) => {
		seen.push(request);
		return new Response(`feed ${seen.length}`, { headers: { ETag: '"v1"', "Cache-Control": "public, max-age=300" } });
	};
	const get = (url: string, headers: Record<string, string> = {}) => edgeCached(new Request(url, { headers }), origin, { cache, seconds, isPublic, waitUntil: (promise) => pending.push(promise) }).then(async (response) => {
		await Promise.all(pending);
		return response;
	});
	return { cache, seen, get };
}

describe("edge cache", () => {
	it("serves repeat requests from the cache for CACHE_SECONDS", async () => {
		const { seen, get } = setup();
		const first = await get("https://bot.test/feed.xml");
		expect(await first.text()).toBe("feed 1");
		expect(first.headers.get("cache-control")).toBe("public, max-age=120");
		expect(await (await get("https://bot.test/feed.xml")).text()).toBe("feed 1");
		expect(seen).toHaveLength(1);
		expect((await get("https://bot.test/feed.xml", { "If-None-Match": '"v1"' })).status).toBe(304);
		expect(seen).toHaveLength(1);
	});

	it("never stores a 304, and answers If-None-Match on a miss", async () => {
		const { cache, seen, get } = setup();
		const response = await get("https://bot.test/feed.xml", { "If-None-Match": '"v1"' });
		expect(response.status).toBe(304);
		// The bot was asked without the condition, and its 200 was stored.
		expect(seen[0].headers.get("if-none-match")).toBeNull();
		expect(cache.entries.get("https://bot.test/feed.xml")?.status).toBe(200);
	});

	it("skips the cache for keys, Basic credentials, private feeds and 0", async () => {
		for (const [seconds, isPublic, url, headers] of [
			[120, true, "https://bot.test/feed.xml?key=abcdefghijklmnop1234", {}],
			[120, true, "https://bot.test/feed.xml", { Authorization: `Basic ${btoa("a:abcdefghijklmnop1234")}` }],
			[120, false, "https://bot.test/feed.xml", {}],
			[0, true, "https://bot.test/feed.xml", {}],
		] as const) {
			const { cache, seen, get } = setup(seconds, isPublic);
			await get(url, headers);
			await get(url, headers);
			expect(seen).toHaveLength(2);
			expect(cache.entries.size).toBe(0);
		}
	});
});
