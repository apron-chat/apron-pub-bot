/** Small text helpers: escaping, HTML to plain text, truncation, and redaction. */

export function escapeXml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		// Characters that XML 1.0 does not allow, even escaped.
		.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, "");
}

export const escapeHtml = escapeXml;

const NAMED_ENTITIES: Record<string, string> = {
	amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", hellip: "…", mdash: "—", ndash: "–",
	lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", copy: "©", reg: "®", trade: "™", middot: "·", bull: "•",
};

export function decodeEntities(text: string): string {
	return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, entity: string) => {
		if (entity[0] === "#") {
			const code = entity[1] === "x" || entity[1] === "X" ? Number.parseInt(entity.slice(2), 16) : Number.parseInt(entity.slice(1), 10);
			return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
		}
		return NAMED_ENTITIES[entity.toLowerCase()] ?? whole;
	});
}

/** HTML (or text with entities) as plain text on one line. Scripts and styles go with their content. */
export function htmlToText(html: string): string {
	const stripped = html
		.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ")
		.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
		.replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|blockquote)>/gi, " ")
		.replace(/<[^>]*>/g, "");
	return decodeEntities(stripped).replace(/\s+/g, " ").trim();
}

/** At most `max` characters, cut at a word where one is near, with an ellipsis. */
export function truncate(text: string, max: number): string {
	const chars = Array.from(text);
	if (chars.length <= max) return text;
	const cut = chars.slice(0, max - 1).join("");
	const space = cut.lastIndexOf(" ");
	return `${space > max * 0.6 ? cut.slice(0, space) : cut}…`;
}

/** Text that CommonMark shows as written inside link text: the brackets and emphasis markers escaped. */
export function escapeMarkdown(text: string): string {
	return text.replace(/([\\`*_[\]<>#|~])/g, "\\$1");
}

/** Only `http:` and `https:` URLs, so a feed cannot put `javascript:` into a message. */
export function safeUrl(raw: string | undefined, base?: string): string | undefined {
	if (!raw) return undefined;
	try {
		const url = new URL(raw.trim(), base);
		return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : undefined;
	} catch {
		return undefined;
	}
}

/**
 * A feed URL as the bot shows it in chat: without its user name and
 * password, and with the values of its query parameters hidden, since
 * private feeds often carry their key there.
 */
export function redactUrl(raw: string): string {
	try {
		const url = new URL(raw);
		const hadCredentials = Boolean(url.username || url.password);
		url.username = "";
		url.password = "";
		for (const key of [...url.searchParams.keys()]) url.searchParams.set(key, "…");
		const shown = url.toString().replace(/%E2%80%A6/g, "…");
		return hadCredentials ? shown.replace("://", "://…@") : shown;
	} catch {
		return "(invalid URL)";
	}
}

/** The first line of a message, for a feed item's title. */
export function titleFrom(text: string, max = 80): string {
	const line = text.split("\n").map((part) => part.trim()).find(Boolean) ?? "";
	const plain = line.replace(/^#+\s*/, "").replace(/[*_`~]/g, "");
	return truncate(plain, max);
}

/** A short, stable hash, for keys and request IDs. */
export async function shortHash(text: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
	return Array.from(digest.subarray(0, 9), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
