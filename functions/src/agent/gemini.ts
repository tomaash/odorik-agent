export type GeminiFunctionCall = {
  id?: string;
  name?: string;
  args?: Record<string, unknown>;
};

export type GeminiPart = {
  text?: string;
  functionCall?: GeminiFunctionCall;
  thoughtSignature?: string;
  [key: string]: unknown;
};

export type GeminiContent = {
  role: "user" | "model";
  parts: GeminiPart[];
};

export type ModelUsage = {
  promptTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  totalTokens: number;
};

export type ModelTurn = {
  content: GeminiContent;
  usage: ModelUsage;
};

export interface AgentModel {
  generate(input: {
    systemInstruction: string;
    contents: GeminiContent[];
    tools: unknown[];
    toolMode: "AUTO" | "ANY" | "NONE";
    responseSchema?: unknown;
  }): Promise<ModelTurn>;
}

type GeminiPayload = {
  candidates?: Array<{ content?: GeminiContent }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    totalTokenCount?: number;
  };
  error?: { status?: string; message?: string };
};

const finalResponseSchema = {
  type: "OBJECT",
  properties: {
    answer: { type: "STRING" },
    citationIds: { type: "ARRAY", items: { type: "STRING" } },
    confidence: { type: "STRING", enum: ["high", "medium", "low"] },
    limitations: { type: "ARRAY", items: { type: "STRING" } },
  },
  required: ["answer", "citationIds", "confidence", "limitations"],
};

export const primaryAgentModel = "gemini-3.1-flash-lite";
export const fallbackAgentModel = "gemini-3.5-flash-lite";

// Best-effort cooldown shared by requests in this warm Functions instance.
const unavailableUntil = new Map<string, number>();
type Attempt = { model: string; outcome: string; latencyMs: number };
type Runtime = {
  fetch: typeof fetch;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  cooldowns: Map<string, number>;
};
const runtime: Runtime = {
  fetch: (...args) => fetch(...args), now: Date.now,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  random: Math.random, cooldowns: unavailableUntil,
};

class RequestFailure extends Error {
  constructor(message: string, readonly transient: boolean, readonly retryAfterMs = 0) {
    super(message);
  }
}

export class GeminiRestAgentModel implements AgentModel {
  readonly attempts: Attempt[] = [];
  lastModel: string;
  private deadline: number | undefined;
  constructor(
    private readonly apiKey: string,
    readonly model = primaryAgentModel,
    private readonly rt: Runtime = runtime,
  ) { this.lastModel = model; }

  async generate(input: Parameters<AgentModel["generate"]>[0]): Promise<ModelTurn> {
    // One budget for the whole agent instance, including all tool-loop turns.
    this.deadline ??= this.rt.now() + 100_000;
    const body = JSON.stringify({
      systemInstruction: { parts: [{ text: input.systemInstruction }] },
      contents: input.contents,
      ...(input.tools.length ? {
        tools: [{ functionDeclarations: input.tools }],
        toolConfig: { functionCallingConfig: { mode: input.toolMode } },
      } : {}),
      generationConfig: {
        temperature: 0,
        ...(input.toolMode === "ANY" && !input.responseSchema ? {} : {
          responseMimeType: "application/json",
          responseSchema: input.responseSchema || finalResponseSchema,
        }),
      },
    });
    let failure: Error = new Error("Gemini temporarily unavailable; please try again shortly.");
    const models = [...new Set([this.model, fallbackAgentModel])];
    for (const [modelIndex, model] of models.entries()) {
      if ((this.rt.cooldowns.get(model) || 0) > this.rt.now()) continue;
      const maxAttempts = modelIndex === 0 ? 3 : 1;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const remaining = this.deadline - this.rt.now();
        // Reserve enough time for the alternate model.
        const budget = remaining - (modelIndex === 0 && models.length > 1 ? 25_000 : 0);
        if (budget <= 0) break;
        const started = this.rt.now();
        try {
          const response = await this.rt.fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
            {
              method: "POST",
              headers: { "content-type": "application/json", "x-goog-api-key": this.apiKey },
              body,
              signal: AbortSignal.timeout(Math.max(1, Math.min(25_000, budget))),
            },
          );
          // Overloaded gateways can return HTML instead of JSON.
          const payload = await response.json().catch(() => ({})) as GeminiPayload;
          if (!response.ok) {
            const retryAfter = response.headers.get("retry-after");
            const seconds = retryAfter === null ? NaN : Number(retryAfter);
            const retryAfterMs = Number.isFinite(seconds) ? seconds * 1000
              : Math.max(0, Date.parse(retryAfter || "") - this.rt.now()) || 0;
            throw new RequestFailure(
              `Gemini ${payload.error?.status || response.status}: ${payload.error?.message || "agent request failed"}`,
              [408, 429, 500, 502, 503, 504].includes(response.status), retryAfterMs,
            );
          }
          const content = payload.candidates?.[0]?.content;
          if (!content?.parts?.length) throw new RequestFailure("Gemini returned an empty agent turn", false);
          this.lastModel = model;
          this.rt.cooldowns.delete(model);
          this.record(model, "success", started);
          const usage = payload.usageMetadata || {};
          return { content, usage: {
            promptTokens: Number(usage.promptTokenCount || 0),
            outputTokens: Number(usage.candidatesTokenCount || 0),
            thinkingTokens: Number(usage.thoughtsTokenCount || 0),
            totalTokens: Number(usage.totalTokenCount || 0),
          } };
        } catch (error) {
          const transient = error instanceof RequestFailure ? error.transient
            : error instanceof Error && ["TypeError", "TimeoutError", "AbortError"].includes(error.name);
          this.record(model, transient ? "transient_failure" : "permanent_failure", started);
          if (!transient) throw error;
          failure = error instanceof Error ? error : new Error(String(error));
          const delay = Math.max(
            1000 * 2 ** attempt + Math.floor(this.rt.random() * 500),
            error instanceof RequestFailure ? error.retryAfterMs : 0,
          );
          if (attempt + 1 >= maxAttempts || this.rt.now() + delay >= this.deadline - 25_000) {
            this.rt.cooldowns.set(model, this.rt.now() + Math.max(30_000, delay));
            break;
          }
          await this.rt.sleep(delay);
        }
      }
    }
    throw failure;
  }

  private record(model: string, outcome: string, started: number): void {
    const event = { model, outcome, latencyMs: this.rt.now() - started };
    this.attempts.push(event);
    // Never log prompts, response contents, or API keys.
    console.info("agent_model_attempt", event);
  }
}
