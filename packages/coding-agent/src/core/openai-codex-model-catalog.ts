import type { Api, Model, ThinkingLevelMap } from "@earendil-works/pi-ai";

interface NativeModel {
	slug?: unknown;
	display_name?: unknown;
	context_window?: unknown;
	max_context_window?: unknown;
	max_output_tokens?: unknown;
	visibility?: unknown;
	supported_in_api?: unknown;
	input_modalities?: unknown;
	supported_reasoning_levels?: unknown;
	service_tiers?: unknown;
}
// API documentation supplies a planning budget when the OAuth catalog omits output maxima.
// This is not a verified ChatGPT output cap.
const publishedOutputBudget = (id: string) => (/^gpt-(?:6(?:\.1)?-|5\.6-|5\.5$)/.test(id) ? 128000 : undefined);

export function decodeCodexCatalog(value: unknown, existing: Model<Api>[], baseUrl: string): Model<Api>[] {
	if (!value || typeof value !== "object" || !("models" in value) || !Array.isArray(value.models)) {
		throw new Error("Invalid OpenAI Codex model catalog");
	}
	const models: Model<Api>[] = [];
	for (const raw of value.models) {
		if (!raw || typeof raw !== "object") continue;
		const native = raw as NativeModel;
		if (
			typeof native.slug !== "string" ||
			!native.slug ||
			native.supported_in_api === false ||
			(native.visibility === "hide" && native.slug !== "gpt-5.5")
		)
			continue;
		const previous = existing.find((model) => model.provider === "openai-codex" && model.id === native.slug);
		const windows = [native.context_window, native.max_context_window].filter(
			(limit): limit is number => typeof limit === "number" && Number.isFinite(limit) && limit > 0,
		);
		const contextWindow = windows.length ? Math.max(...windows) : previous?.contextWindow;
		if (!contextWindow) continue;
		const levels = Array.isArray(native.supported_reasoning_levels)
			? native.supported_reasoning_levels.flatMap((level) =>
					level && typeof level === "object" && "effort" in level && typeof level.effort === "string"
						? [level.effort]
						: [],
				)
			: [];
		const thinkingLevelMap: ThinkingLevelMap = { off: levels.includes("none") ? "none" : null };
		for (const level of ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const) {
			thinkingLevelMap[level] = levels.includes(level) ? level : null;
		}
		const output =
			typeof native.max_output_tokens === "number" && native.max_output_tokens > 0
				? native.max_output_tokens
				: (publishedOutputBudget(native.slug) ?? previous?.maxTokens ?? 32000);
		const model: Model<"openai-codex-responses"> = {
			id: native.slug,
			name: typeof native.display_name === "string" ? native.display_name : native.slug,
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl,
			reasoning: levels.length > 0,
			thinkingLevelMap,
			...(Array.isArray(native.service_tiers)
				? {
						nativeServiceTiers: native.service_tiers.flatMap((tier) =>
							tier && typeof tier === "object" && "id" in tier && typeof tier.id === "string" ? [tier.id] : [],
						),
					}
				: {}),
			input:
				Array.isArray(native.input_modalities) && native.input_modalities.includes("image")
					? ["text", "image"]
					: ["text"],
			cost: previous?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow,
			maxTokens: output,
		};
		models.push(model);
	}
	return models;
}
