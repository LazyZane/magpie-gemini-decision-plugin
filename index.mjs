import { createDecisionFetch, settings, apiKeyOf, PROVIDER, MODELS } from "./adapter.mjs";

const models = Object.fromEntries(MODELS.map((id, index) => [
  id,
  {
    id,
    name: `Gemini Decision ${index + 1} · Adapter`,
    decides: true,
    tool_call: false,
    reasoning: false,
    limit: { context: 0, output: 0 },
    modalities: { input: ["text", "image", "audio", "video", "pdf"], output: ["text"] },
  },
]));

// Magpie invokes every function exported by the entry point as a plugin factory.
export const GeminiDecisionPlugin = async (_input, options = {}) => {
  const config = settings(options);
  return {
    async config(value) {
      value.provider ??= {};
      value.provider[PROVIDER] = {
        name: "Gemini Decision Adapter", npm: "@ai-sdk/openai-compatible",
        api: config.baseURL, decide: true, models,
      };
    },
    auth: {
      provider: PROVIDER,
      methods: [{ type: "api", label: "Gemini Decisions API key" }],
      async loader(getAuth) {
        const apiKey = apiKeyOf(await getAuth());
        if (!apiKey) return {};
        return { baseURL: config.baseURL, apiKey, fetch: createDecisionFetch({ ...config, getAuth }) };
      },
    },
    // Retain the API and capabilities Magpie normalized from the config hook.
    provider: { id: PROVIDER, async models(provider) { return provider.models; } },
  };
};
