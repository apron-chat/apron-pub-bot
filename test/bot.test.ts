import { beforeEach, describe, expect, it } from "vitest";
import { formatEntry, PublicistBot, webUrl } from "../src/bot.ts";
import { robotsTxt } from "../src/page.ts";
import type { Env } from "../src/config.ts";
import { parseFeed } from "../src/rss/parse.ts";
import { Store } from "../src/store.ts";
import { FakeApron, fakeFetch, memorySql, memoryStore, newSigner, testConfig } from "./helpers.ts";

const RSS = (items: { guid: string; title: string }[]) => `<?xml version="1.0"?>
<rss version="2.0"><channel><title>Example Blog</title><link>https://blog.test/</link>
${items.map((item) => `<item><guid>${item.guid}</guid><title>${item.title}</title><link>https://blog.test/${item.guid}</link><description>About ${item.title}</description></item>`).join("\n")}
</channel></rss>`;

async function setup(env: Partial<Env> = {}, options: { triggers?: string[]; fetcher?: typeof fetch; before?: (apron: FakeApron) => void; now?: () => number } = {}) {
	const apron = new FakeApron(await newSigner());
	if (options.triggers) apron.triggers = options.triggers;
	options.before?.(apron);
	const store = memoryStore();
	const logs: string[] = [];
	const bot = new PublicistBot({ config: testConfig(env), store, sockets: apron.sockets, fetcher: options.fetcher, now: options.now, log: (line) => logs.push(line), random: () => 0.5 });
	await bot.tick();
	apron.sent.length = 0;
	return { apron, store, bot, logs };
}

async function feedXml(bot: PublicistBot, url = "https://bot.test/feed.xml", headers: Record<string, string> = {}) {
	return bot.serveFeed(new Request(url, { headers }));
}

describe("registration", () => {
	it("sets its name and registers its webhook for mentions and records", async () => {
		const apron = new FakeApron(await newSigner());
		const store = memoryStore();
		const bot = new PublicistBot({ config: testConfig(), store, sockets: apron.sockets, log: () => undefined });
		await bot.tick();
		expect(apron.users.get("pub")!.name).toBe("Publicist Bot");
		expect(apron.pushRegistrations).toEqual([{ kind: "webhook", url: "https://bot.test/apron", triggers: ["mentions", "records"], mode: "full" }]);
		expect(store.get("endpoint_id")).toBe("wh_test1");
	});

	it("keeps a name given in chat unless BOT_NAME is set", async () => {
		const { apron, bot } = await setup();
		apron.users.set("pub", { ...apron.users.get("pub")!, name: "Herald" });
		await bot.tick();
		expect(apron.sentBy("me")).toEqual([]);
		const { apron: other } = await setup({ BOT_NAME: "Town Crier" });
		expect(other.users.get("pub")!.name).toBe("Town Crier");
	});

	it("without PUBLIC_URL, learns its address from the first visit and registers then", async () => {
		const apron = new FakeApron(await newSigner());
		const store = memoryStore();
		const logs: string[] = [];
		const bot = new PublicistBot({ config: testConfig({ PUBLIC_URL: "" }), store, sockets: apron.sockets, log: (line) => logs.push(line) });
		await bot.tick();
		expect(apron.pushRegistrations).toEqual([]);
		expect(logs.join("\n")).toContain("open the Worker's URL once");
		// Reactions are still read from history meanwhile.
		const message = apron.post("bob", "general", { text: "Before the webhook" });
		apron.react("alice", message.message_id!, ["📣"]);
		await bot.tick();
		expect(store.item(message.message_id!)).toBeDefined();
		// Not an https origin: not learned.
		bot.serveIndex(new Request("http://pub.example/"));
		expect(bot.publicUrl()).toBeUndefined();
		const page = await bot.serveIndex(new Request("https://pub.example/")).text();
		expect(page).toContain("https://pub.example/feed.xml");
		bot.serveIndex(new Request("https://other.example/"));
		expect(bot.publicUrl()).toBe("https://pub.example");
		await bot.tick();
		expect(apron.pushRegistrations.at(-1).url).toBe("https://pub.example/apron");
	});

	it("answers the endpoint verification", async () => {
		const { apron, bot } = await setup();
		const response = await bot.handleWebhook(await apron.call({}, { challenge: "Y2hhbGxlbmdl" }));
		expect(response.status).toBe(200);
		expect(response.headers.get("webhook-challenge-response")).toBe(await apron.challengeAnswer("Y2hhbGxlbmdl"));
	});

	it("refuses calls with a bad signature, an old timestamp, or another server", async () => {
		const { apron, bot } = await setup();
		const tampered = await apron.call({});
		const forged = new Request(tampered.url, { method: "POST", headers: tampered.headers, body: (await tampered.text()).replace("chat.test", "chat.tesT") });
		expect((await bot.handleWebhook(forged)).status).toBe(401);
		expect((await bot.handleWebhook(await apron.call({}, { timestamp: Math.floor(Date.now() / 1000) - 3600 }))).status).toBe(401);
		const other = await apron.call({ server: "wss://other.test/ws" });
		expect((await bot.handleWebhook(other)).status).toBe(401);
	});
});

describe("publishing by reaction", () => {
	it("publishes a message, confirms in the response, and serves it in the feed", async () => {
		const { apron, bot } = await setup();
		const message = apron.post("bob", "general", { text: "A **great** idea\nwith details", format: "markdown" });
		const reaction = apron.react("alice", message.message_id!, ["📣"]);
		const response = await bot.handleWebhook(await apron.recordsCall({ reactions: [reaction] }));
		expect(response.status).toBe(200);
		const frames = apron.runResponse(await response.text());
		expect(frames).toEqual([{ method: "reactions", id: `pub-${message.message_id}-${reaction.log_id}`, params: { message_id: message.message_id, emojis: ["✅"] } }]);

		const feed = await feedXml(bot);
		expect(feed.status).toBe(200);
		expect(feed.headers.get("content-type")).toContain("application/rss+xml");
		const text = await feed.text();
		expect(text).toContain("<title>A great idea</title>");
		expect(text).toContain("&lt;strong&gt;great&lt;/strong&gt;");
		const parsed = await parseFeed(text);
		expect(parsed.entries[0].apron).toMatchObject({ author_id: "bob", author_name: "Bob", room_id: "general", room_title: "General", text: "A **great** idea\nwith details", format: "markdown" });

		// A conditional request gets 304.
		const again = await feedXml(bot, undefined, { "If-None-Match": feed.headers.get("etag")! });
		expect(again.status).toBe(304);
	});

	it("unpublishes when the last publish reaction goes", async () => {
		const { apron, bot } = await setup();
		const message = apron.post("bob", "general", { text: "Share me" });
		for (const [user, emojis] of [["alice", ["📣"]], ["bob", ["📣", "👍"]], ["alice", []]] as const) {
			apron.runResponse(await (await bot.handleWebhook(await apron.recordsCall({ reactions: [apron.react(user, message.message_id!, [...emojis])] }))).text());
		}
		expect(await (await feedXml(bot)).text()).toContain("Share me");
		expect(apron.sentBy("reactions").map((frame) => frame.params.emojis)).toEqual([["✅"]]);

		const last = apron.react("bob", message.message_id!, ["👍"]);
		const frames = apron.runResponse(await (await bot.handleWebhook(await apron.recordsCall({ reactions: [last] }))).text());
		expect(frames).toEqual([{ method: "reactions", id: `unpub-${message.message_id}-${last.log_id}`, params: { message_id: message.message_id, emojis: [] } }]);
		expect(await (await feedXml(bot)).text()).not.toContain("Share me");
	});

	it("follows edits and deletes of a published message", async () => {
		const { apron, bot } = await setup();
		const message = apron.post("bob", "general", { text: "First draft" });
		apron.runResponse(await (await bot.handleWebhook(await apron.recordsCall({ reactions: [apron.react("alice", message.message_id!, ["📣"])] }))).text());
		const edited = apron.edit(message.message_id!, { body: { text: "Final words" } });
		await bot.handleWebhook(await apron.recordsCall({ messages: [edited] }));
		const text = await (await feedXml(bot)).text();
		expect(text).toContain("Final words");
		expect(text).not.toContain("First draft");
		const deleted = apron.edit(message.message_id!, { deleted: true, body: undefined });
		await bot.handleWebhook(await apron.recordsCall({ messages: [deleted] }));
		expect(await (await feedXml(bot)).text()).not.toContain("<item>");
	});

	it("does not publish from private rooms by default", async () => {
		const { apron, bot, logs } = await setup();
		const message = apron.post("alice", "secret", { text: "Between us" });
		const response = await bot.handleWebhook(await apron.recordsCall({ reactions: [apron.react("alice", message.message_id!, ["📣"])] }));
		expect(await response.text()).toBe("");
		expect(await (await feedXml(bot)).text()).not.toContain("Between us");
		expect(logs.some((line) => line.includes("room is private"))).toBe(true);
	});

	it("publishes from a private room when PUBLISH_PRIVATE is on", async () => {
		const { apron, bot } = await setup({ PUBLISH_PRIVATE: "true" });
		const message = apron.post("alice", "secret", { text: "Now public" });
		apron.runResponse(await (await bot.handleWebhook(await apron.recordsCall({ reactions: [apron.react("alice", message.message_id!, ["📣"])] }))).text());
		expect(await (await feedXml(bot)).text()).toContain("Now public");
	});

	it("honors PUBLISH_ROLES and a custom emoji key", async () => {
		const { apron, bot } = await setup({ PUBLISH_ROLES: "admin", PUBLISH_EMOJI: ":publish:" });
		const message = apron.post("bob", "general", { text: "Pick me" });
		await bot.handleWebhook(await apron.recordsCall({ reactions: [apron.react("bob", message.message_id!, [":publish:"])] }));
		expect(await (await feedXml(bot)).text()).not.toContain("Pick me");
		apron.runResponse(await (await bot.handleWebhook(await apron.recordsCall({ reactions: [apron.react("alice", message.message_id!, [":publish:"])] }))).text());
		expect(await (await feedXml(bot)).text()).toContain("Pick me");
		// Bob's reaction does not keep it published once Alice's goes.
		await bot.handleWebhook(await apron.recordsCall({ reactions: [apron.react("bob", message.message_id!, [":publish:"])] }));
		await bot.handleWebhook(await apron.recordsCall({ reactions: [apron.react("alice", message.message_id!, [])] }));
		expect(await (await feedXml(bot)).text()).not.toContain("Pick me");
	});

	it("reads reactions from history on servers that do not send records to bots", async () => {
		const { apron, bot } = await setup({}, { triggers: ["mentions", "replies", "private", "joined"] });
		expect(apron.pushRegistrations.at(-1).triggers).toEqual(["mentions"]);
		const message = apron.post("bob", "general", { text: "Found by polling" });
		apron.react("alice", message.message_id!, ["📣"]);
		await bot.tick();
		expect(await (await feedXml(bot)).text()).toContain("Found by polling");
		expect(apron.sentBy("reactions").map((frame) => frame.params)).toEqual([{ message_id: message.message_id, emojis: ["✅"] }]);
		// The next run reads on from there and does nothing again.
		await bot.tick();
		expect(apron.sentBy("reactions")).toHaveLength(1);
	});

	it("catches up from history when a call does not follow on", async () => {
		const { apron, bot } = await setup();
		const first = apron.post("bob", "general", { text: "Seen" });
		await bot.handleWebhook(await apron.recordsCall({ messages: [first] }, { since: undefined }));
		const missed = apron.post("bob", "general", { text: "Missed call" });
		apron.react("alice", missed.message_id!, ["📣"]);
		const later = apron.post("bob", "general", { text: "Later" });
		const response = await bot.handleWebhook(await apron.recordsCall({ messages: [later] }, { since: String(Number(later.log_id) - 1) }));
		expect(response.status).toBe(200);
		apron.runResponse(await response.text());
		expect(await (await feedXml(bot)).text()).toContain("Missed call");
	});
});

describe("the trigger reactions", () => {
	const offered = { triggers: ["mentions", "replies", "private", "joined", "records", "reactions"] };

	it("is registered with a filter for the publish emoji in every public room, and without it where refused", async () => {
		const { apron } = await setup({ PUBLISH_EMOJI: ":publish:" }, { ...offered, before: (apron) => apron.capabilities.push("ext:push_filters") });
		expect(apron.pushRegistrations).toEqual([
			{ kind: "webhook", url: "https://bot.test/apron", triggers: ["mentions", "reactions"], mode: "full", ext: { push_filters: { reactions: { emojis: [":publish:", "🔗", "🥷", "🚫"], all_public_rooms: true } } } },
		]);
		const { apron: strict, logs } = await setup({}, { ...offered, before: (apron) => (apron.capabilities.push("ext:push_filters"), (apron.denyAllPublicRooms = true)) });
		expect(strict.pushRegistrations.map((params) => params.ext)).toEqual([{ push_filters: { reactions: { emojis: ["📣", "🔗", "🥷", "🚫"] } } }]);
		expect(logs.join("\n")).toContain("all_public_rooms is not allowed");
		const { apron: plain } = await setup({}, offered);
		expect(plain.pushRegistrations.map((params) => [params.triggers, params.ext])).toEqual([[["mentions", "reactions"], undefined]]);
	});

	it("applies each reaction once, whether the call or history brings it first", async () => {
		const { apron, bot } = await setup({ ANNOUNCE_ROOM: "news" }, { ...offered, before: (apron) => apron.addRoom({ room_id: "news" }, ["alice"]) });
		const message = apron.post("bob", "general", { text: "Once only" });
		const added = apron.react("alice", message.message_id!, ["📣"]);
		apron.runResponse(await (await bot.handleWebhook(await apron.recordsCall({ messages: [message], reactions: [added] }))).text());
		const removed = apron.react("alice", message.message_id!, []);
		apron.runResponse(await (await bot.handleWebhook(await apron.recordsCall({ reactions: [removed] }))).text());
		expect(await (await feedXml(bot)).text()).not.toContain("Once only");
		const before = apron.sent.length;
		// History reads both records again, and a retried call brings the first again: nothing changes.
		await bot.tick();
		apron.runResponse(await (await bot.handleWebhook(await apron.recordsCall({ messages: [message], reactions: [added] }))).text());
		expect(await (await feedXml(bot)).text()).not.toContain("Once only");
		expect(apron.sent.slice(before).filter((frame) => frame.method === "reactions" || (frame.method === "message" && frame.user === "pub"))).toEqual([]);
	});
});

describe("scheduled runs while the webhook brings reactions", () => {
	const covered = { triggers: ["mentions", "replies", "private", "joined", "records", "reactions"], before: (apron: FakeApron) => (apron.capabilities.push("ext:push_filters"), (apron.pushState = "on")) };

	it("do not connect while nothing is due, and do not read history", async () => {
		const { apron, bot } = await setup({}, covered);
		const connections = apron.connections;
		await bot.tick();
		await bot.tick();
		expect(apron.connections).toBe(connections);

		// Reactions come by call; the ✅ goes back in the response.
		const message = apron.post("bob", "general", { text: "By webhook" });
		apron.runResponse(await (await bot.handleWebhook(await apron.recordsCall({ messages: [message], reactions: [apron.react("alice", message.message_id!, ["📣"])] }))).text());
		expect(await (await feedXml(bot)).text()).toContain("By webhook");
		await bot.tick();
		expect(apron.connections).toBe(connections);
		expect(apron.sentBy("history")).toEqual([]);
	});

	it("connect to register again when the registration is old", async () => {
		let now = Date.now();
		const { apron, bot } = await setup({}, { ...covered, now: () => now });
		const connections = apron.connections;
		now += 6 * 60 * 60 * 1000;
		await bot.tick();
		expect(apron.connections).toBe(connections + 1);
		expect(apron.pushRegistrations).toHaveLength(2);
		expect(apron.sentBy("history")).toEqual([]);
	});

	it("connect while the registration is verifying, until a call comes", async () => {
		const { apron, bot } = await setup({}, { ...covered, before: (apron) => apron.capabilities.push("ext:push_filters") });
		const connections = apron.connections;
		await bot.tick();
		expect(apron.connections).toBe(connections + 1);
		await bot.handleWebhook(await apron.recordsCall({ messages: [apron.post("bob", "general", { text: "Hello" })] }));
		await bot.tick();
		expect(apron.connections).toBe(connections + 1);
	});

	it("connect to ask an author whose question did not go out, with consent on", async () => {
		const { apron, bot, store } = await setup({ CONSENT: "on" }, covered);
		const connections = apron.connections;
		await bot.tick();
		expect(apron.connections).toBe(connections);
		const message = apron.post("bob", "general", { text: "Ask me" });
		store.saveProposal({ message_id: message.message_id!, room_id: "general", author_id: "bob", proposer_id: "alice", publishers: ["alice"], full_publishers: ["alice"], answer: "pending", post_answer: "none", post_anonymous: false, prompt_id: null, created_at: Date.now() });
		await bot.tick();
		expect(apron.connections).toBe(connections + 1);
		expect(JSON.stringify(apron.sentBy("message"))).toContain("Your post was proposed");
		expect(apron.sentBy("history")).toEqual([]);
	});

	it("refresh an edited post when someone reacts again", async () => {
		const { apron, bot } = await setup({}, covered);
		const message = apron.post("bob", "general", { text: "First draft" });
		apron.runResponse(await (await bot.handleWebhook(await apron.recordsCall({ messages: [message], reactions: [apron.react("alice", message.message_id!, ["📣"])] }))).text());
		const edited = apron.edit(message.message_id!, { body: { text: "Final words" } });
		await bot.tick();
		expect(await (await feedXml(bot)).text()).toContain("First draft");
		// The call for the new reaction carries the message as it is now.
		apron.runResponse(await (await bot.handleWebhook(await apron.recordsCall({ messages: [edited], reactions: [apron.react("bob", message.message_id!, ["📣"])] }))).text());
		const text = await (await feedXml(bot)).text();
		expect(text).toContain("Final words");
		expect(text).not.toContain("First draft");
	});

	it("read history where the server offers no trigger mentions, for commands", async () => {
		const { apron, bot, store } = await setup({}, { ...covered, triggers: ["records", "reactions"] });
		expect(store.getJson("triggers")).toEqual(["reactions"]);
		const connections = apron.connections;
		await bot.tick();
		expect(apron.connections).toBe(connections + 1);
	});

	it("don't ask again for a name that the server changed", async () => {
		const { apron, bot } = await setup({ BOT_NAME: "Town Crier" }, { ...covered, before: (apron) => (covered.before(apron), (apron.users.set("pub", { ...apron.users.get("pub")!, name: "pub" }))) });
		// The server keeps its own spelling.
		apron.users.set("pub", { ...apron.users.get("pub")!, name: "town crier" });
		const connections = apron.connections;
		await bot.tick();
		await bot.tick();
		expect(apron.connections).toBeLessThanOrEqual(connections + 1);
	});

	it("read history again from now on when the webhook stops covering", async () => {
		const { apron, bot, store } = await setup({}, covered);
		await bot.tick();
		expect(store.get("history_paused")).toBe("1");
		// Not acted on: it came while history was not read, and no call brought it.
		apron.react("alice", apron.post("bob", "general", { text: "Missed" }).message_id!, ["📣"]);
		apron.pushState = "paused";
		store.set("webhook_state", "paused");
		await bot.tick();
		expect(store.get("history_paused")).toBeUndefined();
		const message = apron.post("bob", "general", { text: "Read from history" });
		apron.react("alice", message.message_id!, ["📣"]);
		await bot.tick();
		const xml = await (await feedXml(bot)).text();
		expect(xml).toContain("Read from history");
		expect(xml).not.toContain("Missed");
	});
});

describe("LINK_EMOJI", () => {
	const announced = (apron: FakeApron) => [...apron.messages.values()].filter((post) => post.room_id === "news" && post.from.user_id === "pub" && !post.deleted);
	const body = {
		text: "Look at this https://garden.test/post, it is good",
		embeds: [{ kind: "link", url: "https://garden.test/post", og: { title: "Garden post", description: "How to grow", image: { url: "https://garden.test/img.png", alt: "A garden" } } }],
	};

	it("publishes only the first link and its preview, and the full post once someone asks for it", async () => {
		const { apron, bot } = await setup({ ANNOUNCE_ROOM: "news" }, { triggers: ["mentions"], before: (apron) => apron.addRoom({ room_id: "news" }, ["alice"]) });
		const message = apron.post("bob", "general", body);
		apron.react("alice", message.message_id!, ["🔗"]);
		await bot.tick();
		let xml = await (await feedXml(bot)).text();
		expect(xml).toContain("<title>Garden post</title>");
		expect(xml).toContain("<link>https://garden.test/post</link>");
		expect(xml).toContain("&lt;img src=&quot;https://garden.test/img.png&quot; alt=&quot;A garden&quot;&gt;");
		expect(xml).toContain("Shared by Bob in");
		expect(xml).not.toContain("Look at this");
		expect(xml).not.toContain("apron:text");
		expect(apron.sentBy("reactions").map((frame) => frame.params.emojis)).toEqual([["✅"]]);
		const original = `https://link.apron.chat/#server=wss://chat.test/ws&room=general&message=${message.message_id}`;
		expect(xml).toContain(`Shared by Bob in General, Nov 14, 2023, 22:13 UTC · &lt;a href=&quot;${original.replaceAll("&", "&amp;amp;")}&quot;&gt;Original post&lt;/a&gt;`);
		expect(xml).toContain('<media:content url="https://garden.test/img.png" medium="image"><media:description type="plain">A garden</media:description></media:content>');
		const line = `**[Garden post](https://garden.test/post)**\nHow to grow\n— [Test Chat - Published Feed](https://bot.test/feed.xml), shared by Bob in *General* · [original post](${original})`;
		expect(announced(apron).map((post) => post.body?.text)).toEqual([line]);
		// Another bot that follows the feed reposts the link, not the post, as the announcement reads.
		expect(formatEntry((await parseFeed(xml)).entries[0], "Test Chat - Published Feed", "https://bot.test/feed.xml")).toBe(line);

		// 📣 as well: the full post, in the feed and the announcement.
		apron.react("alice", message.message_id!, ["🔗", "📣"]);
		await bot.tick();
		xml = await (await feedXml(bot)).text();
		expect(xml).toContain("Look at this");
		expect(announced(apron)).toHaveLength(1);
		expect(announced(apron)[0].body?.text).toContain("> Look at this");
		// Back to 🔗 alone: the link again.
		apron.react("alice", message.message_id!, ["🔗"]);
		await bot.tick();
		expect(await (await feedXml(bot)).text()).not.toContain("Look at this");
		expect(announced(apron)[0].body?.text).toContain("**[Garden post](https://garden.test/post)**");
	});

	it("keeps items published before it as full posts", () => {
		const sql = memorySql();
		sql.exec(`CREATE TABLE items (message_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, author_id TEXT NOT NULL, author_name TEXT, text TEXT NOT NULL, format TEXT NOT NULL DEFAULT 'plain', embeds TEXT NOT NULL DEFAULT '[]', publishers TEXT NOT NULL, published_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
		sql.exec(`INSERT INTO items (message_id, room_id, author_id, text, publishers, published_at, updated_at) VALUES ('1', 'general', 'bob', 'Old', '["alice"]', 1, 1)`);
		expect(new Store(sql).item("1")!.full_publishers).toEqual(["alice"]);
	});

	it("does not publish a message without a link, and can be turned off", async () => {
		const { apron, bot } = await setup({}, { triggers: ["mentions"] });
		const message = apron.post("bob", "general", { text: "No links here" });
		apron.react("alice", message.message_id!, ["🔗"]);
		await bot.tick();
		expect(await (await feedXml(bot)).text()).not.toContain("<item>");
		expect(apron.sentBy("reactions")).toEqual([]);
		const { apron: off, bot: offBot } = await setup({ LINK_EMOJI: "none" }, { triggers: ["mentions"] });
		off.react("alice", off.post("bob", "general", body).message_id!, ["🔗"]);
		await offBot.tick();
		expect(await (await feedXml(offBot)).text()).not.toContain("<item>");
	});
});

describe("review fixes", () => {
	const offered = { triggers: ["mentions", "replies", "private", "joined", "records", "reactions"] };

	it("applies a missed reaction from history even after a newer one of someone else's", async () => {
		const { apron, bot, store } = await setup({}, offered);
		apron.addUser({ user_id: "carol", name: "Carol" }, "carol-token");
		apron.rooms.get("general")!.members.add("carol");
		const message = apron.post("carol", "general", { text: "Two publishers" });
		apron.react("alice", message.message_id!, ["📣"]); // its call is lost
		const bobs = apron.react("bob", message.message_id!, ["📣"]);
		apron.runResponse(await (await bot.handleWebhook(await apron.recordsCall({ messages: [message], reactions: [bobs] }))).text());
		await bot.tick();
		expect(store.item(message.message_id!)!.publishers.sort()).toEqual(["alice", "bob"]);
		const removed = apron.react("bob", message.message_id!, []);
		apron.runResponse(await (await bot.handleWebhook(await apron.recordsCall({ reactions: [removed] }))).text());
		expect(store.item(message.message_id!)?.publishers).toEqual(["alice"]);
	});

	it("keeps a new room's records when a busy room uses up a run's pages", async () => {
		const { apron, bot } = await setup({}, { triggers: ["mentions"], before: (apron) => apron.addRoom({ room_id: "busy" }, ["alice", "bob"]) });
		for (let n = 0; n < 1300; n++) apron.post("bob", "busy", { text: `noise ${n}` });
		apron.addRoom({ room_id: "fresh" }, ["alice", "bob"]);
		const message = apron.post("bob", "fresh", { text: "Do not lose me" });
		apron.react("alice", message.message_id!, ["📣"]);
		await bot.tick();
		await bot.tick();
		expect(await (await feedXml(bot)).text()).toContain("Do not lose me");
	});

	it("reads no history in a run where no room changed", async () => {
		const { apron, bot } = await setup({}, { triggers: ["mentions"] });
		await bot.tick(); // the bot's own name change, if any, settles
		apron.sent.length = 0;
		await bot.tick();
		expect(apron.sentBy("history")).toEqual([]);
	});

	it("does not run a command again when a call carries its message for a reaction", async () => {
		const { apron, bot } = await setup({}, offered);
		const command = apron.post("alice", "general", { text: "@pub feed list", mentions: ["pub"] });
		const reaction = apron.react("alice", command.message_id!, ["👍"]);
		const frames = apron.runResponse(await (await bot.handleWebhook(await apron.recordsCall({ messages: [command], reactions: [reaction] }, { matches: [] }))).text());
		expect(frames).toEqual([]);
	});

	it("keeps going when a run fails, and polls feeds anyway", async () => {
		const { apron, bot, logs } = await setup({}, { triggers: ["mentions"] });
		apron.post("bob", "general", { text: "something new" });
		apron.historyAcrossRooms = true;
		const original = apron.handle.bind(apron);
		apron.handle = (userId, method, params) => {
			if (method === "history") throw Object.assign(new Error("History limited"), { code: -32002 });
			return original(userId, method, params);
		};
		await expect(bot.tick()).resolves.toBeUndefined();
		expect(logs.join("\n")).toContain("History limited");
	});
});

describe("ANNOUNCE_ROOM", () => {
	const announcements = (apron: FakeApron) => [...apron.messages.values()].filter((message) => message.room_id === "news" && message.from.user_id === "pub");

	it("posts each published message there, edits it with the message, and deletes it on unpublish", async () => {
		const { apron, bot } = await setup({ ANNOUNCE_ROOM: "news" }, { triggers: ["mentions"], before: (apron) => apron.addRoom({ room_id: "news", title: "News" }, ["alice"]) });
		const message = apron.post("bob", "general", { text: "Big *news*", format: "markdown" });
		apron.react("alice", message.message_id!, ["📣"]);
		await bot.tick();
		expect(announcements(apron)).toHaveLength(1);
		const [posted] = announcements(apron);
		expect(posted.body?.text).toBe(`**Bob** in *General*, via [Test Chat - Published Feed](https://bot.test/feed.xml) ([original post](https://link.apron.chat/#server=wss://chat.test/ws&room=general&message=${message.message_id})):\n> Big *news*`);
		expect(apron.rooms.get("news")!.members.has("pub")).toBe(false);

		apron.edit(message.message_id!, { body: { text: "Bigger *news*", format: "markdown" } });
		await bot.tick();
		expect(announcements(apron)).toHaveLength(1);
		expect(apron.messages.get(posted.message_id!)!.body?.text).toContain("> Bigger *news*");

		apron.react("alice", message.message_id!, []);
		await bot.tick();
		expect(apron.messages.get(posted.message_id!)!.deleted).toBe(true);
	});

	it("announces from a webhook call with the bot's own token, and not a message in the room itself", async () => {
		const { apron, bot } = await setup({ ANNOUNCE_ROOM: "news" }, { before: (apron) => apron.addRoom({ room_id: "news", title: "News" }, ["alice", "pub"]) });
		const message = apron.post("bob", "general", { text: "Via the webhook" });
		apron.runResponse(await (await bot.handleWebhook(await apron.recordsCall({ reactions: [apron.react("alice", message.message_id!, ["📣"])] }, { token: "call-token" }))).text());
		expect(announcements(apron).map((post) => post.body?.text)).toEqual([expect.stringContaining("> Via the webhook")]);
		const inNews = apron.post("bob", "news", { text: "Already here" });
		apron.runResponse(await (await bot.handleWebhook(await apron.recordsCall({ reactions: [apron.react("alice", inNews.message_id!, ["📣"])] }))).text());
		expect(announcements(apron)).toHaveLength(1);
		expect(await (await feedXml(bot)).text()).toContain("Already here");
	});

	it("refuses to follow the bot's own feed", async () => {
		const { apron, bot } = await setup();
		apron.post("alice", "general", { text: "@pub feed add https://bot.test/feed.xml", mentions: ["pub"] });
		await bot.tick();
		expect(apron.sentBy("message").at(-1)!.params.body.text).toContain("That is my own feed");
	});
});

describe("rooms the bot has not joined", () => {
	it("reads public rooms by room_id, so reactions there publish without joining", async () => {
		const { apron, bot } = await setup();
		apron.addRoom({ room_id: "lounge", title: "Lounge" }, ["alice", "bob"]);
		apron.addRoom({ room_id: "hideout", title: "Hideout", private: true }, ["alice", "bob"]);
		await bot.tick();
		const message = apron.post("bob", "lounge", { text: "Said in the lounge" });
		apron.react("alice", message.message_id!, ["📣"]);
		const hidden = apron.post("bob", "hideout", { text: "Said in the hideout" });
		apron.react("alice", hidden.message_id!, ["📣"]);
		apron.sent.length = 0;
		await bot.tick();
		const xml = await (await feedXml(bot)).text();
		expect(xml).toContain("Said in the lounge");
		expect(xml).not.toContain("Said in the hideout");
		expect(apron.sentBy("reactions").map((frame) => frame.params)).toEqual([{ message_id: message.message_id, emojis: ["✅"] }]);
		expect(apron.rooms.get("lounge")!.members.has("pub")).toBe(false);
		// The next run reads the bot's own ✅, and the one after reads nothing: no room changed.
		await bot.tick();
		apron.sent.length = 0;
		await bot.tick();
		expect(apron.sentBy("history").filter((frame) => frame.params.room_id)).toEqual([]);
		expect(apron.sentBy("reactions")).toEqual([]);
	});

	it("reads a room made since the last run from its start, and an old room from now on", async () => {
		// Made before the bot first listed rooms: what came before is not acted on.
		const { apron, bot } = await setup({}, {
			before: (apron) => {
				apron.addRoom({ room_id: "old" }, ["alice", "bob"]);
				apron.react("alice", apron.post("bob", "old", { text: "Old news" }).message_id!, ["📣"]);
			},
		});
		apron.addRoom({ room_id: "new" }, ["alice", "bob"]);
		const message = apron.post("bob", "new", { text: "First words" });
		apron.react("alice", message.message_id!, ["📣"]);
		await bot.tick();
		const xml = await (await feedXml(bot)).text();
		expect(xml).toContain("First words");
		expect(xml).not.toContain("Old news");
	});

	it("reads unjoined threads, one parent room's a run, in turn", async () => {
		const { apron, bot } = await setup({}, {
			triggers: ["mentions"],
			before: (apron) => {
				apron.addRoom({ room_id: "lounge", title: "Lounge" }, ["alice", "bob"]);
				apron.addRoom({ room_id: "t-general", title: "Plans", parent_room_id: "general" }, ["alice", "bob"]);
				apron.addRoom({ room_id: "t-lounge", title: "Chatter", parent_room_id: "lounge" }, ["alice", "bob"]);
			},
		});
		await bot.tick(); // lounge's turn; general's was the first run's
		const publish = (roomId: string, text: string) => apron.react("alice", apron.post("bob", roomId, { text }).message_id!, ["📣"]);
		publish("t-general", "In general's thread");
		publish("t-lounge", "In lounge's thread");
		await bot.tick();
		await bot.tick();
		let xml = await (await feedXml(bot)).text();
		expect(xml).toContain("In general's thread");
		expect(xml).toContain("In lounge's thread");
		// A thread made since its parent's last turn is read from its start.
		apron.addRoom({ room_id: "t-new", title: "New", parent_room_id: "lounge" }, ["alice", "bob"]);
		publish("t-new", "In a new thread");
		await bot.tick();
		await bot.tick();
		xml = await (await feedXml(bot)).text();
		expect(xml).toContain("In a new thread");
		expect([...apron.rooms.values()].some((room) => room.members.has("pub") && room.parent_room_id)).toBe(false);
	});

	it("reads only PUBLISH_ROOMS when set", async () => {
		const { apron, bot } = await setup({ PUBLISH_ROOMS: "general" });
		apron.addRoom({ room_id: "lounge" }, ["alice", "bob"]);
		await bot.tick();
		apron.post("bob", "lounge", { text: "Elsewhere" });
		apron.sent.length = 0;
		await bot.tick();
		expect(apron.sentBy("history").filter((frame) => frame.params.room_id)).toEqual([]);
	});
});

describe("recovery", () => {
	it("publishes the newest snapshot of a message that was edited before the reaction", async () => {
		const { apron, bot } = await setup();
		const message = apron.post("bob", "general", { text: "typo draft" });
		apron.edit(message.message_id!, { body: { text: "Final fixed text" } });
		apron.runResponse(await (await bot.handleWebhook(await apron.recordsCall({ reactions: [apron.react("alice", message.message_id!, ["📣"])] }))).text());
		const text = await (await feedXml(bot)).text();
		expect(text).toContain("Final fixed text");
		expect(text).not.toContain("typo draft");
	});

	it("does not move past records that a catch-up left unread", async () => {
		const { apron, bot } = await setup();
		await bot.handleWebhook(await apron.recordsCall({ messages: [apron.post("bob", "general", { text: "start" })] }));
		for (let index = 0; index < 2100; index++) apron.post("bob", "general", { text: `filler ${index}` });
		const late = apron.post("bob", "general", { text: "Deep in the backlog" });
		apron.react("alice", late.message_id!, ["📣"]);
		const now = apron.post("bob", "general", { text: "now" });
		// A call without since: the bot reads 2,000 records, and leaves the rest for the next run.
		apron.runResponse(await (await bot.handleWebhook(await apron.recordsCall({ messages: [now] }))).text());
		expect(await (await feedXml(bot)).text()).not.toContain("Deep in the backlog");
		await bot.tick();
		expect(await (await feedXml(bot)).text()).toContain("Deep in the backlog");
	});

	it("sets the confirming reaction right on the next run after a frame failed", async () => {
		const { apron, bot } = await setup();
		const message = apron.post("bob", "general", { text: "Confirm me" });
		const reaction = apron.react("alice", message.message_id!, ["📣"]);
		// The response's frame is lost; the server reports it in an error call.
		await bot.handleWebhook(await apron.recordsCall({ reactions: [reaction] }));
		const failed = await bot.handleWebhook(await apron.call({ errors: [{ id: `pub-${message.message_id}-${reaction.log_id}`, error: { code: -32002, message: "Too many requests" } }] }));
		expect(failed.status).toBe(204);
		await bot.tick();
		expect(apron.sentBy("reactions").map((frame) => frame.params)).toEqual([{ message_id: message.message_id, emojis: ["✅"] }]);
	});
});

describe("feed title", () => {
	it("is '<server title> - Published Feed' unless FEED_TITLE is set, with the host for a server without a title", async () => {
		const { apron, bot } = await setup();
		expect(await (await feedXml(bot)).text()).toContain("<title>Test Chat - Published Feed</title>");
		expect(await (await feedXml(bot)).text()).toContain("<description>Messages picked for publishing on Test Chat</description>");
		apron.title = undefined;
		await bot.tick();
		expect(await (await feedXml(bot)).text()).toContain("<title>chat.test - Published Feed</title>");
		const { bot: named } = await setup({ FEED_TITLE: "Our picks" });
		expect(await (await feedXml(named)).text()).toContain("<title>Our picks</title>");
	});

	it("takes its description and image from the server", async () => {
		const { apron, bot } = await setup();
		apron.description = "Talk about **gardens** & [seeds](https://seeds.test)";
		apron.avatar = "https://chat.test/icon.png";
		await bot.tick();
		const xml = await (await feedXml(bot)).text();
		expect(xml).toContain("<description>Talk about gardens &amp; seeds</description>");
		expect(xml).toContain("<image><url>https://chat.test/icon.png</url><title>Test Chat - Published Feed</title><link>https://bot.test/</link></image>");
		// Only https images; FEED_DESCRIPTION wins.
		apron.avatar = "data:image/png;base64,AAAA";
		await bot.tick();
		expect(await (await feedXml(bot)).text()).not.toContain("<image>");
		const { bot: described } = await setup({ FEED_DESCRIPTION: "Our garden" }, { before: (apron) => (apron.description = "Ignored") });
		expect(await (await feedXml(described)).text()).toContain("<description>Our garden</description>");
	});
});

describe("archive", () => {
	it("keeps every item, and pages back through them past FEED_MAX_ITEMS", async () => {
		const { bot, store } = await setup({ FEED_MAX_ITEMS: "2", FEED_ACCESS: "private", FEED_KEYS: "ada=abcdefghijklmnop1234" });
		for (let n = 1; n <= 5; n++) store.saveItem({ message_id: String(1_700_000_000_000 + n), room_id: "general", author_id: "bob", author_name: "Bob", text: `Item ${n}`, format: "plain", embeds: "[]", publishers: ["alice"], full_publishers: ["alice"], published_at: n * 1000, updated_at: n * 1000 });
		const pages: string[][] = [];
		let url: string | undefined = "https://bot.test/feed.xml?key=abcdefghijklmnop1234";
		while (url) {
			const xml = await (await feedXml(bot, url)).text();
			pages.push([...xml.matchAll(/<title>(Item \d)<\/title>/g)].map((match) => match[1]));
			url = /<atom:link href="([^"]+)" rel="next"/.exec(xml)?.[1].replaceAll("&amp;", "&");
			if (url) expect(url).toContain("key=abcdefghijklmnop1234");
			if (pages.length > 1) expect(xml).toContain('rel="first"');
		}
		expect(pages).toEqual([["Item 5", "Item 4"], ["Item 3", "Item 2"], ["Item 1"]]);
		expect((await feedXml(bot, "https://bot.test/archive.xml?before=nope&key=abcdefghijklmnop1234")).status).toBe(400);
	});
});

describe("landing page", () => {
	const save = (store: Store, n: number, text: string, embeds = "[]", full = true) =>
		store.saveItem({ message_id: String(1_700_000_000_000 + n), room_id: "general", author_id: "bob", author_name: "Bob", text, format: "markdown", embeds, publishers: ["alice"], full_publishers: full ? ["alice"] : [], published_at: n * 1000, updated_at: n * 1000 });

	it("explains the feed, links the server, and shows the feed's items with paging", async () => {
		const { bot, store } = await setup({ FEED_MAX_ITEMS: "2" });
		save(store, 1, "Oldest **post**");
		save(store, 2, "Look https://site.test/a", JSON.stringify([{ url: "https://site.test/a", og: { title: "Site A", description: "About A" } }]), false);
		save(store, 3, "Hello <script>alert(1)</script> [x](javascript:alert(1))");
		const response = bot.serveIndex(new Request("https://pub.example/"));
		expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
		const page = await response.text();
		expect(page).toContain(`href="${webUrl(testConfig().server)}"`);
		expect(page).toContain("Feed of selectively published posts and links from <a href=\"https://chat.test/\">chat.test</a>");
		expect(page).toContain('<link rel="alternate" type="application/rss+xml" title="Test Chat - Published Feed" href="https://bot.test/feed.xml">');
		expect(page).toContain("<b>Site A</b>");
		// Each card: author name and handle, room, kind; initials without an avatar, the avatar with one.
		expect(page).toContain('<span class="name">Bob</span><span class="handle">@bob</span>');
		expect(page).toContain('aria-hidden="true">B</span>');
		expect(page).toContain("🔗 Shared link");
		expect(page).toContain("📣 Post");
		// A shared link shows its preview only, never the message's text.
		expect(page).not.toContain("Look https://site.test/a");
		expect(page).toContain("About A");
		expect(page).not.toContain("<script>alert");
		expect(page).not.toContain('href="javascript:');
		expect(page).not.toContain("Oldest");
		const older = /href="([^"]+)">Older/.exec(page)?.[1].replaceAll("&amp;", "&");
		expect(older).toBe("https://bot.test/?before=2000-1700000000002");
		store.saveItem({ ...store.item("1700000000003")!, author_avatar: "https://chat.test/avatars/bob.png" });
		expect(await bot.serveIndex(new Request("https://pub.example/")).text()).toContain('<img class="av" src="https://chat.test/avatars/bob.png" alt="">');
		const second = await bot.serveIndex(new Request(older!)).text();
		expect(second).toContain("Oldest <strong>post</strong>");
		expect(second).toContain("← Newest");
		expect(second).not.toContain("Older →");
		expect(bot.serveIndex(new Request("https://pub.example/?before=nope")).status).toBe(400);
	});

	it("keeps the author's https avatar from the message", async () => {
		const { apron, bot, store } = await setup();
		apron.users.get("bob")!.avatar = "https://chat.test/avatars/bob.png";
		const message = apron.post("bob", "general", { text: "With a face" });
		apron.react("alice", message.message_id!, ["📣"]);
		await bot.tick();
		expect(store.item(message.message_id!)?.author_avatar).toBe("https://chat.test/avatars/bob.png");
		// Recorded objects leave the avatar out (§3.3.1): an edit keeps it.
		apron.edit(message.message_id!, { body: { text: "With a face, edited" } });
		await bot.tick();
		expect(store.item(message.message_id!)?.author_avatar).toBe("https://chat.test/avatars/bob.png");
		// A new avatar alone is saved without touching the feed.
		const version = store.feedVersion();
		apron.edit(message.message_id!, { from: { ...message.from, avatar: "https://chat.test/avatars/bob2.png" } });
		await bot.tick();
		expect(store.item(message.message_id!)?.author_avatar).toBe("https://chat.test/avatars/bob2.png");
		expect(store.feedVersion()).toBe(version);
		// Not https: none.
		apron.edit(message.message_id!, { from: { ...message.from, avatar: "javascript:alert(1)" } });
		await bot.tick();
		expect(store.item(message.message_id!)?.author_avatar).toBeNull();
	});

	it("adds the avatar column to a store from before it", () => {
		const sql = memorySql();
		sql.exec(`CREATE TABLE items (message_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, author_id TEXT NOT NULL, author_name TEXT, text TEXT NOT NULL, format TEXT NOT NULL DEFAULT 'plain', embeds TEXT NOT NULL DEFAULT '[]', publishers TEXT NOT NULL, full_publishers TEXT NOT NULL DEFAULT '[]', published_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
		sql.exec(`INSERT INTO items (message_id, room_id, author_id, text, publishers, published_at, updated_at) VALUES ('1', 'general', 'bob', 'Old', '["alice"]', 1, 1)`);
		const store = new Store(sql);
		expect(store.item("1")?.author_avatar).toBeNull();
		store.saveItem({ ...store.item("1")!, author_avatar: "https://chat.test/a.png" });
		expect(new Store(sql).item("1")?.author_avatar).toBe("https://chat.test/a.png");
	});

	it("shows a private feed's items only with a key", async () => {
		const { bot, store } = await setup({ FEED_ACCESS: "private", FEED_KEYS: "ada=abcdefghijklmnop1234" });
		save(store, 1, "Secret post");
		const locked = bot.serveIndex(new Request("https://pub.example/"));
		expect(locked.headers.get("x-robots-tag")).toContain("noindex");
		const lockedPage = await locked.text();
		expect(lockedPage).toContain("This feed is private");
		expect(lockedPage).not.toContain("Secret post");
		expect(lockedPage).not.toContain("feed.xml");
		expect(await bot.serveIndex(new Request("https://pub.example/?key=abcdefghijklmnop1234")).text()).toContain("Secret post");
	});

	it("carries the server's icon, a canonical URL and link-preview tags", async () => {
		const { bot, store } = await setup({ FEED_MAX_ITEMS: "2" });
		store.set("server_avatar", "https://chat.test/icon.png");
		save(store, 1, "Oldest");
		save(store, 2, "Middle");
		save(store, 3, "Newest");
		const page = await bot.serveIndex(new Request("https://pub.example/")).text();
		expect(page).toContain('<link rel="icon" href="https://chat.test/icon.png">');
		expect(page).toContain('<link rel="canonical" href="https://bot.test/">');
		expect(page).toContain('<meta property="og:type" content="website">');
		expect(page).toContain('<meta property="og:title" content="Test Chat - Published Feed">');
		expect(page).toContain('<meta property="og:site_name" content="Test Chat">');
		expect(page).toContain('<meta property="og:url" content="https://bot.test/">');
		expect(page).toContain('<meta property="og:image" content="https://chat.test/icon.png">');
		expect(page).toContain('<meta name="twitter:card" content="summary">');
		// Each card can be linked to on the page, as its guid says, and says when it was posted.
		expect(page).toContain('<article class="card" id="1700000000003">');
		expect(page).toContain('<time datetime="2023-11-14T22:13:20.003Z">');
		// An older page is its own canonical URL, without the key.
		const older = await bot.serveIndex(new Request("https://pub.example/?before=2000-1700000000002")).text();
		expect(older).toContain('<link rel="canonical" href="https://bot.test/?before=2000-1700000000002">');

		// The icon for readers that ask for /favicon.ico.
		const icon = bot.serveFavicon();
		expect(icon.status).toBe(302);
		expect(icon.headers.get("location")).toBe("https://chat.test/icon.png");
		store.set("server_avatar", undefined);
		expect(bot.serveFavicon().status).toBe(404);
		const plain = await bot.serveIndex(new Request("https://pub.example/")).text();
		expect(plain).not.toContain('rel="icon"');
		expect(plain).not.toContain("og:image");
	});

	it("closes a private feed to crawlers with robots.txt", async () => {
		const closed = robotsTxt(false);
		expect(closed.status).toBe(200);
		expect(await closed.text()).toBe("User-agent: *\nDisallow: /\n");
		expect(robotsTxt(true).status).toBe(404);
	});

	it("turns a wss server address into its web address", () => {
		expect(webUrl("wss://server.apron.chat/")).toBe("https://server.apron.chat/");
		expect(webUrl("ws://127.0.0.1:8080/ws")).toBe("http://127.0.0.1:8080/");
		expect(webUrl("not a url")).toBeUndefined();
	});
});

describe("private feed", () => {
	it("needs a key, in the query or as a Basic password", async () => {
		const { bot } = await setup({ FEED_ACCESS: "private", FEED_KEYS: "alice=0123456789abcdefXYZ,bob=bobs-key-0123456789" });
		const denied = await feedXml(bot);
		expect(denied.status).toBe(401);
		expect(denied.headers.get("www-authenticate")).toContain("Basic");
		expect((await feedXml(bot, "https://bot.test/feed.xml?key=wrong-key-0123456789")).status).toBe(401);
		const byQuery = await feedXml(bot, "https://bot.test/feed.xml?key=0123456789abcdefXYZ");
		expect(byQuery.status).toBe(200);
		expect(byQuery.headers.get("x-robots-tag")).toContain("noindex");
		expect(byQuery.headers.get("cache-control")).toContain("private");
		const byBasic = await feedXml(bot, undefined, { Authorization: `Basic ${btoa("bob:bobs-key-0123456789")}` });
		expect(byBasic.status).toBe(200);
	});
});

describe("feed commands and polling", () => {
	let entries: { guid: string; title: string }[];
	let fetcher: ReturnType<typeof fakeFetch>;
	beforeEach(() => {
		entries = [{ guid: "one", title: "One" }];
		fetcher = fakeFetch({
			"https://blog.test/feed.xml": (request) => {
				const etag = `"v${entries.length}"`;
				if (request.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers: { ETag: etag } });
				return new Response(RSS(entries), { headers: { "Content-Type": "application/rss+xml", ETag: etag } });
			},
		});
	});

	it("follows a feed on command, and posts only new entries, oldest first", async () => {
		let now = Date.now();
		const apron = new FakeApron(await newSigner());
		const store = memoryStore();
		const bot = new PublicistBot({ config: testConfig(), store, sockets: apron.sockets, fetcher, now: () => now, log: () => undefined, random: () => 0.5 });
		await bot.tick();
		const command = apron.post("alice", "general", { text: "@pub feed add https://blog.test/feed.xml", mentions: ["pub"] });
		const response = await bot.handleWebhook(await apron.recordsCall({ messages: [command] }));
		const [reply] = apron.runResponse(await response.text());
		expect(reply).toMatchObject({ method: "message", id: `a-${command.message_id}`, params: { room_id: "general", reply_to: { message_id: command.message_id } } });
		expect((reply as any).params.body.text).toContain("I follow **Example Blog**");

		// Not due yet: no fetch.
		await bot.tick();
		expect(fetcher.requests).toHaveLength(1);

		now += 61 * 60_000;
		await bot.tick();
		expect(fetcher.requests).toHaveLength(2);
		expect(fetcher.requests[1].headers.get("if-none-match")).toBe('"v1"');
		expect(fetcher.requests[1].headers.get("user-agent")).toContain("ApronPublicistBot");
		expect(apron.sentBy("message").filter((frame) => frame.user === "pub")).toHaveLength(1);

		entries = [{ guid: "three", title: "Three" }, { guid: "two", title: "Two" }, ...entries];
		now += 61 * 60_000;
		await bot.tick();
		const posts = apron.sentBy("message").filter((frame) => frame.user === "pub").slice(1);
		expect(posts.map((frame) => frame.params.body.text.split("\n")[0])).toEqual(["**[Two](https://blog.test/two)**", "**[Three](https://blog.test/three)**"]);
		expect(posts.every((frame) => frame.params.room_id === "general")).toBe(true);
	});

	it("lists and removes feeds, and keeps credentials out of chat", async () => {
		fetcher = fakeFetch({ "https://blog.test/private.xml": (request) => (request.headers.get("authorization") === `Basic ${btoa("me:s3cret")}` ? new Response(RSS(entries)) : new Response("no", { status: 401 })) });
		const { apron, bot } = await setup({}, { fetcher });
		const run = async (text: string) => {
			const message = apron.post("alice", "general", { text, mentions: ["pub"] });
			const [reply] = apron.runResponse(await (await bot.handleWebhook(await apron.recordsCall({ messages: [message] }))).text());
			return (reply as any).params.body.text as string;
		};
		expect(await run("@pub feed add https://me:s3cret@blog.test/private.xml")).toContain("I follow");
		const listed = await run("@pub feed list");
		expect(listed).toContain("https://…@blog.test/private.xml");
		expect(listed).not.toContain("s3cret");
		expect(await run("@pub feed remove 1")).toContain("I stopped posting");
		expect(await run("@pub feed list")).toContain("I post no feeds");
	});

	it("refuses feed changes from people without COMMAND_ROLES (admin,mod by default), and answers bad feeds", async () => {
		const { apron, bot } = await setup({}, { fetcher });
		const ask = async (user: string, text: string) => {
			const message = apron.post(user, "general", { text, mentions: ["pub"] });
			const [reply] = apron.runResponse(await (await bot.handleWebhook(await apron.recordsCall({ messages: [message] }))).text());
			return (reply as any).params.body.text as string;
		};
		expect(await ask("bob", "@pub feed add https://blog.test/feed.xml")).toContain("You can't change my feeds: that's for people with the role `admin` or `mod`.");
		expect(await ask("alice", "@pub feed add https://blog.test/missing.xml")).toContain("I could not read that feed: HTTP 404");
		expect(await ask("alice", "@pub feed add http://blog.test/feed.xml")).toContain("must start with https://");
		expect(await ask("bob", "@pub help")).toContain("React 📣 to publish");
		const talk = apron.post("bob", "general", { text: "Now that we have @pub, we can set up a feed here", mentions: ["pub"] });
		expect(apron.runResponse(await (await bot.handleWebhook(await apron.recordsCall({ messages: [talk] }))).text())).toEqual([]);
	});

	it("keeps following a FEEDS entry that moved permanently, and merges a moved feed into one already followed", async () => {
		let now = Date.now();
		const moved = fakeFetch({
			"https://old.test/feed.xml": () => new Response(null, { status: 301, headers: { Location: "https://blog.test/feed.xml" } }),
			"https://blog.test/feed.xml": () => new Response(RSS(entries)),
		});
		const apron = new FakeApron(await newSigner());
		const store = memoryStore();
		const bot = new PublicistBot({ config: testConfig({ FEEDS: JSON.stringify([{ url: "https://old.test/feed.xml", room_id: "general" }]) }), store, sockets: apron.sockets, fetcher: moved, now: () => now, log: () => undefined, random: () => 0.5 });
		await bot.tick();
		expect(store.feeds().map((feed) => feed.url)).toEqual(["https://old.test/feed.xml"]);
		entries = [{ guid: "two", title: "Two" }, ...entries];
		now += 61 * 60_000;
		await bot.tick();
		expect(apron.sentBy("message").filter((frame) => frame.user === "pub").map((frame) => frame.params.body.text.split("\n")[0])).toEqual(["**[Two](https://blog.test/two)**"]);

		// A feed added by command that moves to one this room already follows is merged into it.
		const added = store.addFeed({ url: "https://old.test/feed.xml?x=1", room_id: "general", added_by: "alice", now });
		store.addFeed({ url: "https://blog.test/feed.xml", room_id: "general", added_by: "alice", now });
		const redirecting = fakeFetch({ "https://old.test/feed.xml?x=1": () => new Response(null, { status: 308, headers: { Location: "https://blog.test/feed.xml" } }), "https://blog.test/feed.xml": () => new Response(RSS(entries)) });
		const second = new PublicistBot({ config: testConfig(), store, sockets: apron.sockets, fetcher: redirecting, now: () => now, log: () => undefined, random: () => 0.5 });
		await second.pollFeeds();
		expect(store.feed(added.id)).toBeUndefined();
		expect(store.feeds().map((feed) => feed.url)).toContain("https://blog.test/feed.xml");
	});

	it("manages another room's feeds only for its members", async () => {
		const { apron, bot } = await setup({}, { fetcher });
		const ask = async (user: string, text: string) => {
			const message = apron.post(user, "general", { text, mentions: ["pub"] });
			const [reply] = apron.runResponse(await (await bot.handleWebhook(await apron.recordsCall({ messages: [message] }))).text());
			return (reply as any).params.body.text as string;
		};
		expect(await ask("bob", "@pub feed add https://blog.test/feed.xml #secret")).toContain("only manage the feeds of rooms that you are in");
		expect(await ask("bob", "@pub feed list #secret")).toContain("only manage the feeds of rooms that you are in");
		expect(await ask("alice", "@pub feed add https://blog.test/feed.xml #secret")).toContain("post its new entries in #secret");
	});
});

describe("consent", () => {
	const consent = { CONSENT: "on" };
	/** The bot's question about a message, as posted. */
	const promptOf = (apron: FakeApron, messageId: string) => [...apron.messages.values()].find((message) => message.from.user_id === "pub" && (message.reply_to as { message_id: string } | undefined)?.message_id === messageId);

	it("asks the author before it publishes someone else's message, and follows only the author's answer", async () => {
		const { apron, store, bot } = await setup({ ...consent, ANNOUNCE_ROOM: "news" });
		const message = apron.post("bob", "general", { text: "My secret plan" });
		apron.react("alice", message.message_id!, ["📣"]);
		await bot.tick();
		expect(store.item(message.message_id!)).toBeUndefined();
		const prompt = promptOf(apron, message.message_id!)!;
		expect(prompt.body).toEqual({
			text: "@bob Your post was proposed for publishing via #news by @alice. React with 👍 to accept, 👎 to decline, 🥷 to post the content anonymously.",
			format: "markdown",
			mentions: ["bob"],
		});
		// A server without capability `ext` isn't sent any (§4.13).
		expect(apron.sentBy("message").find((frame) => frame.params.reply_to?.message_id === message.message_id)?.params.ext).toBeUndefined();
		expect(apron.sentBy("reactions")).toEqual([]);

		// Someone else's answer is not the author's.
		apron.react("alice", prompt.message_id!, ["👍"]);
		await bot.tick();
		expect(store.item(message.message_id!)).toBeUndefined();

		// The author's yes publishes it, with their name, and the bot confirms on the message.
		apron.react("bob", prompt.message_id!, ["👍"]);
		await bot.tick();
		expect(store.item(message.message_id!)).toMatchObject({ author_id: "bob", publishers: ["alice"], anonymous: false });
		expect(apron.sentBy("reactions").map((frame) => [frame.params.message_id, frame.params.emojis])).toEqual([[message.message_id, ["✅"]]]);
		let feed = await (await feedXml(bot)).text();
		expect(feed).toContain("My secret plan");
		expect(feed).toContain(`<apron:author id="bob">Bob</apron:author>`);

		// Yes without the name: the feed, page, and announcement leave out the author and the link to the post.
		apron.react("bob", prompt.message_id!, ["🥷"]);
		await bot.tick();
		expect(store.item(message.message_id!)?.anonymous).toBe(true);
		feed = await (await feedXml(bot)).text();
		expect(feed).toContain("My secret plan");
		expect(feed).not.toContain("Bob");
		expect(feed).not.toContain("apron:author");
		// Links go to the server alone.
		expect(feed).toContain("https://link.apron.chat/#server=wss://chat.test/ws");
		expect(feed).not.toContain("&amp;room=");
		expect(feed).toContain("<dc:creator>Anonymous</dc:creator>");
		// Nothing says where or when it was posted: no room, and no message_id (the time of the post, to the millisecond).
		const publicId = store.item(message.message_id!)!.public_id!;
		expect(publicId).toMatch(/^[0-9a-f-]{36}$/);
		for (const text of [feed, await bot.serveIndex(new Request("https://bot.test/")).text()]) {
			expect(text).toContain("My secret plan");
			expect(text).not.toContain("Bob");
			expect(text).not.toContain("@bob");
			expect(text).not.toContain("General");
			expect(text).not.toContain("general");
			expect(text).not.toContain(message.message_id!);
		}
		expect(feed).toContain(`<guid isPermaLink="false">https://bot.test/#a-${publicId}</guid>`);
		expect(feed).not.toContain("apron:room");
		expect(feed).not.toContain("apron:message");
		const announcement = apron.messages.get(store.announcement(message.message_id!)!.announcement_id)!;
		expect(announcement.body?.text).toContain("**Anonymous**, via");
		expect(announcement.body?.text).not.toContain("Bob");
		expect(announcement.body?.text).not.toContain("General");
		expect(announcement.body?.text).not.toContain("link.apron.chat");

		// No takes it down; no wins over yes when the set has both.
		apron.react("bob", prompt.message_id!, ["👍", "👎"]);
		await bot.tick();
		expect(store.item(message.message_id!)).toBeUndefined();
		expect(apron.sentBy("reactions").at(-1)?.params).toEqual({ message_id: message.message_id, emojis: [] });
		expect(apron.messages.get(announcement.message_id!)?.deleted).toBe(true);

		// Taking the answer off leaves it unpublished, waiting; yes again publishes it again.
		apron.react("bob", prompt.message_id!, []);
		await bot.tick();
		expect(store.item(message.message_id!)).toBeUndefined();
		apron.react("bob", prompt.message_id!, ["👍"]);
		await bot.tick();
		expect(store.item(message.message_id!)).toBeDefined();

		// When nobody wants it published any more, the proposal and its question go.
		apron.react("alice", message.message_id!, []);
		await bot.tick();
		expect(store.item(message.message_id!)).toBeUndefined();
		expect(store.proposal(message.message_id!)).toBeUndefined();
		expect(apron.messages.get(prompt.message_id!)?.deleted).toBe(true);
	});

	it("offers the author the answers as reactions to tap, where the server keeps ext (ext:suggest_reactions)", async () => {
		const { apron, bot } = await setup(consent, { before: (apron) => apron.capabilities.push("ext") });
		const message = apron.post("bob", "general", { text: "My secret plan" });
		apron.react("alice", message.message_id!, ["📣"]);
		await bot.tick();
		const question = apron.sentBy("message").find((frame) => frame.params.reply_to?.message_id === message.message_id)!;
		expect(question.params.body.mentions).toEqual(["bob"]);
		expect(question.params.ext).toEqual({
			suggest_reactions: { emojis: ["👍", "👎", "🥷"], scope: "mentioned", labels: { "👍": "Publish", "👎": "Don't publish", "🥷": "Publish without my name" } },
		});
	});

	it("offers the configured answers, and the author's tap on one settles the proposal", async () => {
		const { apron, store, bot } = await setup({ ...consent, ACCEPT_EMOJI: "✔️", DECLINE_EMOJI: "✖️", ANONYMOUS_EMOJI: "🎭" }, { before: (apron) => apron.capabilities.push("ext") });
		const message = apron.post("bob", "general", { text: "My secret plan" });
		apron.react("alice", message.message_id!, ["📣"]);
		await bot.tick();
		const question = apron.sentBy("message").find((frame) => frame.params.reply_to?.message_id === message.message_id)!;
		expect(question.params.ext.suggest_reactions.emojis).toEqual(["✔️", "✖️", "🎭"]);
		expect(question.params.ext.suggest_reactions.labels["🎭"]).toBe("Publish without my name");
		apron.react("bob", promptOf(apron, message.message_id!)!.message_id!, ["✔️"]);
		await bot.tick();
		expect(store.item(message.message_id!)).toBeDefined();
	});

	it("publishes the author's own message at once, and counts the author's own reaction as their yes", async () => {
		const { apron, store, bot } = await setup(consent);
		const own = apron.post("alice", "general", { text: "Mine to share" });
		apron.react("alice", own.message_id!, ["📣"]);
		await bot.tick();
		expect(store.item(own.message_id!)).toBeDefined();
		expect(promptOf(apron, own.message_id!)).toBeUndefined();

		apron.users.set("bob", { ...apron.users.get("bob")!, roles: ["admin"] });
		const theirs = apron.post("bob", "general", { text: "Bob's idea" });
		apron.react("alice", theirs.message_id!, ["📣"]);
		await bot.tick();
		expect(store.item(theirs.message_id!)).toBeUndefined();
		expect(promptOf(apron, theirs.message_id!)?.body?.text).toContain("to Test Chat - Published Feed by @alice");
		apron.react("bob", theirs.message_id!, ["📣"]);
		await bot.tick();
		expect(store.item(theirs.message_id!)?.publishers).toEqual(["alice", "bob"]);
	});

	it("publishes a bot's message without asking, as a bot cannot answer", async () => {
		const { apron, store, bot } = await setup(consent);
		apron.addUser({ user_id: "rss", name: "RSS", roles: ["bot"] }, "rss-token");
		apron.rooms.get("general")!.members.add("rss");
		const message = apron.post("rss", "general", { text: "From a feed: https://blog.test/one" });
		apron.react("alice", message.message_id!, ["📣"]);
		await bot.tick();
		expect(store.item(message.message_id!)).toBeDefined();
		expect(promptOf(apron, message.message_id!)).toBeUndefined();
	});

	it("takes the answer from a webhook call, and withdraws the question when the message is deleted", async () => {
		const { apron, store, bot } = await setup(consent, { triggers: ["mentions", "reactions"] });
		const message = apron.post("bob", "general", { text: "Answer by webhook" });
		const proposed = apron.react("alice", message.message_id!, ["📣"]);
		apron.runResponse(await (await bot.handleWebhook(await apron.recordsCall({ reactions: [proposed] }))).text());
		const prompt = promptOf(apron, message.message_id!)!;
		expect(store.proposal(message.message_id!)?.prompt_id).toBe(prompt.message_id);

		const answer = apron.react("bob", prompt.message_id!, ["👍"]);
		const frames = apron.runResponse(await (await bot.handleWebhook(await apron.recordsCall({ messages: [prompt], reactions: [answer] }))).text());
		expect(frames).toEqual([{ method: "reactions", id: `pub-${message.message_id}-${answer.log_id}`, params: { message_id: message.message_id, emojis: ["✅"] } }]);
		expect(store.item(message.message_id!)).toBeDefined();

		const deleted = apron.edit(message.message_id!, { deleted: true, body: undefined });
		apron.runResponse(await (await bot.handleWebhook(await apron.recordsCall({ messages: [deleted] }))).text());
		expect(store.item(message.message_id!)).toBeUndefined();
		expect(store.proposal(message.message_id!)).toBeUndefined();
		expect(apron.messages.get(prompt.message_id!)?.deleted).toBe(true);
	});

	it("remembers a no, so asking again doesn't ask the author again", async () => {
		const { apron, store, bot } = await setup(consent);
		const message = apron.post("bob", "general", { text: "Not for the feed" });
		apron.react("alice", message.message_id!, ["📣"]);
		await bot.tick();
		const prompt = promptOf(apron, message.message_id!)!;
		apron.react("bob", prompt.message_id!, ["👎"]);
		await bot.tick();
		apron.react("alice", message.message_id!, []);
		await bot.tick();
		apron.react("alice", message.message_id!, ["📣"]);
		await bot.tick();
		const prompts = [...apron.messages.values()].filter((post) => post.from.user_id === "pub" && (post.reply_to as { message_id: string } | undefined)?.message_id === message.message_id);
		expect(prompts.map((post) => [post.message_id, Boolean(post.deleted)])).toEqual([[prompt.message_id, false]]);
		expect(store.item(message.message_id!)).toBeUndefined();
		// Changing their mind publishes it.
		apron.react("bob", prompt.message_id!, ["👍"]);
		await bot.tick();
		expect(store.item(message.message_id!)).toBeDefined();
	});

	it("is registered for the answers on its own messages, and without that filter where the server lacks it", async () => {
		const offered = { triggers: ["mentions", "replies", "private", "joined", "records", "reactions"] };
		const { apron } = await setup(consent, { ...offered, before: (apron) => apron.capabilities.push("ext:push_filters") });
		expect(apron.pushRegistrations.map((params) => params.ext)).toEqual([{ push_filters: { reactions: { emojis: ["📣", "🔗", "🥷", "🚫"], emojis_on_mine: ["👍", "👎", "🥷"], all_public_rooms: true } } }]);
		const { apron: older, logs } = await setup(consent, { ...offered, before: (apron) => (apron.capabilities.push("ext:push_filters"), (apron.denyEmojisOnMine = true)) });
		expect(older.pushRegistrations.map((params) => params.ext)).toEqual([{ push_filters: { reactions: { emojis: ["📣", "🔗", "🥷", "🚫"], all_public_rooms: true } } }]);
		expect(logs.join("\n")).toContain("emojis_on_mine is not a filter");
		const { apron: off } = await setup({}, { ...offered, before: (apron) => apron.capabilities.push("ext:push_filters") });
		expect(off.pushRegistrations.map((params) => params.ext)).toEqual([{ push_filters: { reactions: { emojis: ["📣", "🔗", "🥷", "🚫"], all_public_rooms: true } } }]);
	});

	it("posts a question again on the next run when posting it failed", async () => {
		const { apron, store, bot } = await setup(consent);
		const message = apron.post("bob", "general", { text: "Ask again" });
		apron.react("alice", message.message_id!, ["📣"]);
		const handle = apron.handle.bind(apron);
		let failing = true;
		apron.handle = (userId, method, params) => {
			if (failing && method === "message" && !params.message_id) throw Object.assign(new Error("Slow down"), { code: -32002 });
			return handle(userId, method, params);
		};
		await bot.tick();
		expect(store.proposal(message.message_id!)?.prompt_id).toBeNull();
		failing = false;
		await bot.tick();
		expect(store.proposal(message.message_id!)?.prompt_id).toBe(promptOf(apron, message.message_id!)?.message_id);
	});
});

describe("anonymous by the author's own reaction", () => {
	it("posts the announcement anew, not as an edit, when 🥷 comes after 📣", async () => {
		const { apron, store, bot } = await setup({ ANNOUNCE_ROOM: "news" }, { triggers: ["mentions"], before: (apron) => apron.addRoom({ room_id: "news", title: "News" }, ["alice"]) });
		const announcements = () => [...apron.messages.values()].filter((message) => message.room_id === "news" && message.from.user_id === "pub");
		const message = apron.post("alice", "general", { text: "Named, then not" });
		apron.react("alice", message.message_id!, ["📣"]);
		await bot.tick();
		const [named] = announcements();
		expect(named.body?.text).toContain("Alice");
		apron.react("alice", message.message_id!, ["📣", "🥷"]);
		await bot.tick();
		expect(store.item(message.message_id!)?.anonymous).toBe(true);
		expect(apron.messages.get(named.message_id!)!.deleted).toBe(true);
		const live = announcements().filter((post) => !post.deleted);
		expect(live).toHaveLength(1);
		expect(live[0].message_id).not.toBe(named.message_id);
		expect(live[0].body?.text).toContain("> Named, then not");
		expect(live[0].body?.text).not.toContain("Alice");
	});

	it("publishes the author's own post without their name when their reactions hold 🥷 too", async () => {
		const { apron, store, bot } = await setup();
		const message = apron.post("alice", "general", { text: "Quietly mine" });
		apron.react("alice", message.message_id!, ["🥷", "📣"]);
		await bot.tick();
		expect(store.item(message.message_id!)?.anonymous).toBe(true);
		const feed = await (await feedXml(bot)).text();
		expect(feed).toContain("Quietly mine");
		expect(feed).not.toContain("Alice");
		// Taking 🥷 off, with 📣 kept, shows the name again; someone else's 🥷 does not hide it.
		apron.react("alice", message.message_id!, ["📣"]);
		await bot.tick();
		expect(store.item(message.message_id!)?.anonymous).toBe(false);
		apron.users.set("bob", { ...apron.users.get("bob")!, roles: ["admin"] });
		apron.react("bob", message.message_id!, ["🥷", "📣"]);
		await bot.tick();
		expect(store.item(message.message_id!)?.anonymous).toBe(false);
	});

	it("takes the author's 🥷 with their publish reaction as their anonymous answer to a proposal", async () => {
		const { apron, store, bot } = await setup({ CONSENT: "on" });
		apron.users.set("bob", { ...apron.users.get("bob")!, roles: ["admin"] });
		const message = apron.post("bob", "general", { text: "Proposed, then mine" });
		apron.react("alice", message.message_id!, ["📣"]);
		await bot.tick();
		expect(store.item(message.message_id!)).toBeUndefined();
		apron.react("bob", message.message_id!, ["🥷", "📣"]);
		await bot.tick();
		expect(store.proposal(message.message_id!)).toMatchObject({ answer: "pending", post_answer: "yes", post_anonymous: true });
		expect(store.item(message.message_id!)?.anonymous).toBe(true);
	});
});

describe("what the feed shows of rooms and posts", () => {
	it("pages past an anonymous item by its public id, not its message_id", async () => {
		const { apron, store, bot } = await setup({ FEED_MAX_ITEMS: "1" });
		const older = apron.post("alice", "general", { text: "Older, anonymous" });
		apron.react("alice", older.message_id!, ["🥷", "📣"]);
		await bot.tick();
		const newer = apron.post("alice", "general", { text: "Newer, named" });
		apron.react("alice", newer.message_id!, ["📣"]);
		await bot.tick();
		const first = await (await feedXml(bot)).text();
		expect(first).toContain("Newer, named");
		const next = /href="([^"]+)" rel="next"/.exec(first)![1];
		const nextUrl = next.replace(/&amp;/g, "&");
		expect(nextUrl).toContain(`${newer.message_id}`);
		// The last item of this page is named: the next cursor is its message_id; the page after an anonymous one uses its public id.
		const archive = await (await feedXml(bot, nextUrl)).text();
		expect(archive).toContain("Older, anonymous");
		expect(archive).not.toContain(older.message_id!);
		const publicId = store.item(older.message_id!)!.public_id!;
		// The page names the anonymous card by its public id too.
		const olderPage = await bot.serveIndex(new Request(`https://bot.test/?before=${store.item(newer.message_id!)!.published_at}-${newer.message_id}`)).text();
		expect(olderPage).toContain(`<article class="card" id="a-${publicId}">`);
		expect(olderPage).not.toContain(older.message_id!);
		const after = await feedXml(bot, `https://bot.test/archive.xml?before=${store.item(older.message_id!)!.published_at}-a-${publicId}`);
		expect(after.status).toBe(200);
		expect(await after.text()).not.toContain("<item>");
		// A key that names no item pages on from the millisecond alone, so guessing at the anonymous
		// item's message_id at its published_at gives the same page whatever the guess.
		expect((await feedXml(bot, "https://bot.test/archive.xml?before=1-a-00000000-0000-0000-0000-000000000000")).status).toBe(200);
		const at = store.item(older.message_id!)!.published_at;
		const probe = async (id: string) => (await (await feedXml(bot, `https://bot.test/archive.xml?before=${at}-${id}`)).text()).replace(/before=[^"&]+/g, "");
		const pages = await Promise.all(["0", older.message_id!, String(BigInt(older.message_id!) + 1n), "99999999999999999999"].map(probe));
		expect(new Set(pages).size).toBe(1);
		expect(pages[0]).not.toContain("Older, anonymous");
	});

	it("leaves room ids out with ROOM_IDS off, also from links, and keeps room titles", async () => {
		const { apron, bot } = await setup({ ROOM_IDS: "false" });
		apron.addRoom({ room_id: "untitled" }, ["pub", "alice"]);
		const titled = apron.post("alice", "general", { text: "In a titled room" });
		const bare = apron.post("alice", "untitled", { text: "In a room without a title" });
		apron.react("alice", titled.message_id!, ["📣"]);
		apron.react("alice", bare.message_id!, ["📣"]);
		await bot.tick();
		const feed = await (await feedXml(bot)).text();
		expect(feed).toContain("<apron:room>General</apron:room>");
		expect(feed).not.toContain('apron:room id=');
		expect(feed).not.toContain("untitled");
		// Links to messages need their room: ITEM_LINKS links the server alone instead.
		expect(feed).toContain(`<link>https://link.apron.chat/#server=wss://chat.test/ws</link>`);
		expect(feed).not.toContain("room=");
		const page = await bot.serveIndex(new Request("https://bot.test/")).text();
		expect(page).toContain("General");
		expect(page).not.toContain("untitled");
		expect(page).toContain("Open the server ↗");
		expect(page).not.toContain("room=");
	});
});

describe("the author's say over their post (D3, D4, D5, D6)", () => {
	const promptOf = (apron: FakeApron, messageId: string) => [...apron.messages.values()].find((message) => message.from.user_id === "pub" && (message.reply_to as { message_id: string } | undefined)?.message_id === messageId);

	it("hides the name when the author adds 🥷 to their post later, and shows it again when they take it off", async () => {
		const { apron, store, bot } = await setup({ CONSENT: "on" });
		const message = apron.post("alice", "general", { text: "Mine, then anonymous" });
		apron.react("alice", message.message_id!, ["📣"]);
		await bot.tick();
		expect(store.item(message.message_id!)?.anonymous).toBe(false);
		apron.react("alice", message.message_id!, ["📣", "🥷"]);
		await bot.tick();
		expect(store.item(message.message_id!)?.anonymous).toBe(true);
		apron.react("alice", message.message_id!, ["📣"]);
		await bot.tick();
		expect(store.item(message.message_id!)?.anonymous).toBe(false);
	});

	it("unpublishes the author's post when they take their 📣 off or react 🚫, whoever else reacted", async () => {
		const { apron, store, bot } = await setup({ CONSENT: "on" });
		const message = apron.post("alice", "general", { text: "Mine to take back" });
		apron.react("alice", message.message_id!, ["📣"]);
		await bot.tick();
		apron.users.set("bob", { ...apron.users.get("bob")!, roles: ["admin"] });
		apron.react("bob", message.message_id!, ["📣"]);
		await bot.tick();
		expect(store.item(message.message_id!)?.publishers.sort()).toEqual(["alice", "bob"]);
		apron.react("alice", message.message_id!, []);
		await bot.tick();
		expect(store.item(message.message_id!)).toBeUndefined();

		const other = apron.post("bob", "general", { text: "Published by Alice, then declined by Bob" });
		apron.react("alice", other.message_id!, ["📣"]);
		await bot.tick();
		apron.react("bob", promptOf(apron, other.message_id!)!.message_id!, ["👍"]);
		await bot.tick();
		expect(store.item(other.message_id!)).toBeDefined();
		// The question is gone (a moderator deleted it): Bob's yes stays, and he says no on the post itself.
		apron.edit(promptOf(apron, other.message_id!)!.message_id!, { deleted: true, body: undefined });
		await bot.tick();
		expect(store.proposal(other.message_id!)).toMatchObject({ answer: "accepted", prompt_id: null });
		apron.react("bob", other.message_id!, ["🚫"]);
		await bot.tick();
		expect(store.item(other.message_id!)).toBeUndefined();
		// The no holds: Alice's reaction again doesn't publish it, or ask Bob again.
		apron.react("alice", other.message_id!, []);
		await bot.tick();
		apron.react("alice", other.message_id!, ["📣"]);
		await bot.tick();
		expect(store.item(other.message_id!)).toBeUndefined();
		expect([...apron.messages.values()].filter((post) => post.from.user_id === "pub" && !post.deleted && (post.reply_to as { message_id: string } | undefined)?.message_id === other.message_id)).toEqual([]);
		// Bob's own 📣 without the 🚫 takes it back.
		apron.react("bob", other.message_id!, ["📣"]);
		await bot.tick();
		expect(store.item(other.message_id!)).toBeDefined();
	});

	it("takes the author's 🚫 on their own post as the no, not 👎", async () => {
		const { apron, store, bot } = await setup();
		const message = apron.post("bob", "general", { text: "Thumbs" });
		apron.react("alice", message.message_id!, ["📣"]);
		await bot.tick();
		apron.react("bob", message.message_id!, ["👎"]);
		await bot.tick();
		expect(store.item(message.message_id!)).toBeDefined();
		apron.react("bob", message.message_id!, ["🚫"]);
		await bot.tick();
		expect(store.item(message.message_id!)).toBeUndefined();
	});

	it("keeps the author's answers on the question and on the post apart: a no on either wins, 🥷 on either hides the name", async () => {
		const { apron, store, bot } = await setup({ CONSENT: "on" });
		const message = apron.post("bob", "general", { text: "Two places to answer" });
		apron.react("alice", message.message_id!, ["📣"]);
		await bot.tick();
		const prompt = promptOf(apron, message.message_id!)!;
		apron.react("bob", prompt.message_id!, ["👍"]);
		await bot.tick();
		expect(store.item(message.message_id!)?.anonymous).toBe(false);
		// 🥷 on the post hides the name; taking it off shows it again.
		apron.react("bob", message.message_id!, ["🥷"]);
		await bot.tick();
		expect(store.item(message.message_id!)?.anonymous).toBe(true);
		apron.react("bob", message.message_id!, []);
		await bot.tick();
		expect(store.item(message.message_id!)?.anonymous).toBe(false);
		// 🚫 on the post wins over 👍 on the question, and another reaction on the question doesn't undo it.
		apron.react("bob", message.message_id!, ["🚫"]);
		await bot.tick();
		expect(store.item(message.message_id!)).toBeUndefined();
		apron.react("bob", prompt.message_id!, ["👍", "❤️"]);
		await bot.tick();
		expect(store.item(message.message_id!)).toBeUndefined();
		apron.react("bob", message.message_id!, []);
		await bot.tick();
		expect(store.item(message.message_id!)).toBeDefined();
	});

	it("doesn't count an old 🥷 on the post as an answer", async () => {
		const { apron, store, bot } = await setup({ CONSENT: "on" });
		const message = apron.post("bob", "general", { text: "Old ninja" });
		apron.react("bob", message.message_id!, ["🥷"]);
		await bot.tick();
		apron.react("alice", message.message_id!, ["📣"]);
		await bot.tick();
		apron.react("bob", message.message_id!, ["🥷", "❤️"]);
		await bot.tick();
		expect(store.item(message.message_id!)).toBeUndefined();
	});

	it("ends a proposal with no answer after 7 days, with its question", async () => {
		let now = Date.now();
		const { apron, store, bot } = await setup({ CONSENT: "on" }, { now: () => now });
		const message = apron.post("bob", "general", { text: "Never answered" });
		apron.react("alice", message.message_id!, ["📣"]);
		await bot.tick();
		const prompt = promptOf(apron, message.message_id!)!;
		now += 6 * 24 * 60 * 60 * 1000;
		await bot.tick();
		expect(store.proposal(message.message_id!)).toBeDefined();
		now += 2 * 24 * 60 * 60 * 1000;
		await bot.tick();
		expect(store.proposal(message.message_id!)).toBeUndefined();
		expect(apron.messages.get(prompt.message_id!)?.deleted).toBe(true);
	});
});

describe("role lists", () => {
	it("keeps guests out with !guest, by their user_id, without reading their roles", async () => {
		const { apron, store, bot } = await setup({ PUBLISH_ROLES: "!guest,!bot" });
		apron.addUser({ user_id: "guest_7", name: "Guest 7" }, "guest-token");
		apron.rooms.get("general")!.members.add("guest_7");
		const first = apron.post("bob", "general", { text: "Picked by a guest" });
		const second = apron.post("bob", "general", { text: "Picked by Bob" });
		apron.react("guest_7", first.message_id!, ["📣"]);
		apron.react("bob", second.message_id!, ["📣"]);
		await bot.tick();
		expect(store.item(first.message_id!)).toBeUndefined();
		expect(store.item(second.message_id!)).toBeDefined();
		// !bot reads Bob's roles, once: the published author's avatar comes from the same listing.
		expect(apron.sentBy("room_list").filter((frame) => frame.params.members).map((frame) => frame.params.user_id)).toEqual(["bob"]);
	});

	it("reads no one's roles for !guest alone", async () => {
		const { apron, store, bot } = await setup({ PUBLISH_ROLES: "!guest" });
		const message = apron.post("bob", "general", { text: "Picked by Bob" });
		apron.react("bob", message.message_id!, ["📣"]);
		await bot.tick();
		expect(store.item(message.message_id!)).toBeDefined();
		expect(apron.sentBy("room_list").filter((frame) => frame.params.members).map((frame) => frame.params.user_id)).toEqual(["bob"]);
	});

	it("keeps out a bot whose recorded object has no roles, with !bot", async () => {
		const { apron, store, bot } = await setup({ PUBLISH_ROLES: "!guest,!bot" });
		apron.addUser({ user_id: "otherbot", name: "Other bot", roles: ["bot"] }, "otherbot-token");
		apron.rooms.get("general")!.members.add("otherbot");
		const message = apron.post("bob", "general", { text: "Picked by a bot" });
		apron.react("otherbot", message.message_id!, ["📣"]);
		await bot.tick();
		expect(store.item(message.message_id!)).toBeUndefined();
	});

	it("keeps out the holders of a !role, and needs one of the roles listed", async () => {
		const { apron, store, bot } = await setup({ PUBLISH_ROLES: "admin,mod,!muted" });
		apron.addUser({ user_id: "carol", name: "Carol", roles: ["mod", "muted"] }, "carol-token");
		apron.rooms.get("general")!.members.add("carol");
		const one = apron.post("bob", "general", { text: "Carol's pick" });
		const two = apron.post("bob", "general", { text: "Bob's pick" });
		apron.react("carol", one.message_id!, ["📣"]);
		apron.react("bob", two.message_id!, ["📣"]);
		await bot.tick();
		expect(store.item(one.message_id!)).toBeUndefined();
		expect(store.item(two.message_id!)).toBeUndefined();
	});
});

describe("FEED_ARCHIVE_MAX_ITEMS", () => {
	it("deletes the oldest items past it, and keeps every item without it", async () => {
		const { apron, store, bot } = await setup({ FEED_ARCHIVE_MAX_ITEMS: "2" });
		const ids: string[] = [];
		for (const text of ["One", "Two", "Three"]) {
			const message = apron.post("alice", "general", { text });
			apron.react("alice", message.message_id!, ["📣"]);
			await bot.tick();
			ids.push(message.message_id!);
		}
		expect(ids.map((id) => Boolean(store.item(id)))).toEqual([false, true, true]);
		const { apron: other, store: all, bot: keeper } = await setup();
		for (const text of ["One", "Two", "Three"]) {
			const message = other.post("alice", "general", { text });
			other.react("alice", message.message_id!, ["📣"]);
			await keeper.tick();
		}
		expect(all.latestItems(10)).toHaveLength(3);
	});

	it("forgets the proposal of a deleted item, so it isn't published again, and still retracts its announcement", async () => {
		const { apron, store, bot } = await setup({ FEED_ARCHIVE_MAX_ITEMS: "1", CONSENT: "on", ANNOUNCE_ROOM: "news" }, { before: (apron) => apron.addRoom({ room_id: "news" }, ["alice"]) });
		apron.addUser({ user_id: "carol", name: "Carol", roles: ["admin"] }, "carol-token");
		apron.rooms.get("general")!.members.add("carol");
		const old = apron.post("bob", "general", { text: "Old post" });
		apron.react("alice", old.message_id!, ["📣"]);
		apron.react("carol", old.message_id!, ["📣"]);
		await bot.tick();
		const prompt = [...apron.messages.values()].find((message) => (message.reply_to as { message_id: string } | undefined)?.message_id === old.message_id)!;
		apron.react("bob", prompt.message_id!, ["👍"]);
		await bot.tick();
		expect(store.item(old.message_id!)).toBeDefined();
		const announced = store.announcement(old.message_id!)!;
		const newer = apron.post("alice", "general", { text: "Newer post" });
		apron.react("alice", newer.message_id!, ["📣"]);
		await bot.tick();
		expect(store.item(old.message_id!)).toBeUndefined();
		expect(store.proposal(old.message_id!)).toBeUndefined();
		apron.react("carol", old.message_id!, []);
		await bot.tick();
		expect(store.item(old.message_id!)).toBeUndefined();
		expect(store.item(newer.message_id!)).toBeDefined();
		apron.edit(old.message_id!, { deleted: true, body: undefined });
		await bot.tick();
		expect(apron.messages.get(announced.announcement_id)!.deleted).toBe(true);
	});
});
