import type { Env } from "./env";

export type Level = "normal" | "simple";

export interface ExplainRequest {
  sentence: string; // the sentence the reader is stuck on
  context?: string; // surrounding paragraph (optional)
  book?: string; // book title (optional)
  focus?: string; // a word/phrase the reader selected inside the sentence (optional)
  question?: string; // a follow-up question in Chinese (optional, iMessage)
  level?: Level;
}

export interface KeyPoint {
  term: string;
  meaning: string;
  note?: string;
}

export interface Explanation {
  translation: string;
  keyPoints: KeyPoint[];
  structure: string;
  tip: string;
  answer?: string;
  model: string;
  mock?: boolean;
  cached?: boolean;
  partial?: boolean; // stream stalled after the meaning arrived; later sections may be missing
}

const MAX_SENTENCE = 700;
const MAX_CONTEXT = 1600;

const SYSTEM_PROMPT = `你是 EasySink 的伴读老师，帮助中文母语、英语中级（大约四六级 / 雅思 5.5–7）的读者读懂英文原版书里的一句话。
规则：
- 只讲读者给的这一句，结合书名和上下文判断词义、指代和语气；不要翻译整段。
- 中文要自然、地道，像好译本，不要逐词硬译。
- 难点只挑 2–4 个对中级读者真正难的词或短语（含习语、旧式用法、一词多义），给出“在这句里”的意思；简单词不要挑。
- 结构：句子较长或结构复杂时，用一两句话拆出主干和从句/插入语；短句写“无”。
- 读下去：一句话说明这句在情节或论证里的作用、言外之意或语气，帮助读者继续读下去。
- 如果给了 focus，把它作为第一条难点并讲透。
- 如果给了 question，先写“回答：”行，直接用中文回答这个问题（不超过 120 字），其他行照常但可以更短。
- level=simple 时：用更口语、更短的中文，少用语法术语，难点最多 2 条，结构用打比方的方式说。
输出格式（很重要）：只输出下面这几行纯文本，每项单独一行、行内不换行，不要 JSON、不要 Markdown、不要编号、不要多余文字，顺序固定，“意思”必须最先写出来（有 question 时“回答”在它前面）：
回答：……（只有给了 question 才写）
意思：……
难点：英文词或短语 | 在这句里的意思 | 补充说明（可省略）
难点：……
结构：……
读下去：……`;

function clip(s: string | undefined, n: number): string {
  if (!s) return "";
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n) + "…" : t;
}

export function normalizeRequest(body: unknown): ExplainRequest | string {
  if (!body || typeof body !== "object") return "invalid body";
  const b = body as Record<string, unknown>;
  const sentence = clip(typeof b.sentence === "string" ? b.sentence : "", MAX_SENTENCE);
  if (!sentence || !/[A-Za-z]/.test(sentence)) return "sentence must contain English text";
  return {
    sentence,
    context: clip(typeof b.context === "string" ? b.context : "", MAX_CONTEXT),
    book: clip(typeof b.book === "string" ? b.book : "", 120),
    focus: clip(typeof b.focus === "string" ? b.focus : "", 120),
    question: clip(typeof b.question === "string" ? b.question : "", 300),
    level: b.level === "simple" ? "simple" : "normal",
  };
}

async function sha256(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

function userPrompt(r: ExplainRequest): string {
  const lines = [
    `书名：${r.book || "（未知）"}`,
    `上下文：${r.context || "（无）"}`,
    `要讲的句子：${r.sentence}`,
    `level：${r.level}`,
  ];
  if (r.focus) lines.push(`focus：${r.focus}`);
  if (r.question) lines.push(`question：${r.question}`);
  return lines.join("\n");
}

function parseJson(text: string): Record<string, unknown> | null {
  // Strip optional reasoning blocks / code fences some models emit.
  let t = text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  t = t.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  const start = t.indexOf("{");
  const end = t.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  const raw = t.slice(start, end + 1);
  try {
    return JSON.parse(raw);
  } catch {
    try {
      return JSON.parse(raw.replace(/,\s*([}\]])/g, "$1")); // tolerate trailing commas
    } catch {
      return null;
    }
  }
}

function toExplanation(o: Record<string, unknown>, model: string): Explanation | null {
  const translation = typeof o.translation === "string" ? o.translation.trim() : "";
  if (!translation) return null;
  const kps = Array.isArray(o.keyPoints) ? o.keyPoints : [];
  const keyPoints: KeyPoint[] = kps
    .filter((k): k is Record<string, unknown> => !!k && typeof k === "object")
    .map((k) => ({
      term: String(k.term ?? "").trim(),
      meaning: String(k.meaning ?? "").trim(),
      note: k.note ? String(k.note).trim() : undefined,
    }))
    .filter((k) => k.term && k.meaning)
    .slice(0, 4);
  return {
    translation,
    keyPoints,
    structure: typeof o.structure === "string" ? o.structure.trim() : "",
    tip: typeof o.tip === "string" ? o.tip.trim() : "",
    answer: typeof o.answer === "string" && o.answer.trim() ? o.answer.trim() : undefined,
    model,
  };
}

/** Only zero-priced OpenRouter models are ever called — any model id without ":free" is refused. */
export function modelChain(env: Env): string[] {
  const list = [env.OPENROUTER_MODEL, ...(env.OPENROUTER_FALLBACK_MODELS || "").split(",")]
    .map((m) => (m || "").trim())
    .filter(Boolean);
  return [...new Set(list)].filter((m) => m.endsWith(":free"));
}

// ---------------------------------------------------------------------------
// Streaming: line-delimited sections so the meaning (意思) can be shown while the
// rest is still being generated. JSON output is still accepted as a fallback.
// ---------------------------------------------------------------------------

export interface PartialExplanation {
  translation: string;
  keyPoints: KeyPoint[];
  structure: string;
  tip: string;
  answer?: string;
}

const LABEL = /^[\s*#>\-•]*(回答|意思|简单说|意译|难点|结构|读下去)[\s*]*[:：]\s*(.*)$/;

/** Parse (possibly incomplete) model output. `final` = stream finished, so the last line is complete. */
export function parseSections(raw: string, final = false): PartialExplanation {
  let text = raw.replace(/<think>[\s\S]*?<\/think>/gi, "");
  const open = text.search(/<think>/i);
  if (open >= 0) text = text.slice(0, open); // unfinished reasoning block
  const out: PartialExplanation = { translation: "", keyPoints: [], structure: "", tip: "" };
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("```")) {
    if (!final) return out;
    const o = parseJson(trimmed);
    const ex = o && toExplanation(o, "");
    return ex ? { translation: ex.translation, keyPoints: ex.keyPoints, structure: ex.structure, tip: ex.tip, answer: ex.answer } : out;
  }
  const lines = text.split(/\r?\n/);
  const complete = final ? lines.length : lines.length - 1; // last line may still be streaming
  let field: string | null = null;
  const kpRaw: { text: string; done: boolean }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const done = i < complete;
    const m = line.match(LABEL);
    if (m) {
      field = m[1];
      const v = m[2].trim();
      if (field === "难点") kpRaw.push({ text: v, done });
      else if (field === "意思" || field === "简单说" || field === "意译") out.translation = v;
      else if (field === "结构") out.structure = v;
      else if (field === "读下去") out.tip = v;
      else if (field === "回答") out.answer = v;
    } else if (field && line.trim()) {
      // continuation of a wrapped line
      const v = line.trim();
      if (field === "难点" && kpRaw.length) { kpRaw[kpRaw.length - 1].text += " " + v; kpRaw[kpRaw.length - 1].done = done; }
      else if (field === "意思" || field === "简单说" || field === "意译") out.translation += v;
      else if (field === "结构") out.structure += v;
      else if (field === "读下去") out.tip += v;
      else if (field === "回答") out.answer = (out.answer || "") + v;
    }
  }
  out.keyPoints = kpRaw
    .filter((k) => k.done)
    .map((k) => {
      const [term, meaning, ...rest] = k.text.split(/\s*[|｜]\s*/);
      let note = cleanFiller(rest.map(cleanFiller).filter(Boolean).join("；"));
      let gloss = cleanFiller(meaning || "");
      if (!gloss && note) { gloss = note; note = ""; }
      return { term: (term || "").trim(), meaning: gloss, note: note || undefined };
    })
    .filter((k) => k.term && k.meaning)
    .slice(0, 4);
  if (/^(无|没有|—|-|none)?[。.]?$/i.test(out.structure.trim())) out.structure = "";
  if (out.answer !== undefined && !out.answer.trim()) out.answer = undefined;
  return out;
}

// Models sometimes fill an empty column with a dash or "无"; treat those as empty.
function cleanFiller(v: string): string {
  const t = v.trim().replace(/^[—–\-]+\s*/, "").trim();
  return /^(无|没有|none|n\/a)?[。.]?$/i.test(t) ? "" : t;
}

export type StreamEvent =
  | { type: "model"; model: string; attempt: number }
  | { type: "partial"; model: string; ex: PartialExplanation }
  | { type: "switch"; from: string; reason: string }
  | { type: "done"; ex: Explanation }
  | { type: "error"; message: string };

export interface StreamOptions {
  firstTokenMs?: number; // per model: give up if no content token within this time
  hedgeMs?: number; // start the next model in parallel if no visible token after this long
  idleMs?: number; // per model: give up if the stream stalls this long mid-answer
  noMeaningMs?: number; // overall: if no meaning has appeared by then, report an error
  totalMs?: number; // overall hard cap
  fetchImpl?: typeof fetch;
}

const DEFAULTS: Required<Omit<StreamOptions, "fetchImpl">> = {
  firstTokenMs: 7_000,
  hedgeMs: 3_500,
  idleMs: 8_000,
  noMeaningMs: 20_000,
  totalMs: 40_000,
};

class ModelError extends Error {}

/** Read an OpenRouter SSE stream, calling onText with the accumulated content. */
async function streamModel(
  env: Env,
  model: string,
  r: ExplainRequest,
  o: Required<Omit<StreamOptions, "fetchImpl">> & { fetchImpl: typeof fetch },
  deadline: number,
  outer: AbortSignal,
  onText: (full: string) => void,
): Promise<string> {
  let why = "";
  const ac = new AbortController();
  if (outer.aborted) throw new ModelError("cancelled");
  outer.addEventListener("abort", () => { why = "cancelled"; ac.abort(); }, { once: true });
  let timer: ReturnType<typeof setTimeout> | null = null;
  const arm = (ms: number, reason: string) => {
    if (timer) clearTimeout(timer);
    const left = deadline - Date.now();
    const wait = Math.max(0, Math.min(ms, left));
    timer = setTimeout(() => { why = wait < ms ? "overall deadline" : reason; ac.abort(); }, wait);
  };
  arm(o.firstTokenMs, `no first token in ${o.firstTokenMs}ms`);
  let full = "";
  try {
    let res: Response;
    try {
      res = await o.fetchImpl(`${env.OPENROUTER_BASE_URL}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
          "Content-Type": "application/json",
          "HTTP-Referer": env.PUBLIC_URL || "https://github.com/fisherever/easysink-web",
          "X-Title": "EasySink",
        },
        body: JSON.stringify({
          model,
          stream: true,
          temperature: 0.3,
          max_tokens: 1200,
          // These free models are reasoning models: hidden "thinking" means no visible token for
          // 10s+. Turn it off so the meaning starts streaming right away.
          reasoning: { enabled: false, exclude: true },
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: userPrompt(r) },
          ],
        }),
        signal: ac.signal,
      });
    } catch (e) {
      throw new ModelError(why || `network: ${(e as Error).message}`);
    }
    // 429 (rate limit), 5xx, and 4xx like 404 (model delisted) all mean "try the next free model".
    if (!res.ok || !res.body) throw new ModelError(`HTTP ${res.status}`);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    let gotContent = false;
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (e) {
        throw new ModelError(why || `stream: ${(e as Error).message}`);
      }
      if (chunk.done) break;
      buf += dec.decode(chunk.value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("data:")) continue; // ": OPENROUTER PROCESSING" keep-alives etc.
        const data = line.slice(5).trim();
        if (data === "[DONE]") { reader.cancel().catch(() => {}); return full; }
        let j: { choices?: { delta?: { content?: string } }[]; error?: { code?: number; message?: string } };
        try { j = JSON.parse(data); } catch { continue; }
        if (j.error) throw new ModelError(`error ${j.error.code ?? ""}`);
        const piece = j.choices?.[0]?.delta?.content;
        if (piece) {
          full += piece;
          if (!gotContent) gotContent = true;
          arm(o.idleMs, `stalled ${o.idleMs}ms`);
          onText(full);
        }
      }
    }
    return full;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const samePartial = (a: PartialExplanation | null, b: PartialExplanation) => !!a && JSON.stringify(a) === JSON.stringify(b);

/**
 * Explain one sentence, streaming progress through `emit`.
 * KV cache → free-model chain (fail fast per model) → mock when no key.
 * Always ends with exactly one "done" or "error" event.
 */
export async function explainStream(
  env: Env,
  r: ExplainRequest,
  emit: (e: StreamEvent) => void | Promise<void>,
  opts: StreamOptions = {},
): Promise<Explanation | null> {
  const o = { ...DEFAULTS, ...opts, fetchImpl: opts.fetchImpl ?? ((...a: Parameters<typeof fetch>) => fetch(...a)) };
  const chain = modelChain(env);
  if (!env.OPENROUTER_API_KEY || !chain.length) {
    const ex = mockExplanation(r);
    // Simulate progressive arrival so the streaming UI can be demoed without a key.
    const steps: PartialExplanation[] = [
      { translation: ex.translation, keyPoints: [], structure: "", tip: "", answer: ex.answer },
      { translation: ex.translation, keyPoints: ex.keyPoints, structure: "", tip: "", answer: ex.answer },
    ];
    await emit({ type: "model", model: "mock", attempt: 1 });
    for (const p of steps) {
      await emit({ type: "partial", model: "mock", ex: p });
      await new Promise((res) => setTimeout(res, 120));
    }
    await emit({ type: "done", ex });
    return ex;
  }

  const key = "ex:v2:" + (await sha256([r.level, r.book, r.sentence, r.focus, r.question].join("|")));
  const hit = (await env.STATE.get(key, "json").catch(() => null)) as Explanation | null;
  if (hit) {
    const ex = { ...hit, cached: true };
    await emit({ type: "done", ex });
    return ex;
  }

  // Up to two free models race: if the current one hasn't produced a visible token after
  // `hedgeMs`, the next model starts in parallel and whichever writes the meaning first wins
  // (the other is cancelled). A model that fails/stalls is replaced by the next in the chain.
  const t0 = Date.now();
  const queue = [...chain];
  const running = new Map<string, AbortController>();
  const texts = new Map<string, string>();
  let winner: string | null = null;
  let finished = false;
  let attempt = 0;
  const timers: ReturnType<typeof setTimeout>[] = [];

  return await new Promise<Explanation | null>((resolve) => {
    const finish = async (ex: Explanation | null) => {
      if (finished) return;
      finished = true;
      timers.forEach((t) => clearTimeout(t));
      for (const ac of running.values()) ac.abort();
      running.clear();
      if (ex) {
        // Follow-up questions depend on the conversation; cache everything else for 30 days.
        if (!r.question && !ex.partial) {
          await env.STATE.put(key, JSON.stringify(ex), { expirationTtl: 60 * 60 * 24 * 30 }).catch(() => {});
        }
        await emit({ type: "done", ex });
      } else {
        await emit({ type: "error", message: "免费模型现在都有点忙，没能及时讲出来。点「再试一次」通常就好。" });
      }
      resolve(ex);
    };
    const partialOf = (model: string): Explanation | null => {
      const p = parseSections(texts.get(model) || "", true);
      return p.translation && p.translation.length >= 6 ? { ...p, model, partial: true } : null;
    };
    const launch = (): void => {
      if (finished) return;
      const elapsed = Date.now() - t0;
      const budget = o.noMeaningMs - elapsed; // time left for a first token
      if (!queue.length || (!winner && budget < 1_500) || o.totalMs - elapsed < 3_000) {
        if (running.size === 0) void finish(winner ? partialOf(winner) : null);
        return;
      }
      const model = queue.shift()!;
      attempt++;
      void emit({ type: "model", model, attempt });
      const ac = new AbortController();
      running.set(model, ac);
      texts.set(model, "");
      if (!winner && queue.length) {
        timers.push(setTimeout(() => { if (!finished && !winner && running.size < 2) launch(); }, o.hedgeMs));
      }
      const firstTokenMs = Math.min(o.firstTokenMs, Math.max(1_000, budget));
      let last: PartialExplanation | null = null;
      streamModel(env, model, r, { ...o, firstTokenMs }, t0 + o.totalMs, ac.signal, (text) => {
        if (finished || (winner && winner !== model)) return;
        texts.set(model, text);
        const p = parseSections(text);
        if (!p.translation) return;
        if (!winner) {
          winner = model;
          for (const [m, other] of running) if (m !== model) { other.abort(); running.delete(m); }
        }
        if (!samePartial(last, p)) {
          last = p;
          void emit({ type: "partial", model, ex: p });
        }
      }).then(
        (full) => {
          running.delete(model);
          if (finished || (winner && winner !== model)) return;
          texts.set(model, full);
          const p = parseSections(full, true);
          if (p.translation) return void finish({ ...p, model });
          console.warn(`model ${model} returned unparseable output (len=${full.length}), trying next`);
          if (winner === model) winner = null;
          void emit({ type: "switch", from: model, reason: "unparseable output" });
          launch();
        },
        (e: Error) => {
          running.delete(model);
          if (finished || (winner && winner !== model) || e.message === "cancelled") return;
          if (winner === model) {
            // The meaning already reached the reader: keep what we have rather than restart.
            const ex = partialOf(model);
            if (ex) return void finish(ex);
            winner = null;
          }
          console.warn(`model ${model} failed (${e.message}), trying next`);
          void emit({ type: "switch", from: model, reason: e.message });
          if (running.size < 2) launch();
        },
      );
    };
    timers.push(setTimeout(() => { if (!winner) void finish(null); }, o.noMeaningMs));
    timers.push(setTimeout(() => void finish(winner ? partialOf(winner) : null), o.totalMs));
    launch();
  });
}

/** Non-streaming wrapper (used by the iMessage webhook): same chain, same fail-fast timeouts. */
export async function explain(env: Env, r: ExplainRequest, opts: StreamOptions = {}): Promise<Explanation> {
  let err = "";
  const ex = await explainStream(env, r, (e) => { if (e.type === "error") err = e.message; }, opts);
  if (!ex) throw new Error(err || "no free model available");
  return ex;
}

// ---------------------------------------------------------------------------
// Mock mode (no OPENROUTER_API_KEY): canned, clearly-labelled answers so the UI and
// the iMessage flow can be demoed and tested without any API spend.
// ---------------------------------------------------------------------------

const CANNED: Record<string, Omit<Explanation, "model">> = {
  "it is a truth universally acknowledged, that a single man in possession of a good fortune, must be in want of a wife.":
    {
      translation: "有一条举世公认的真理：凡是有钱的单身汉，总想娶个太太。",
      keyPoints: [
        { term: "universally acknowledged", meaning: "人人都承认的、公认的", note: "带点夸张和反讽" },
        { term: "in possession of a good fortune", meaning: "拥有一大笔财产，即“有钱”", note: "fortune 这里是“财富”不是“运气”" },
        { term: "in want of", meaning: "缺少、需要", note: "旧式说法，相当于 in need of" },
      ],
      structure: "主干是 It is a truth（这是一条真理），that 引出真理的内容：a single man … must be in want of a wife。中间的 in possession of a good fortune 修饰 single man。",
      tip: "全书第一句就是反讽：真正“想要”结婚的往往是盼着把女儿嫁给有钱人的那些家庭。",
    },
  "in my younger and more vulnerable years my father gave me some advice that i’ve been turning over in my mind ever since.":
    {
      translation: "我年纪还轻、阅历尚浅的时候，父亲给过我一句忠告，从那以后我一直在心里反复琢磨。",
      keyPoints: [
        { term: "vulnerable", meaning: "容易受影响的、涉世未深的", note: "不是“脆弱”那么重" },
        { term: "turning over in my mind", meaning: "在心里反复思量", note: "turn sth over = 反复考虑" },
      ],
      structure: "主干是 my father gave me some advice；that I’ve been turning over… 是修饰 advice 的定语从句；开头的 In my younger… years 是时间状语。",
      tip: "叙述者尼克一开口就在暗示：他会克制评判别人——接下来他要讲的正是别人的故事。",
    },
  "to sherlock holmes she is always the woman.": {
    translation: "在福尔摩斯心里，她永远是“那位女人”。",
    keyPoints: [
      { term: "the woman", meaning: "那位（独一无二的）女人", note: "原文 the 是斜体强调，意思是“唯一值得一提的女人”" },
    ],
    structure: "",
    tip: "开篇就点出艾琳·艾德勒在福尔摩斯心中的特殊地位，后文会解释为什么。",
  },
};

function mockExplanation(r: ExplainRequest): Explanation {
  const canned = CANNED[r.sentence.toLowerCase().replace(/\s+/g, " ").trim()];
  if (canned && !r.question) {
    const ex: Explanation = { ...canned, model: "mock", mock: true };
    if (r.level === "simple") {
      ex.keyPoints = ex.keyPoints.slice(0, 2);
      ex.structure = ex.structure ? "简单说：先看主语和动词，其余都是在补充说明。" : "";
    }
    return ex;
  }
  const words = (r.sentence.match(/[A-Za-z][A-Za-z’'-]+/g) || [])
    .filter((w) => w.length > 6)
    .sort((a, b) => b.length - a.length);
  const uniq = [...new Set(words.map((w) => w.toLowerCase()))].slice(0, r.level === "simple" ? 2 : 3);
  const focus = r.focus ? [{ term: r.focus, meaning: "（演示模式：接入模型后这里会讲这个词在本句中的意思）" }] : [];
  return {
    translation: "（演示模式）这里会显示这句话自然、贴合上下文的中文意译。接入模型后即为真实讲解。",
    keyPoints: [
      ...focus,
      ...uniq.map((w) => ({ term: w, meaning: "（演示模式）在这句话里的意思", note: "接入模型后给出用法和搭配" })),
    ].slice(0, 4),
    structure: r.sentence.split(" ").length > 18 ? "（演示模式）长句会在这里拆出主干和从句。" : "",
    tip: "（演示模式）这里会用一句话说明这句在情节里的作用。",
    answer: r.question ? "（演示模式）这里会直接回答你的追问。" : undefined,
    model: "mock",
    mock: true,
  };
}
