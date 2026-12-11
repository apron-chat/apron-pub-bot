/**
 * The consumer side of Apron's push kind `webhook` (protocol §4.9.4), which
 * follows Standard Webhooks: check a call's `v2a` (Ed25519) signature, and
 * answer the endpoint verification. WebCrypto only.
 *
 * - `v2a` signs SHA-256(`endpoint_id.webhook-id.webhook-timestamp.body`).
 * - The verification answer is `v2a,` and base64(HMAC-SHA256(verification_key,
 *   challenge)), where verification_key = HMAC-SHA256(public key bytes + "." +
 *   endpoint_id, "wev-v1").
 */

const encoder = new TextEncoder();

export const PUBLIC_KEY_PREFIX = "whpk_";
/** Refuse a `webhook-timestamp` more than this far from our clock (recipes/bot.md step 11). */
export const TIMESTAMP_TOLERANCE_S = 5 * 60;

export function base64Encode(bytes: Uint8Array): string {
	let text = "";
	for (const byte of bytes) text += String.fromCharCode(byte);
	return btoa(text);
}

export function base64Decode(text: string): Uint8Array<ArrayBuffer> | null {
	if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) return null;
	try {
		return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
	} catch {
		return null;
	}
}

/** The raw 32 bytes of a `whpk_` key, or null. */
export function publicKeyBytes(key: string): Uint8Array<ArrayBuffer> | null {
	if (!key.startsWith(PUBLIC_KEY_PREFIX)) return null;
	const bytes = base64Decode(key.slice(PUBLIC_KEY_PREFIX.length));
	return bytes?.byteLength === 32 ? bytes : null;
}

async function hmac(key: Uint8Array<ArrayBuffer>, message: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
	const imported = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	return new Uint8Array(await crypto.subtle.sign("HMAC", imported, message));
}

export type SignatureCheck = "valid" | "invalid" | "unknown_key";

/**
 * Checks a `webhook-signature` header against the server's `whpk_` keys.
 * `unknown_key` means that no signature verified and the keys may be stale,
 * so the caller can refresh them once and check again.
 */
export async function checkSignature(input: {
	keys: readonly string[];
	endpointId: string;
	webhookId: string | null;
	timestamp: string | null;
	signature: string | null;
	body: string;
	nowMs?: number;
}): Promise<SignatureCheck> {
	const { webhookId, timestamp, signature } = input;
	if (!webhookId || !timestamp || !signature || !/^\d{1,12}$/.test(timestamp)) return "invalid";
	const now = Math.floor((input.nowMs ?? Date.now()) / 1000);
	if (Math.abs(now - Number(timestamp)) > TIMESTAMP_TOLERANCE_S) return "invalid";
	const digest = await crypto.subtle.digest("SHA-256", encoder.encode(`${input.endpointId}.${webhookId}.${timestamp}.${input.body}`));
	const keys = input.keys.map(publicKeyBytes).filter((key): key is Uint8Array<ArrayBuffer> => key !== null);
	let sawV2a = false;
	for (const entry of signature.split(" ")) {
		const comma = entry.indexOf(",");
		if (comma < 0 || entry.slice(0, comma) !== "v2a") continue;
		const bytes = base64Decode(entry.slice(comma + 1));
		if (bytes?.byteLength !== 64) continue;
		sawV2a = true;
		for (const raw of keys) {
			const key = await crypto.subtle.importKey("raw", raw, { name: "Ed25519" }, false, ["verify"]);
			if (await crypto.subtle.verify("Ed25519", key, bytes, digest)) return "valid";
		}
	}
	return sawV2a ? "unknown_key" : "invalid";
}

/** The `webhook-challenge-response` for one of the server's keys. */
export async function verificationResponse(publicKey: string, endpointId: string, challenge: string): Promise<string | null> {
	const raw = publicKeyBytes(publicKey);
	if (!raw) return null;
	const id = encoder.encode(`.${endpointId}`);
	const endpointKey = new Uint8Array(raw.length + id.length);
	endpointKey.set(raw);
	endpointKey.set(id, raw.length);
	const verificationKey = await hmac(endpointKey, encoder.encode("wev-v1"));
	return `v2a,${base64Encode(await hmac(verificationKey, encoder.encode(challenge)))}`;
}
