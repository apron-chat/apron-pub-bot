import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkSignature } from "../src/webhook.ts";

// The example call of PROTOCOL.md §4.9.4, with its body exactly as shown there.
const body = readFileSync(new URL("./fixtures/protocol-webhook-example.json", import.meta.url), "utf8");
const example = {
	keys: ["whpk_UGPbZjhyIvQnydGh/Q+Wb1vVexqu0D1rOnceurAF15k="],
	endpointId: "wh_4f2kQ9xT",
	webhookId: "msg_1724803200042_4f2kQ9xT",
	timestamp: "1724803201",
	signature: "v2a,WVRZhe9Ens9ZXO3mhgMat8K0m5/l2uyIRzFBHL06yDsaNJ9bWFpZ6RjnpilhbHqo6D1kOJKLnvGGMX3CE4VqAg==",
	body,
	nowMs: 1724803201000,
};

describe("checkSignature", () => {
	it("verifies the protocol's example call", async () => {
		expect(await checkSignature(example)).toBe("valid");
	});

	it("refuses another endpoint, a changed body, or an old timestamp", async () => {
		expect(await checkSignature({ ...example, endpointId: "wh_other" })).toBe("unknown_key");
		expect(await checkSignature({ ...example, body: body.replace("tomorrow", "today") })).toBe("unknown_key");
		expect(await checkSignature({ ...example, nowMs: 1724803201000 + 6 * 60_000 })).toBe("invalid");
		expect(await checkSignature({ ...example, signature: "v1,abc" })).toBe("invalid");
	});
});
