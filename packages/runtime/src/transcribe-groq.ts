/**
 * Voice notes to text with Whisper, hosted by Groq (free plan available:
 * console.groq.com). Only turns speech into text; the main model does the
 * thinking.
 */

export interface AudioIn {
  base64: string;
  mimetype: string;
}

/** Writes out what was said in a voice note. Throws when it can't. */
export type Transcriber = (audio: AudioIn) => Promise<string>;

const EXT: Record<string, string> = {
  "audio/ogg": "ogg",
  "audio/opus": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mp4": "m4a",
  "audio/m4a": "m4a",
  "audio/x-m4a": "m4a",
  "audio/aac": "m4a",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/webm": "webm",
  "audio/flac": "flac",
};

export function createGroqTranscriber(opts: {
  apiKey: string;
  model?: string;
  timeoutMs?: number;
  baseUrl?: string;
  fetch?: typeof fetch;
}): Transcriber {
  const model = opts.model?.trim() || "whisper-large-v3-turbo";
  const url = `${(opts.baseUrl ?? "https://api.groq.com/openai/v1").replace(/\/$/, "")}/audio/transcriptions`;
  const doFetch = opts.fetch ?? fetch;
  const once = async (audio: AudioIn, language?: string) => {
    const type = audio.mimetype.split(";")[0]!.trim().toLowerCase();
    const form = new FormData();
    form.append("file", new Blob([Buffer.from(audio.base64, "base64")], { type }), `voice-note.${EXT[type] ?? "ogg"}`);
    form.append("model", model);
    form.append("response_format", "verbose_json");
    form.append("temperature", "0");
    if (language) form.append("language", language);
    // An example in the style we want: Hindi and English mixed, in Latin letters.
    form.append("prompt", "Haan, Mohan ka quotation bhej do. Site visit kal 3 baje hai, follow-up Monday ko.");
    const res = await doFetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${opts.apiKey}` },
      body: form,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
    });
    const body = (await res.json().catch(() => ({}))) as { text?: string; language?: string; error?: { message?: string } };
    if (!res.ok) throw new Error(`Groq: ${body.error?.message ?? `HTTP ${res.status}`}`);
    return { text: String(body.text ?? "").trim(), language: String(body.language ?? "").toLowerCase() };
  };
  return async (audio) => {
    const first = await once(audio);
    // Short Hindi notes are sometimes taken for another language and come out as nonsense
    // ("Og mirjöfðaríu"): then listen again, told it's Hindi.
    if (looksRight(first.text, first.language)) return first.text;
    const again = await once(audio, "hi");
    return again.text || first.text;
  };
}

/** The team speaks Hindi, English or a mix: other languages, or letters from them, mean Whisper misheard. */
export function looksRight(text: string, language: string): boolean {
  const known = !language || ["english", "hindi", "urdu", "punjabi", "en", "hi", "ur", "pa"].includes(language);
  const letters = /^[\p{Script=Latin}\p{Script=Devanagari}\p{Script=Gurmukhi}\p{Script=Arabic}\d\s\p{P}\p{S}]*$/u.test(text);
  const latinOnlyBasic = !/[À-ɏ]/.test(text); // ö, ð, ñ … aren't used in Hinglish
  return known && letters && latinOnlyBasic;
}
