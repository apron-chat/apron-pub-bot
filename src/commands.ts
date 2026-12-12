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
	| { kind: "help" };

/**
 * Removes the mentions of the bot (`@id`, protocol Appendix A.3) and reads
 * the rest as a command. Returns help for anything else, so a mention is
 * always answered.
 */
export function parseCommand(text: string, botId: string): Command {
	const mention = `@${botId}`;
	const words = text
		.trim()
		.split(/\s+/)
		// Mentions of the bot are whole words, perhaps with a colon or comma after them.
		.filter((word) => word && word.replace(/[:,]$/, "") !== mention)
		// Clients may wrap a URL in <…> or backticks.
		.map((word) => word.replace(/^[<`]+|[>`]+$/g, ""));
	// Skip words before the command, such as "hey" or a colon after the mention.
	const start = words.findIndex((word) => KEYWORDS.has(word.toLowerCase()));
	const [first, second, ...rest] = words.slice(Math.max(0, start)).map((word, index) => (index < 2 ? word.toLowerCase() : word));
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
	/** Empty: anyone. */
	publishRoles: readonly string[];
	commandRoles: readonly string[];
	/** The public feed's URL; absent for a private feed or before the bot knows its address. */
	feedUrl?: string;
	announceRoom?: string;
}

/** Who may do something, from a role list: "anyone", or "`admin` and `mod`". */
function who(roles: readonly string[]): string {
	if (!roles.length) return "anyone";
	const names = roles.map((role) => `\`${role}\``);
	return names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The reply to `@bot help`, and to any mention that is not a command. Lines follow the configuration. */
export function helpText(options: HelpOptions): string {
	const mention = `@${options.botId}`;
	const lines = [
		options.feedUrl ? `I publish picked messages from this server as an RSS feed: ${options.feedUrl}` : "I publish picked messages from this server as an RSS feed.",
		"",
		`**Publishing** (${who(options.publishRoles)}):`,
		`- React ${options.publishEmoji} to publish the whole message, with its author and a link back to it.`,
	];
	if (options.linkEmoji) lines.push(`- React ${options.linkEmoji} to share only the first link in the message, with its preview.`);
	lines.push(`- I confirm with ${options.confirmEmoji}. Remove your reaction to take it down again.`);
	if (options.announceRoom) lines.push(`- I also post what I publish in #${options.announceRoom}.`);
	lines.push(
		"",
		`**Following other feeds** (${who(options.commandRoles)} can add and remove):`,
		`- \`${mention} feed add <url> [#room]\`: post the feed's new entries in this room, or in #room`,
		`- \`${mention} feed remove <url or number> [#room]\`: stop posting a feed`,
		`- \`${mention} feed list [#room]\`: list the feeds that I post here`,
		`- \`${mention} feed url\`: where my own feed is`,
		`- \`${mention} help\`: this message`,
	);
	return lines.join("\n");
}
