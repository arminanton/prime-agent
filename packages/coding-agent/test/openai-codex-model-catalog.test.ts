import { getSupportedThinkingLevels, supportsServiceTier } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { decodeCodexCatalog } from "../src/core/openai-codex-model-catalog.js";

describe("native Codex catalog", () => {
	it("imports entitled native IDs and preserves exact maximum context and effort metadata", () => {
		const models = decodeCodexCatalog(
			{
				models: [
					{
						slug: "gpt-6.1-sol",
						context_window: 272000,
						max_context_window: 872000,
						supported_reasoning_levels: [{ effort: "low" }, { effort: "max" }, { effort: "ultra" }],
						input_modalities: ["text", "image"],
						service_tiers: [{ id: "priority", name: "Fast" }],
					},
					{
						slug: "gpt-5.5",
						visibility: "hide",
						context_window: 272000,
						service_tiers: [],
						additional_speed_tiers: ["fast"],
					},
					{ slug: "gpt-reserve", visibility: "hide", max_context_window: 872000 },
					{ slug: "not-entitled", supported_in_api: false, context_window: 872000 },
				],
			},
			[],
			"https://chatgpt.com/backend-api",
		);
		expect(models.map((model) => model.id)).toEqual(["gpt-6.1-sol", "gpt-5.5"]);
		expect(models[0].contextWindow).toBe(872000);
		expect(models[0].maxTokens).toBe(128000);
		expect(models[1].contextWindow).toBe(272000);
		expect(getSupportedThinkingLevels(models[0])).toEqual(["low", "max", "ultra"]);
		expect(supportsServiceTier(models[0], "priority")).toBe(true);
		expect(supportsServiceTier(models[0], "fast")).toBe(true);
		expect(supportsServiceTier(models[1], "fast")).toBe(false);
		expect(supportsServiceTier(models[1], "priority")).toBe(true);
	});
	it("prefers explicitly advertised output limits without confusing truncation with output", () => {
		const [model] = decodeCodexCatalog(
			{
				models: [
					{
						slug: "gpt-6-sol",
						max_context_window: 872000,
						max_output_tokens: 64000,
						truncation_policy: { limit: 10000 },
					},
				],
			},
			[],
			"https://chatgpt.com/backend-api",
		);
		expect(model.maxTokens).toBe(64000);
	});
});
