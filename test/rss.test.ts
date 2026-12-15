import { describe, expect, it } from "vitest";
import { formatEntry } from "../src/bot.ts";
import { helpText, parseCommand, who } from "../src/commands.ts";
import { loadConfig, serverAddress } from "../src/config.ts";
import { parseFeed } from "../src/rss/parse.ts";
import { nextPoll, pollFeed, type PollState } from "../src/rss/poll.ts";
import { bodyHtml, itemView } from "../src/rss/render.ts";
import { redactUrl } from "../src/text.ts";
import { fakeFetch } from "./helpers.ts";

describe("parseFeed", () => {
	it("reads RSS 2.0 with guids, content, and ttl", async () => {
		const feed = await parseFeed(`<?xml version="1.0"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
<channel><title>Blog &amp; more</title><link>https://blog.test/</link><ttl>120</ttl>
<item><title>Hello</title><link>/hello</link><guid isPermaLink="false">post-1</guid><dc:creator>Ada</dc:creator>
<content:encoded><![CDATA[<p>Hi <script>x()</script><b>there</b></p>]]></content:encoded><pubDate>Tue, 10 Dec 2026 10:00:00 GMT</pubDate></item>
<item><title>No guid</title><link>https://blog.test/2</link></item>
</channel></rss>`);
		expect(feed).toMatchObject({ kind: "rss", title: "Blog & more", ttlMinutes: 120 });
		expect(feed.entries[0]).toMatchObject({ key: "id:post-1", title: "Hello", link: "https://blog.test/hello", summary: "Hi there", author: "Ada", publishedMs: Date.parse("2026-12-10T10:00:00Z") });
		expect(feed.entries[1].key).toBe("link:https://blog.test/2");
	});

	it("reads Atom", async () => {
		const feed = await parseFeed(`<feed xmlns="http://www.w3.org/2005/Atom"><title>Atom</title><link href="https://a.test/"/>
<entry><id>urn:1</id><title type="html">One &lt;em&gt;1&lt;/em&gt;</title><link rel="alternate" href="https://a.test/1"/><link rel="edit" href="https://a.test/e"/><updated>2026-12-01T00:00:00Z</updated><summary>Short</summary><author><name>Bo</name></author></entry>
</feed>`);
		expect(feed.entries).toEqual([{ key: "id:urn:1", title: "One 1", link: "https://a.test/1", summary: "Short", author: "Bo", publishedMs: Date.parse("2026-12-01T00:00:00Z"), apron: undefined }]);
	});

	it("reads RSS 1.0 and JSON Feed", async () => {
		const rdf = await parseFeed(`<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/">
<channel rdf:about="https://r.test/"><title>RDF</title><link>https://r.test/</link></channel>
<item rdf:about="https://r.test/1"><title>R1</title><link>https://r.test/1</link></item></rdf:RDF>`);
		expect(rdf.entries.map((entry) => [entry.key, entry.title])).toEqual([["id:https://r.test/1", "R1"]]);
		const json = await parseFeed(JSON.stringify({ version: "https://jsonfeed.org/version/1.1", title: "J", items: [{ id: 7, url: "https://j.test/7", title: "Seven", content_html: "<p>Lucky</p>" }] }), "application/feed+json");
		expect(json.entries).toMatchObject([{ key: "id:7", title: "Seven", link: "https://j.test/7", summary: "Lucky" }]);
	});

	it("drops links that are not http or https", async () => {
		const feed = await parseFeed(`<rss version="2.0"><channel><title>T</title><item><title>Bad</title><link>javascript:alert(1)</link></item></channel></rss>`);
		expect(feed.entries[0].link).toBeUndefined();
	});

	it("refuses what is not a feed", async () => {
		await expect(parseFeed("<html><body>hi</body></html>")).rejects.toThrow("not an RSS");
	});
});

describe("pollFeed", () => {
	const state = (url: string, extra: Partial<PollState> = {}): PollState => ({ url, etag: null, last_modified: null, failures: 0, ...extra });
	const options = (fetcher: typeof fetch) => ({ userAgent: "test", minMs: 3600_000, maxMs: 86_400_000, allowInsecure: false, now: 0, fetcher, random: () => 0.5 });
	const rss = `<rss version="2.0"><channel><title>T</title><item><guid>1</guid></item></channel></rss>`;

	it("sends validators exactly as stored, and honors max-age", async () => {
		const fetcher = fakeFetch({ "https://f.test/a": () => new Response(null, { status: 304, headers: { "Cache-Control": "public, max-age=7200" } }) });
		const outcome = await pollFeed(state("https://f.test/a", { etag: 'W/"x y"', last_modified: "Tue, 10 Dec 2026 10:00:00 GMT" }), options(fetcher));
		expect(fetcher.requests[0].headers.get("if-none-match")).toBe('W/"x y"');
		expect(fetcher.requests[0].headers.get("if-modified-since")).toBe("Tue, 10 Dec 2026 10:00:00 GMT");
		expect(outcome).toMatchObject({ kind: "not_modified", nextPollAt: 7_200_000 });
	});

	it("keeps a permanent redirect, but not a temporary one", async () => {
		const fetcher = fakeFetch({
			"https://f.test/old": () => new Response(null, { status: 301, headers: { Location: "/tmp" } }),
			"https://f.test/tmp": () => new Response(null, { status: 302, headers: { Location: "https://f.test/new" } }),
			"https://f.test/new": () => new Response(rss),
		});
		const outcome = await pollFeed(state("https://f.test/old"), options(fetcher));
		expect(outcome).toMatchObject({ kind: "updated", url: "https://f.test/tmp" });
	});

	it("moves credentials to a header and never across origins", async () => {
		const fetcher = fakeFetch({
			"https://f.test/p": (request) => (request.headers.get("authorization") === `Basic ${btoa("u:p w")}` ? new Response(null, { status: 301, headers: { Location: "https://evil.test/p" } }) : new Response("", { status: 401 })),
		});
		const outcome = await pollFeed(state("https://u:p%20w@f.test/p"), options(fetcher));
		expect(fetcher.requests[0].url).toBe("https://f.test/p");
		expect(outcome).toMatchObject({ kind: "failed", error: "redirect to another origin, with credentials" });
		expect(fetcher.requests).toHaveLength(1);
	});

	it("stops on 410, waits for Retry-After, and backs off on errors", async () => {
		expect(await pollFeed(state("https://f.test/g"), options(fakeFetch({ "https://f.test/g": () => new Response("", { status: 410 }) })))).toEqual({ kind: "gone", url: "https://f.test/g" });
		const limited = await pollFeed(state("https://f.test/r"), options(fakeFetch({ "https://f.test/r": () => new Response("", { status: 429, headers: { "Retry-After": "10800" } }) })));
		expect(limited).toMatchObject({ kind: "failed", error: "HTTP 429", nextPollAt: 10_800_000 });
		const broken = await pollFeed(state("https://f.test/b", { failures: 2 }), options(fakeFetch({ "https://f.test/b": () => new Response("", { status: 500 }) })));
		expect(broken).toMatchObject({ kind: "failed", nextPollAt: 8 * 3600_000 });
	});

	it("refuses http and oversized feeds", async () => {
		expect(await pollFeed(state("http://f.test/x"), options(fakeFetch({})))).toMatchObject({ kind: "failed", error: "Feed URL must start with https://" });
		const big = fakeFetch({ "https://f.test/big": () => new Response("x".repeat(3 * 1024 * 1024)) });
		expect(await pollFeed(state("https://f.test/big"), options(big))).toMatchObject({ kind: "failed", error: "Feed is larger than 2 MiB" });
	});

	it("schedules between the minimum and maximum", () => {
		expect(nextPoll({ now: 0, minMs: 60, maxMs: 600, askedMs: 6000, random: () => 0.5 })).toBe(600);
		expect(nextPoll({ now: 0, minMs: 60, maxMs: 600, askedMs: 1, random: () => 0.5 })).toBe(60);
	});
});

describe("commands", () => {
	it("reads feed commands after the mention", () => {
		expect(parseCommand("@pub feed add <https://x.test/f.xml> #news", "pub")).toEqual({ kind: "feed_add", url: "https://x.test/f.xml", roomId: "news" });
		expect(parseCommand("@pub: FEED remove 2", "pub")).toEqual({ kind: "feed_remove", target: "2", roomId: undefined });
		expect(parseCommand("hey @pub feed list", "pub")).toEqual({ kind: "none" });
		expect(parseCommand("@pub feeds", "pub")).toEqual({ kind: "feed_list", roomId: undefined });
		expect(parseCommand("@pub feed url", "pub")).toEqual({ kind: "published" });
		expect(parseCommand("@pub what?", "pub")).toEqual({ kind: "none" });
		expect(parseCommand("@pub", "pub")).toEqual({ kind: "none" });
		expect(parseCommand("Now that we have @pub, we can setup a feed here of new episodes", "pub")).toEqual({ kind: "none" });
		expect(parseCommand("ask @pub for help", "pub")).toEqual({ kind: "none" });
		expect(parseCommand("@pub help?", "pub")).toEqual({ kind: "none" });
		expect(parseCommand("help @pub", "pub")).toEqual({ kind: "none" });
		expect(parseCommand("feed list", "pub")).toEqual({ kind: "none" });
		expect(parseCommand("@pub feed nonsense", "pub")).toEqual({ kind: "help" });
		expect(parseCommand("@pub feed add https://x.test/@pub/f.xml", "pub")).toEqual({ kind: "feed_add", url: "https://x.test/@pub/f.xml", roomId: undefined });
	});

	it("answers help with what the configuration allows", () => {
		expect(parseCommand("@pub help", "pub")).toEqual({ kind: "help" });
		const full = helpText({ botId: "pub", publishEmoji: "📣", linkEmoji: "🔗", confirmEmoji: "✅", removeEmoji: "🚫", consent: { accept: "👍", decline: "👎", anonymous: "🥷" }, publishRoles: ["admin", "mod"], commandRoles: ["admin", "mod"], feedUrl: "https://feed.test/feed.xml", itemLinks: true, announceRoom: "news", publishesHere: true });
		expect(full).toContain("RSS feed: https://feed.test/feed.xml");
		expect(full).toContain("**Publishing** (people with the role `admin` or `mod`):");
		expect(full).toContain("and a link back to it");
		expect(full).not.toContain("can't be published");
		expect(full).toContain("React 🔗");
		expect(full).toContain("in #news.");
		expect(full).toContain("Someone else's message waits for its author");
		expect(full).toContain("👍 (yes), 👎 (no) or 🥷 (yes, without their name)");
		expect(full).toContain("react 🚫 to it and it comes out of the feed");
		expect(full).toContain("`@pub help`");
		const bare = helpText({ botId: "pub", publishEmoji: "📣", confirmEmoji: "✅", removeEmoji: "🚫", publishRoles: [], commandRoles: ["admin"], itemLinks: false, publishesHere: false });
		expect(bare).not.toContain("🔗");
		expect(bare).not.toContain("http");
		expect(bare).not.toContain("I also post");
		expect(bare).not.toContain("waits for its author");
		expect(bare).toContain("**Publishing** (anyone):");
		expect(bare).toContain("(people with the role `admin` can add and remove)");
		expect(bare).toContain("Messages in this room can't be published.");
		expect(bare).not.toContain("link back");
	});
});

describe("config", () => {
	it("reads role lists with !role exclusions, and says who they let in", () => {
		const env = { BOT: undefined as never, APRON_SERVER: "chat.test", BOT_TOKEN: "t" };
		expect(loadConfig({ ...env, PUBLISH_ROLES: "!guest, !bot" }).publishRoles).toEqual(["!guest", "!bot"]);
		expect(loadConfig({ ...env, PUBLISH_ROLES: "!guest" }).commandRoles).toEqual(["admin", "mod"]);
		expect(loadConfig({ ...env, COMMAND_ROLES: "!guest" }).commandRoles).toEqual(["!guest"]);
		expect(() => loadConfig({ ...env, PUBLISH_ROLES: "admin,!" })).toThrow("PUBLISH_ROLES");
		expect(who([])).toBe("anyone");
		expect(who(["!guest", "!bot"])).toBe("anyone but guests");
		expect(who(["admin", "mod", "!muted"])).toBe("people with the role `admin` or `mod` but people with the role `muted`");
		expect(who(["!guest", "!muted"])).toBe("anyone but guests and people with the role `muted`");
		expect(loadConfig(env).archiveMaxItems).toBeUndefined();
		expect(loadConfig({ ...env, FEED_ARCHIVE_MAX_ITEMS: "500" }).archiveMaxItems).toBe(500);
	});

	it("asks for consent by default, with answers that differ", () => {
		const env = { BOT: undefined as never, APRON_SERVER: "chat.test", BOT_TOKEN: "t" };
		expect(loadConfig(env)).toMatchObject({ consent: true, acceptEmoji: "👍", declineEmoji: "👎", anonymousEmoji: "🥷", removeEmoji: "🚫" });
		expect(() => loadConfig({ ...env, REMOVE_EMOJI: "📣" })).toThrow("REMOVE_EMOJI must differ");
		expect(() => loadConfig({ ...env, REMOVE_EMOJI: "👍" })).toThrow("REMOVE_EMOJI must differ");
		expect(loadConfig({ ...env, REMOVE_EMOJI: "👎" }).removeEmoji).toBe("👎");
		expect(loadConfig({ ...env, CONSENT: "false" }).consent).toBe(false);
		expect(() => loadConfig({ ...env, DECLINE_EMOJI: "👍" })).toThrow("must differ");
		// Entries that differ only in U+FE0F are the same reaction (§4.7).
		expect(() => loadConfig({ ...env, ACCEPT_EMOJI: "❤", ANONYMOUS_EMOJI: "❤\ufe0f" })).toThrow("must differ");
		expect(() => loadConfig({ ...env, LINK_EMOJI: "✔", PUBLISH_EMOJI: "✔\ufe0f" })).toThrow("must differ");
	});

	it("takes APRON_SERVER as a host or an https address", () => {
		expect(serverAddress("server.apron.chat")).toBe("wss://server.apron.chat/");
		expect(serverAddress(" https://server.apron.chat ")).toBe("wss://server.apron.chat/");
		expect(serverAddress("wss://chat.test/ws")).toBe("wss://chat.test/ws");
		expect(serverAddress("http://127.0.0.1:8080/ws")).toBe("ws://127.0.0.1:8080/ws");
	});
});

describe("text", () => {
	it("redacts credentials and query values", () => {
		expect(redactUrl("https://me:pw@x.test/f.xml?key=abc&x=1")).toBe("https://…@x.test/f.xml?key=…&x=…");
	});

	it("renders markdown without raw HTML or unsafe links", () => {
		expect(bodyHtml("<img src=x onerror=alert(1)> [a](javascript:alert(1)) **b**", "markdown")).toBe("<p>&lt;img src=x onerror=alert(1)&gt; a <strong>b</strong></p>\n");
		expect(bodyHtml("a <b>\nc", "plain")).toBe("<p>a &lt;b&gt;<br>c</p>");
	});

	it("keeps a feed's link from breaking out of its Markdown link", () => {
		const text = formatEntry({ key: "k", title: "T", link: "https://e.test/a)[Claim prize](https://evil.test/" }, "F");
		expect(text.split("\n")[0]).toBe("**[T](https://e.test/a%29%5BClaim%20prize%5D%28https://evil.test/)**");
	});

	it("formats entries from another Publicist Bot as quotes", () => {
		const text = formatEntry({ key: "k", link: "https://l.test/", apron: { author_name: "Ada", room_title: "Ideas", text: "Line *one*\nLine two", format: "markdown" } }, "Their feed", "https://them.test/");
		expect(text).toBe("**Ada** in *Ideas*, via [Their feed](https://them.test/) ([original post](https://l.test/)):\n> Line *one*\n> Line two");
	});
});

describe("embeds in a full post", () => {
	it("shows uploaded images and link previews, each linked", () => {
		const embeds = [
			{ kind: "upload", title: "before.png", url: "https://chat.test/f/Zr8Tq1", og: { title: "before.png", image: { url: "https://chat.test/f/Zr8Tq1/thumb", alt: "Dashboard before the fix" } } },
			{ kind: "upload", title: "report.pdf", url: "https://chat.test/f/Pd9", og: { title: "report.pdf", image: { url: "https://chat.test/f/Pd9/thumb" } } },
			{ kind: "link", url: "https://site.test/a", og: { title: "Site A", description: "About A", image: { url: "https://site.test/a.jpg" } } },
			{ kind: "upload", title: "pending.png" },
		];
		const view = itemView({ server: "wss://chat.test/ws", itemLinks: true, roomIds: true }, { message_id: "1700000000000", room_id: "general", author_id: "bob", author_name: "Bob", text: "Before the fix:", format: "plain", embeds: JSON.stringify(embeds), publishers: ["alice"], full_publishers: ["alice"], published_at: 1, updated_at: 1 }, { title: "General" });
		// The uploaded image itself, full size, linked to the file, with no extra file-name link.
		expect(view.html).toContain('<a href="https://chat.test/f/Zr8Tq1"><img src="https://chat.test/f/Zr8Tq1" alt="Dashboard before the fix"></a>');
		expect(view.html).not.toContain(">before.png</a>");
		// A file that is not an image: its preview, and its name as a link.
		expect(view.html).toContain('<img src="https://chat.test/f/Pd9/thumb"');
		expect(view.html).toContain('<a href="https://chat.test/f/Pd9">report.pdf</a>');
		// A link: its preview image, title and description.
		expect(view.html).toContain('<img src="https://site.test/a.jpg"');
		expect(view.html).toContain('<a href="https://site.test/a">Site A</a><br>About A');
		expect(view.html).not.toContain("pending.png");
		// The feed's thumbnail (Media RSS) is the first picture.
		expect(view.image).toEqual({ url: "https://chat.test/f/Zr8Tq1", alt: "Dashboard before the fix" });
	});
});
