import type { LlmRequest, LlmService } from "@conduit/engine";
import { describe, expect, it } from "vitest";
import { createAnthropicLlm } from "./llm-anthropic";
import { llmFromEnv, withVoiceNotes } from "./llm";
import { createGroqTranscriber, looksRight } from "./transcribe-groq";

/** A pretend Anthropic client that records what it was sent. */
function fakeClient() {
  const sent: Array<Record<string, any>> = [];
  const client = {
    beta: {
      messages: {
        async create(params: Record<string, unknown>) {
          sent.push(params);
          return {
            content: [{ type: "text", text: "hi" }],
            stop_reason: "end_turn",
            model: String(params.model),
            usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 900, cache_creation_input_tokens: 0 },
          };
        },
      },
    },
  };
  return { client: client as never, sent };
}

const ask = (over: Partial<LlmRequest> = {}): LlmRequest => ({
  model: "claude-opus-5-5",
  system: "You help the sales team.",
  messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
  maxTokens: 100,
  effort: "low",
  ...over,
});

describe("Claude", () => {
  it("caches the instructions and the conversation, and can run every step on one model", async () => {
    const f = fakeClient();
    const llm = createAnthropicLlm({ client: f.client, model: "claude-haiku-5-5" });
    const r = await llm.chat(ask());
    expect(f.sent[0]!.model).toBe("claude-haiku-5-5");
    expect(f.sent[0]!.system).toEqual([{ type: "text", text: "You help the sales team.", cache_control: { type: "ephemeral" } }]);
    expect(f.sent[0]!.cache_control).toEqual({ type: "ephemeral" });
    // The fixed part can stay cached for an hour; the conversation after it keeps the 5-minute cache.
    const hour = fakeClient();
    await createAnthropicLlm({ client: hour.client, systemCacheTtl: "1h" }).chat(ask());
    expect(hour.sent[0]!.system[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(hour.sent[0]!.cache_control).toEqual({ type: "ephemeral" });
    expect(f.sent[0]!.output_config).toEqual({ effort: "low" });
    // Cached input still counts as input.
    expect(r.usage).toEqual({ inputTokens: 910, outputTokens: 5, cacheReadTokens: 900, cacheWriteTokens: 0 });
    // Without a forced model, the step's model is used.
    const g = fakeClient();
    await createAnthropicLlm({ client: g.client }).chat(ask({ model: "claude-sonnet-5-5" }));
    expect(g.sent[0]!.model).toBe("claude-sonnet-5-5");
  });

  it("never sends more than 20 strict tools, and keeps the choice the same on every step", async () => {
    const f = fakeClient();
    const llm = createAnthropicLlm({ client: f.client });
    const many = Array.from({ length: 23 }, (_, i) => ({ name: `t${i}`, description: "x", inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false } }));
    await llm.chat(ask({ tools: many }));
    await llm.chat(ask({ tools: many }));
    expect(f.sent.map((p) => p.tools.every((t: { strict: boolean }) => t.strict === false))).toEqual([true, true]);
    await llm.chat(ask({ tools: many.slice(0, 20) }));
    expect(f.sent[2]!.tools.every((t: { strict: boolean }) => t.strict === true)).toBe(true);
  });

  it("sends the request again without strict tools if the API turns the strict schemas down, and keeps it that way", async () => {
    const sent: Array<Record<string, any>> = [];
    const client = {
      beta: {
        messages: {
          async create(params: Record<string, any>) {
            sent.push(params);
            if (params.tools?.[0]?.strict) throw Object.assign(new Error("400 too many strict tools in one request"), { status: 400 });
            return { content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", model: "claude-haiku-5-5", usage: { input_tokens: 1, output_tokens: 1 } };
          },
        },
      },
    };
    const llm = createAnthropicLlm({ client: client as never });
    const tools = [{ name: "find", description: "Find", inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false } }];
    const r = await llm.chat(ask({ tools }));
    expect(r.content).toEqual([{ type: "text", text: "ok" }]);
    expect(sent.map((p) => p.tools[0].strict)).toEqual([true, false]);
    // The next step of the same conversation goes straight out without strict (thinking blocks are signed against the tools).
    await llm.chat(ask({ tools }));
    expect(sent.map((p) => p.tools[0].strict)).toEqual([true, false, false]);
  });

  it("sends PDFs as documents and says when a file can't be read", async () => {
    const f = fakeClient();
    await createAnthropicLlm({ client: f.client }).chat(
      ask({
        messages: [
          {
            role: "user",
            content: [
              { type: "image", mimetype: "application/pdf", base64: "JVBERi0=" },
              { type: "image", mimetype: "image/png", base64: "iVBOR" },
              { type: "image", mimetype: "video/mp4", base64: "AAAA" },
              { type: "text", text: "read these" },
            ],
          },
        ],
      }),
    );
    expect(f.sent[0]!.messages[0].content.slice(0, 3)).toEqual([
      { type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBERi0=" } },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBOR" } },
      { type: "text", text: "[A video/mp4 file was attached, which can't be read here.]" },
    ]);
  });

  it("has voice notes written out by another model first (once each), or says it can't hear them", async () => {
    const seen: LlmRequest[] = [];
    const main: LlmService = { chat: async (req) => (seen.push(req), { content: [{ type: "text", text: "ok" }], stopReason: "end_turn", model: "m", usage: { inputTokens: 1, outputTokens: 1 } }) };
    let heard = 0;
    const ears: LlmService = { chat: async () => (heard++, { content: [{ type: "text", text: "Mohan ka quotation bhej do" }], stopReason: "end_turn", model: "g", usage: { inputTokens: 1, outputTokens: 1 } }) };
    const voice = { role: "user" as const, content: [{ type: "image" as const, mimetype: "audio/ogg", base64: "T2dnUwAC".repeat(20) }, { type: "text" as const, text: "" }] };
    const llm = withVoiceNotes(main, ears);
    await llm.chat(ask({ messages: [voice] }));
    await llm.chat(ask({ messages: [voice] }));
    expect(heard).toBe(1);
    expect(seen[0]!.messages[0]!.content[0]).toEqual({ type: "text", text: "[Voice note] Mohan ka quotation bhej do" });
    await withVoiceNotes(main, null).chat(ask({ messages: [voice] }));
    expect((seen[2]!.messages[0]!.content[0] as { text: string }).text).toMatch(/couldn't be listened to/);
  });

  it("writes voice notes out with Whisper on Groq, and falls back to the next listener when it fails", async () => {
    const calls: Array<{ url: string; auth: string; model: string; file: File }> = [];
    let fail = false;
    const fakeFetch = (async (url: string, init: RequestInit) => {
      const form = init.body as FormData;
      calls.push({ url, auth: String((init.headers as Record<string, string>).authorization), model: String(form.get("model")), file: form.get("file") as File });
      if (fail) return new Response(JSON.stringify({ error: { message: "Rate limit reached" } }), { status: 429 });
      return new Response(JSON.stringify({ text: " Kiran ko kal call karna hai " }), { status: 200 });
    }) as unknown as typeof fetch;
    const groq = createGroqTranscriber({ apiKey: "gsk_test", fetch: fakeFetch });
    expect(await groq({ base64: Buffer.from("OggS-voice").toString("base64"), mimetype: "audio/ogg; codecs=opus" })).toBe("Kiran ko kal call karna hai");
    expect(calls[0]).toMatchObject({ url: "https://api.groq.com/openai/v1/audio/transcriptions", auth: "Bearer gsk_test", model: "whisper-large-v3-turbo" });
    expect(calls[0]!.file.name).toBe("voice-note.ogg");
    expect(Buffer.from(await calls[0]!.file.arrayBuffer()).toString()).toBe("OggS-voice");

    const seen: LlmRequest[] = [];
    const main: LlmService = { chat: async (r) => (seen.push(r), { content: [{ type: "text", text: "ok" }], stopReason: "end_turn", model: "m", usage: { inputTokens: 1, outputTokens: 1 } }) };
    const backup = async () => "Vikas ka order";
    fail = true;
    await withVoiceNotes(main, [groq, backup]).chat(ask({ messages: [{ role: "user", content: [{ type: "image", mimetype: "audio/ogg", base64: "T2dnUwAD".repeat(20) }] }] }));
    expect(seen[0]!.messages[0]!.content[0]).toEqual({ type: "text", text: "[Voice note] Vikas ka order" });

    // A short Hindi note taken for Icelandic: asked again, told it's Hindi.
    const langs: Array<string | null> = [];
    const misheard = createGroqTranscriber({
      apiKey: "gsk_test",
      fetch: (async (_u: string, init: RequestInit) => {
        const lang = (init.body as FormData).get("language") as string | null;
        langs.push(lang);
        return new Response(JSON.stringify(lang === "hi" ? { text: "Meri awaaz aa rahi hai?", language: "hindi" } : { text: "Og mirjöfðaríu", language: "icelandic" }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect(await misheard({ base64: "T2dn", mimetype: "audio/ogg" })).toBe("Meri awaaz aa rahi hai?");
    expect(langs).toEqual([null, "hi"]);
    expect(looksRight("Kiran ko kal call karna hai", "english")).toBe(true);
    expect(looksRight("मोहन का कोटेशन भेज दो", "hindi")).toBe(true);
    expect(looksRight("Og mirjöfðaríu", "english")).toBe(false);

    // GROQ_API_KEY alone is enough to hear voice notes with Claude.
    expect(llmFromEnv({ AI_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "sk-ant-test", GROQ_API_KEY: "gsk_test" } as NodeJS.ProcessEnv).provider).toBe("anthropic");
  });
});
