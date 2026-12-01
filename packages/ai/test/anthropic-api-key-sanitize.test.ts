import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { streamAnthropic } from "../src/providers/anthropic.js";
import {
	isThinkingSignatureError,
	sanitizeApiKeyHeaders,
	sanitizeApiKeyParams,
	withoutReplayedThinking,
} from "../src/providers/anthropic-api-key-sanitize.js";
import type { Context, Model } from "../src/types.js";
import { getFixtureModel } from "./fixture-models.js";

interface Captured {
	headers: IncomingMessage["headers"];
	body: any;
}

const SSE_OK = [
	'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"m","stop_reason":null,"usage":{"input_tokens":1,"output_tokens":0}}}\n\n',
	'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
	'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
	'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
	'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
	'event: message_stop\ndata: {"type":"message_stop"}\n\n',
].join("");

const SIG_ERROR = JSON.stringify({
	type: "error",
	error: {
		type: "invalid_request_error",
		message:
			"messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation.",
	},
});

let server: ReturnType<typeof createServer> | undefined;
afterEach(() => {
	server?.close();
	server = undefined;
});

async function startServer(
	reply: (n: number, c: Captured, res: ServerResponse) => void,
): Promise<{ url: string; seen: Captured[] }> {
	const seen: Captured[] = [];
	server = createServer((req, res) => {
		let raw = "";
		req.on("data", (d) => (raw += d));
		req.on("end", () => {
			const c = { headers: req.headers, body: JSON.parse(raw || "{}") };
			seen.push(c);
			reply(seen.length, c, res);
		});
	});
	await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
	return { url: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`, seen };
}

function ok(res: ServerResponse) {
	res.writeHead(200, { "content-type": "text/event-stream" });
	res.end(SSE_OK);
}

function model(url: string, id = "claude-sonnet-4-5", headers?: Record<string, string>): Model<"anthropic-messages"> {
	const base = getFixtureModel<"anthropic-messages">("anthropic", "claude-sonnet-4-5")!;
	return { ...base, id, provider: "anthropic", baseUrl: url, headers };
}

describe("Anthropic Console API-key sanitize (prime-agent provider)", () => {
	it("unit: strips subscription-only betas, claude-cli UA, x-app", () => {
		const h = sanitizeApiKeyHeaders({
			"anthropic-beta":
				"claude-code-20250219,oauth-2025-04-20,fine-grained-tool-streaming-2025-05-14,tool-provenance-2026-10-26",
			"user-agent": "claude-cli/2.1.281",
			"x-app": "cli",
			accept: "application/json",
		} as Record<string, string | null>);
		expect(h).toEqual({ "anthropic-beta": "fine-grained-tool-streaming-2025-05-14", accept: "application/json" });
	});

	it("unit: billing block dropped, identity prefixed in place, scope removed, haiku-5-5 adaptive", () => {
		const p: any = sanitizeApiKeyParams({
			model: "claude-haiku-5-5",
			thinking: { type: "enabled", budget_tokens: 2000 },
			system: [
				{ type: "text", text: "x-anthropic-billing-header: cc_version=1; cc_entrypoint=cli;" },
				{
					type: "text",
					text: "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
					cache_control: { type: "ephemeral", scope: "global" },
				},
			],
			messages: [{ role: "user", content: "hi" }],
		});
		expect(p.system).toHaveLength(1);
		expect(p.system[0].text.startsWith("Session context follows.\n\nYou are a Claude agent")).toBe(true);
		expect(p.system[0].cache_control).toEqual({ type: "ephemeral" });
		expect(p.thinking).toEqual({ type: "adaptive" });
		expect(p.output_config.effort).toBe("low");
	});

	it("unit: signature error detection and thinking removal", () => {
		expect(isThinkingSignatureError(new Error(SIG_ERROR))).toBe(true);
		expect(isThinkingSignatureError(new Error("overloaded"))).toBe(false);
		const healed = withoutReplayedThinking({
			messages: [
				{ role: "user", content: "a" },
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "x", signature: "s" },
						{ type: "text", text: "b" },
					],
				},
			],
		});
		expect(healed?.messages[1].content).toEqual([{ type: "text", text: "b" }]);
		expect(withoutReplayedThinking({ messages: [{ role: "user", content: "a" }] })).toBeUndefined();
	});

	it("wire: API-key request carries no Claude Code markers even if model headers add them", async () => {
		const { url, seen } = await startServer((_n, _c, res) => ok(res));
		const ctx: Context = {
			systemPrompt: "You are Claude Code, Anthropic's official CLI for Claude.\nBe terse.",
			messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
		};
		const s = streamAnthropic(
			model(url, "claude-sonnet-4-5", { "anthropic-beta": "claude-code-20250219", "user-agent": "claude-cli/9" }),
			ctx,
			{ apiKey: "sk-ant-api03-test" },
		);
		const result = await s.result();
		expect(result.stopReason).toBe("stop");
		const h = seen[0].headers;
		expect(String(h["anthropic-beta"] ?? "")).not.toContain("claude-code-20250219");
		expect(String(h["user-agent"] ?? "")).not.toMatch(/claude-cli/);
		expect(h["x-api-key"]).toBe("sk-ant-api03-test");
		expect(seen[0].body.system[0].text.startsWith("Session context follows.")).toBe(true);
	});

	it("wire: haiku 5.5 with thinking sends adaptive, not enabled", async () => {
		const { url, seen } = await startServer((_n, _c, res) => ok(res));
		const base = model(url, "claude-haiku-5-5");
		const s = streamAnthropic(
			{ ...base, reasoning: true },
			{ messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
			{
				apiKey: "sk-ant-api03-test",
				thinkingEnabled: true,
				thinkingBudgetTokens: 2048,
			},
		);
		await s.result();
		expect(seen[0].body.thinking?.type).toBe("adaptive");
	});

	it("wire: thinking-signature 400 is healed by one retry without replayed thinking", async () => {
		const { url, seen } = await startServer((n, _c, res) => {
			if (n === 1) {
				res.writeHead(400, { "content-type": "application/json" });
				res.end(SIG_ERROR);
			} else ok(res);
		});
		const ctx: Context = {
			messages: [
				{ role: "user", content: "first", timestamp: Date.now() },
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "plan", thinkingSignature: "sig-from-other-conversation" },
						{ type: "text", text: "answer" },
					],
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: Date.now(),
				},
				{ role: "user", content: "again", timestamp: Date.now() },
			],
		};
		const result = await streamAnthropic(model(url), ctx, { apiKey: "sk-ant-api03-test" }).result();
		expect(result.stopReason).toBe("stop");
		expect(seen).toHaveLength(2);
		expect(JSON.stringify(seen[0].body.messages)).toContain('"thinking"');
		expect(JSON.stringify(seen[1].body.messages)).not.toContain('"type":"thinking"');
	});

	it("wire: OAuth token path is not sanitized", async () => {
		const { url, seen } = await startServer((_n, _c, res) => ok(res));
		await streamAnthropic(
			model(url),
			{ messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
			{
				apiKey: "sk-ant-oat01-test",
			},
		).result();
		expect(String(seen[0].headers["anthropic-beta"])).toContain("claude-code-20250219");
		expect(seen[0].body.system[0].text).toBe("You are Claude Code, Anthropic's official CLI for Claude.");
	});
});
