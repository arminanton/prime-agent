import type { Api, Model } from "@earendil-works/pi-ai";

/** Keep Copilot's transport families stable when a public catalog has stale API metadata. */
export function normalizeCopilotModelApi(model: Model<Api>, options?: { synthesized?: boolean }): Model<Api> {
	if (model.provider !== "github-copilot") return model;

	const id = model.id.toLowerCase();
	const olderGpt = /^gpt-(?:3|4|4o)(?:[.-]|$)/.test(id);
	const gptVersion = /^gpt-(\d+)(?:[.-]|$)/.exec(id);
	let api = model.api;
	if (id.startsWith("claude-")) {
		api = "anthropic-messages";
	} else if (id.startsWith("gemini-") || id.startsWith("kimi-") || olderGpt) {
		api = "openai-completions";
	} else if (
		/^grok-4\.(5|6)(?:[.-]|$)/.test(id) ||
		id.startsWith("mai-code-") ||
		(gptVersion && Number(gptVersion[1]) >= 5)
	) {
		api = "openai-responses";
	}

	if (options?.synthesized && olderGpt) {
		// A newer GPT template cannot describe an older model's reasoning support.
		const { compat: _compat, thinkingLevelMap: _thinkingLevelMap, ...rest } = model;
		return { ...rest, api, reasoning: false };
	}

	if (api === model.api) return model;
	// Compatibility flags belong to the old transport, not the model family.
	const { compat: _staleCompat, ...rest } = model;
	return { ...rest, api };
}
