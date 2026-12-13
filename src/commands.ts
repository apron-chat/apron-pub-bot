/**
 * Commands that people give the bot by mentioning it, such as
 * `@publicist feed add https://example.com/feed.xml`.
 */

const KEYWORDS = new Set(["feed", "feeds", "published", "rss", "help"]);

export type Command =
	| { kind: "feed_add"; url: string; roomId?: string }
	| { kind: "feed_remove"; target: string; roomId?: string }
	| { kind: "feed_list"; roomId?: string }
	| { kind: "published" }
	| { kind: "help" }
	| { kind: "none" };

/**
 * Reads the command that follows a mention of the bot (`@id`, protocol
 * Appendix A.3). A command word with arguments it can't use gets help; a
 * mention with no command after it gets none, so talk about the bot is left
 * alone.
 */
export function parseCommand(text: string, botId: string): Command {
	const mention = `@${botId}`;
	// Mentions of the bot are whole words, perhaps with a colon or comma after them.
	const isMention = (word: string) => word.replace(/[:,]$/, "") === mention;
	const all = text.trim().split(/\s+/).filter(Boolean);
	// A command follows a mention of the bot ("@pub help", "hey @pub: feed list"). Any other
	// mention, such as "now that we have @pub, we can set up a feed" or "help @pub", is talk
	// about the bot: it gets no reply.
	const keyword = (word: string | undefined) => word !== undefined && KEYWORDS.has(word.toLowerCase().replace(/[?!.:,]+$/, ""));
	const start = all.findIndex((word, index) => !isMention(word) && keyword(word) && index > 0 && isMention(all[index - 1]));
	if (start < 0) return { kind: "none" };
	const words = all
		.slice(start)
		.filter((word) => !isMention(word))
		// Clients may wrap a URL in <…> or backticks.
		.map((word) => word.replace(/^[<`]+|[>`]+$/g, ""));
	const [first, second, ...rest] = words.map((word, index) => (index < 2 ? word.toLowerCase().replace(/[?!.:,]+$/, "") : word));
	const room = (args: string[]) => args.find((word) => word.startsWith("#") && word.length > 1)?.slice(1);
	const plain = (args: string[]) => args.filter((word) => !(word.startsWith("#") && word.length > 1));
	if (first === "feed" || first === "feeds") {
		if ((second === "add" || second === "follow" || second === "subscribe") && plain(rest)[0]) return { kind: "feed_add", url: plain(rest)[0], roomId: room(rest) };
		if ((second === "remove" || second === "rm" || second === "unfollow" || second === "unsubscribe") && plain(rest)[0]) return { kind: "feed_remove", target: plain(rest)[0], roomId: room(rest) };
		if (second === "list" || second === "ls" || (second === undefined && first === "feeds")) return { kind: "feed_list", roomId: room(rest) };
		if (second === "url") return { kind: "published" };
	}
	if (first === "published" || first === "rss") return { kind: "published" };
	return { kind: "help" };
}

export interface HelpOptions {
	botId: string;
	publishEmoji: string;
	/** Absent when LINK_EMOJI is "none". */
	linkEmoji?: string;
	confirmEmoji: string;
	/** The author's answers, where someone else's message waits for its author's consent (CONSENT). */
	consent?: { accept: string; decline: string; anonymous: string };
	/** Empty: anyone. */
	publishRoles: readonly string[];
	commandRoles: readonly string[];
	/** The public feed's URL; absent for a private feed or before the bot knows its address. */
	feedUrl?: string;
	/** Whether entries link back to the message (ITEM_LINKS). */
	itemLinks: boolean;
	/** Left out inside the announce room, whose own messages are not announced again. */
	announceRoom?: string;
	/** Whether messages in the room that asked may be published (PUBLISH_ROOMS, PUBLISH_PRIVATE). */
	publishesHere: boolean;
}

/** `a`, `a or b`, `a, b or c`. */
function either(names: readonly string[], word: string): string {
	return names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} ${word} ${names[names.length - 1]}`;
}

/**
 * Who may do something, from a role list (config.ts parseRoles): "anyone",
 * "people with the role `admin` or `mod`", "anyone but guests", and so on.
 * Any one listed role is enough; a `!role` keeps its holders out.
 */
export function who(roles: readonly string[]): string {
	const allowed = roles.filter((role) => !role.startsWith("!"));
	// Bots are always kept out, so `!bot` says nothing more.
	const denied = roles.filter((role) => role.startsWith("!") && role !== "!bot").map((role) => role.slice(1));
	const base = allowed.length ? `people with the role ${either(allowed.map((role) => `\`${role}\``), "or")}` : "anyone";
	if (!denied.length) return base;
	return `${base} but ${either(denied.map((role) => (role === "guest" ? "guests" : `people with the role \`${role}\``)), "and")}`;
}

/** The reply to `@bot help`, and to any mention that is not a command. Lines follow the configuration. */
export function helpText(options: HelpOptions): string {
	const mention = `@${options.botId}`;
	const lines = [
		options.feedUrl ? `I publish picked messages from this server as an RSS feed: ${options.feedUrl}` : "I publish picked messages from this server as an RSS feed.",
		"",
		`**Publishing** (${who(options.publishRoles)}):`,
	];
	if (!options.publishesHere) lines.push("- Messages in this room can't be published.");
	lines.push(`- React ${options.publishEmoji} to publish the whole message, with its author${options.itemLinks ? " and a link back to it" : ""}.`);
	if (options.linkEmoji) lines.push(`- React ${options.linkEmoji} to share only the first link in the message, with its preview.`);
	if (options.consent) lines.push(`- Someone else's message waits for its author: I ask them, and they answer by reacting to my question with ${options.consent.accept} (yes), ${options.consent.decline} (no) or ${options.consent.anonymous} (yes, without their name). They can change their answer later.`);
	lines.push(`- I confirm with ${options.confirmEmoji}. It stays published until everyone who reacted takes their reaction off.`);
	if (options.announceRoom) lines.push(`- I also post what I publish in #${options.announceRoom}.`);
	lines.push(
		"",
		`**Feeds** (${who(options.commandRoles)} can add and remove):`,
		`- \`${mention} feed add <url> [#room]\`: post the feed's new entries in this room, or in another room`,
		`- \`${mention} feed remove <url or number> [#room]\`: stop posting a feed`,
		`- \`${mention} feed list [#room]\`: list the feeds that I post here`,
		`- \`${mention} feed url\`: where my own feed is`,
		`- \`${mention} help\`: this message`,
	);
	return lines.join("\n");
}
