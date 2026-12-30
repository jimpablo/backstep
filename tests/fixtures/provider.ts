import type { ExtensionAPI } from "@step-harness/coding-agent";

export default function provider(pi: ExtensionAPI): void {
  pi.registerProvider("scripted", {
    name: "Scripted test model",
    baseUrl: process.env.BACKSTEP_TEST_MODEL_URL!,
    apiKey: "test-only",
    api: "openai-completions",
    models: [{
      id: "scripted",
      name: "Scripted test model",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 4096,
    }],
  });
  if (process.env.BACKSTEP_TEST_DIAGNOSIS_MODEL !== "0") {
    pi.registerProvider("diagnosis", {
      name: "Scripted Step 5",
      baseUrl: process.env.BACKSTEP_TEST_MODEL_URL!,
      apiKey: "test-only",
      api: "openai-completions",
      models: [{
        id: "step-5",
        name: "Scripted Step 5",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 4096,
      }],
    });
  }
}
