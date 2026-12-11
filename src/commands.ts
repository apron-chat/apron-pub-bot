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

export function helpText(botId: string, publishEmoji: string, confirmEmoji: string): string {
	return [
		`React to a message with ${publishEmoji} to publish it to my RSS feed. I confirm with ${confirmEmoji}. Remove every ${publishEmoji} to take it down again.`,
		"",
		"Commands:",
		`- \`@${botId} feed add <url> [#room]\`: post the feed's new entries in this room, or in #room`,
		`- \`@${botId} feed remove <url or number> [#room]\`: stop posting a feed`,
		`- \`@${botId} feed list [#room]\`: list the feeds that I post here`,
		`- \`@${botId} feed url\`: where my own feed is`,
	].join("\n");
}
