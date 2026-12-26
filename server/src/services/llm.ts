import { config } from "../config";

/**
 * The ONE place the app talks to an LLM (Groq today, any OpenAI-compatible
 * endpoint tomorrow). Everything else - chat moderation (M5), commentary and
 * Ask (M6) - goes through this module so there is a single surface for:
 *
 *  - credentials + model selection (config)
 *  - hard timeouts (the LLM must never block the ball feed)
 *  - never throwing: callers get a result object and decide on fallbacks
 *  - prompt-injection care: user text is always passed as a separate,
 *    clearly-delimited USER message, never spliced into the system prompt
 */

export interface LlmResult {
  ok: boolean;
  /** Model output (empty when ok is false). */
  text: string;
  /** Machine-readable failure reason (missing_key | timeout | http | parse). */
  error?: string;
}

export interface LlmRequest {
  system: string;
  user: string;
  maxTokens?: number;
  /** Ask for a JSON object response (Groq json mode). */
  json?: boolean;
}

const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";

export function hasLlm(): boolean {
  return Boolean(config.groqApiKey);
}

/**
 * Call the chat-completions API. Resolves (never rejects) so callers can
 * always fall back to templates/defaults instead of failing the request.
 */
export async function complete(req: LlmRequest): Promise<LlmResult> {
  if (!config.groqApiKey) return { ok: false, text: "", error: "missing_key" };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.llmTimeoutMs);

  try {
    const res = await fetch(GROQ_URL, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.groqApiKey}`,
      },
      body: JSON.stringify({
        model: config.groqModel,
        messages: [
          { role: "system", content: req.system },
          { role: "user", content: req.user },
        ],
        max_tokens: req.maxTokens ?? 300,
        temperature: 0.4,
        ...(req.json ? { response_format: { type: "json_object" } } : {}),
      }),
    });

    if (!res.ok) return { ok: false, text: "", error: `http_${res.status}` };

    const data = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
    };
    const text = data.choices?.[0]?.message?.content?.trim();
    if (!text) return { ok: false, text: "", error: "parse" };
    return { ok: true, text };
  } catch (err) {
    const timedOut = err instanceof Error && err.name === "AbortError";
    return { ok: false, text: "", error: timedOut ? "timeout" : "network" };
  } finally {
    clearTimeout(timer);
  }
}

/** Parse a model response as JSON without ever throwing. */
export function parseJson<T>(raw: string): T | null {
  try {
    // Tolerate ```json fences even when json mode was not honoured.
    const cleaned = raw.replace(/^\s*```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "");
    return JSON.parse(cleaned) as T;
  } catch {
    return null;
  }
}
