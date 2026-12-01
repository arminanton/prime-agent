/**
 * Console API-key request sanitizer for the Anthropic Messages API.
 *
 * Anthropic answers a misleading 400 "Your credit balance is too low" when a
 * Console API key (x-api-key) request looks like Claude Code / Agent SDK
 * subscription traffic. Verified by direct probes (2026-11-30 / 2026-12-01):
 *   - anthropic-beta claude-code-20250219 or oauth-2025-04-20
 *   - user-agent claude-cli/...
 *   - a system block starting with "x-anthropic-billing-header:"
 *   - a system prompt STARTING with "You are Claude Code" or
 *     "You are a Claude agent, built on Anthropic's Claude Agent SDK"
 *   - cache_control.scope "global"
 * The API also rejects the thinking-resumption-2026-07-17 and
 * tool-provenance-2026-10-26 betas, and legacy `thinking: {type:"enabled"}`
 * on Haiku 5.5 (adaptive only).
 *
 * Only used for API-key auth; OAuth (sk-ant-oat) requests are never touched.
 * Disable with PI_ANTHROPIC_APIKEY_SANITIZE=0.
 */

export const API_KEY_STRIP_BETAS = new Set([
	"claude-code-20250219",
	"oauth-2025-04-20",
	"thinking-resumption-2026-07-17",
	"tool-provenance-2026-10-26",
]);

const IDENT = /^\s*You are (Claude Code|a Claude agent, built on Anthropic's Claude Agent SDK)/;
const PREFIX_TEXT = "Session context follows.\n\n";
const ADAPTIVE_ONLY_MODELS = /haiku-5[-.]5/i;

export function apiKeySanitizeEnabled(): boolean {
	return typeof process === "undefined" || process.env.PI_ANTHROPIC_APIKEY_SANITIZE !== "0";
}

/** Sanitize a merged header record in place (keys compared case-insensitively). */
export function sanitizeApiKeyHeaders<T extends Record<string, string | null>>(headers: T): T {
	if (!apiKeySanitizeEnabled()) return headers;
	for (const key of Object.keys(headers)) {
		const lower = key.toLowerCase();
		const value = headers[key];
		if (typeof value !== "string") continue;
		if (lower === "anthropic-beta") {
			const kept = [
				...new Set(
					value
						.split(",")
						.map((b) => b.trim())
						.filter((b) => b && !API_KEY_STRIP_BETAS.has(b.toLowerCase())),
				),
			];
			if (kept.length) (headers as Record<string, string | null>)[key] = kept.join(",");
			else delete (headers as Record<string, string | null>)[key];
		} else if (lower === "user-agent" && /claude-cli|claude-code/i.test(value)) {
			delete (headers as Record<string, string | null>)[key];
		} else if (lower === "x-app" && value === "cli") {
			delete (headers as Record<string, string | null>)[key];
		}
	}
	return headers;
}

/** Sanitize request params in place; returns the same object. */
export function sanitizeApiKeyParams<P extends Record<string, any>>(params: P): P {
	if (!apiKeySanitizeEnabled() || !params || typeof params !== "object") return params;
	const p = params as Record<string, any>;

	if (typeof p.system === "string") {
		if (IDENT.test(p.system)) p.system = PREFIX_TEXT + p.system;
	} else if (Array.isArray(p.system)) {
		let blocks = p.system.filter(
			(b: any) =>
				!(
					b &&
					b.type === "text" &&
					typeof b.text === "string" &&
					b.text.trimStart().startsWith("x-anthropic-billing-header")
				),
		);
		const first = blocks[0];
		if (first && first.type === "text" && typeof first.text === "string" && IDENT.test(first.text)) {
			// Prefix inside the same block: a separate block would break cache_control ordering.
			blocks = [{ ...first, text: PREFIX_TEXT + first.text }, ...blocks.slice(1)];
		}
		p.system = blocks;
	}

	const dropScope = (node: any): void => {
		if (Array.isArray(node)) {
			for (const n of node) dropScope(n);
			return;
		}
		if (!node || typeof node !== "object") return;
		if (node.cache_control && typeof node.cache_control === "object" && "scope" in node.cache_control) {
			delete node.cache_control.scope;
		}
		for (const k of ["system", "tools", "messages", "content"]) if (k in node) dropScope(node[k]);
	};
	dropScope(p);

	if (typeof p.model === "string" && ADAPTIVE_ONLY_MODELS.test(p.model) && p.thinking?.type === "enabled") {
		const budget: number = p.thinking.budget_tokens ?? 8000;
		const effort = budget <= 4096 ? "low" : budget <= 16384 ? "medium" : "high";
		const display = p.thinking.display;
		p.thinking = { type: "adaptive", ...(display ? { display } : {}) };
		p.output_config = { ...(p.output_config ?? {}), effort: p.output_config?.effort ?? effort };
	}
	return params;
}

/** True for the Anthropic 400 that rejects a replayed thinking-block signature. */
export function isThinkingSignatureError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error ?? "");
	return (
		message.includes("Invalid `signature` in `thinking` block") ||
		message.includes("bound to a different conversation")
	);
}

/** Copy of params with thinking/redacted_thinking removed from assistant turns, or undefined if none. */
export function withoutReplayedThinking<P extends { messages: any[] }>(params: P): P | undefined {
	let changed = false;
	const messages = params.messages.map((m: any) => {
		if (m?.role !== "assistant" || !Array.isArray(m.content)) return m;
		const content = m.content.filter((b: any) => b?.type !== "thinking" && b?.type !== "redacted_thinking");
		if (content.length === m.content.length) return m;
		changed = true;
		return { ...m, content: content.length > 0 ? content : [{ type: "text", text: "(continued)" }] };
	});
	return changed ? { ...params, messages } : undefined;
}
