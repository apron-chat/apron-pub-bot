/**
 * The Worker: routes requests and the cron trigger to the one Durable
 * Object that holds the bot's state.
 *
 * - `POST /apron`: the Apron server's webhook calls.
 * - `GET /feed.xml`: the published feed (also `/rss.xml` and `/feed`).
 *   These and `/` go through the edge cache (CACHE_SECONDS) when public.
 * - `GET /archive.xml?before=…`: older pages of it, back to the first item.
 * - `GET /`: a page that says what the feed is and shows its items (`?before=` pages back).
 * - `GET /favicon.ico`: a redirect to the server's avatar, the pages' icon.
 * - `GET /robots.txt`: for a private feed, keeps all crawlers out.
 * - cron: register, catch up, and poll the followed feeds.
 */

import { DurableObject } from "cloudflare:workers";
import { PublicistBot as Bot } from "./bot.ts";
import { edgeCached } from "./cache.ts";
import { loadConfig, type Env } from "./config.ts";
import { robotsTxt } from "./page.ts";
import { Store } from "./store.ts";

export type { Env } from "./config.ts";

const FEED_PATHS = new Set(["/feed.xml", "/rss.xml", "/feed", "/archive.xml"]);

export class PublicistBot extends DurableObject<Env> {
	private bot?: Bot;

	private instance(): Bot {
		this.bot ??= new Bot({ config: loadConfig(this.env), store: new Store(this.ctx.storage.sql) });
		return this.bot;
	}

	async fetch(request: Request): Promise<Response> {
		const bot = this.instance();
		const path = new URL(request.url).pathname;
		if (path === "/apron") return bot.handleWebhook(request);
		if (FEED_PATHS.has(path)) return bot.serveFeed(request);
		if (path === "/") return bot.serveIndex(request);
		if (path === "/favicon.ico") return bot.serveFavicon();
		return new Response("Not found", { status: 404 });
	}

	async tick(): Promise<void> {
		await this.instance().tick();
	}
}

function stub(env: Env): DurableObjectStub<PublicistBot> {
	return env.BOT.get(env.BOT.idFromName("main")) as DurableObjectStub<PublicistBot>;
}

export default {
	async fetch(request, env, ctx): Promise<Response> {
		const path = new URL(request.url).pathname;
		if (path === "/healthz") return new Response("ok");
		if (path === "/robots.txt") return robotsTxt(loadConfig(env).feedAccess === "public");
		if (path === "/apron" || path === "/favicon.ico") return stub(env).fetch(request);
		if (path === "/" || FEED_PATHS.has(path)) {
			const config = loadConfig(env);
			return edgeCached(request, (target) => stub(env).fetch(target), {
				cache: caches.default,
				seconds: config.cacheSeconds,
				isPublic: config.feedAccess === "public",
				waitUntil: (promise) => ctx.waitUntil(promise),
			});
		}
		return new Response("Not found", { status: 404 });
	},

	async scheduled(_controller, env, ctx): Promise<void> {
		ctx.waitUntil(stub(env).tick());
	},
} satisfies ExportedHandler<Env>;
