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
}

const MAX_SENTENCE = 700;
const MAX_CONTEXT = 1600;

const SYSTEM_PROMPT = `你是 EasySink 的伴读老师，帮助中文母语、英语中级（大约四六级 / 雅思 5.5–7）的读者读懂英文原版书里的一句话。
规则：
- 只讲读者给的这一句，结合书名和上下文判断词义、指代和语气；不要翻译整段。
- 中文要自然、地道，像好译本，不要逐词硬译。
- keyPoints 只挑 2–4 个对中级读者真正难的词或短语（含习语、旧式用法、一词多义），给出“在这句里”的意思；简单词不要挑。
- structure：句子较长或结构复杂时，用一两句话拆出主干和从句/插入语；短句写空字符串。
- tip：一句话说明这句在情节或论证里的作用、言外之意或语气，帮助读者继续读下去。
- 如果给了 focus，把它放在 keyPoints 第一条并讲透。
- 如果给了 question，先在 answer 里直接用中文回答这个问题（不超过 120 字），其他字段照常但可以更短。
- level=simple 时：用更口语、更短的中文，少用语法术语，keyPoints 最多 2 条，structure 用打比方的方式说。
- 只输出 JSON，不要 Markdown，不要多余文字。格式：
{"translation":"…","keyPoints":[{"term":"…","meaning":"…","note":"…"}],"structure":"…","tip":"…","answer":"…"}`;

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

async function callOpenRouter(env: Env, model: string, r: ExplainRequest, timeoutMs: number): Promise<Explanation> {
  let res: Response;
  try {
    res = await fetch(`${env.OPENROUTER_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
        "Content-Type": "application/json",
        "HTTP-Referer": env.PUBLIC_URL || "https://github.com/fisherever/easysink-web",
        "X-Title": "EasySink",
      },
      body: JSON.stringify({
        model,
        temperature: 0.3,
        max_tokens: 2000,
        reasoning: { exclude: true },
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: userPrompt(r) },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new Error(`${model} network/timeout: ${(e as Error).message}`);
  }
  // 429 (rate limit), 5xx, and 4xx like 404 (model delisted) all mean "try the next free model".
  if (!res.ok) throw new Error(`${model} HTTP ${res.status}`);
  const data = (await res.json().catch(() => ({}))) as {
    choices?: { message?: { content?: string }; finish_reason?: string }[];
    error?: { code?: number };
  };
  if (data.error) throw new Error(`${model} error ${data.error.code ?? ""}`);
  const content = data.choices?.[0]?.message?.content ?? "";
  const obj = parseJson(content);
  const ex = obj && toExplanation(obj, model);
  if (!ex) {
    const fr = data.choices?.[0]?.finish_reason ?? "?";
    throw new Error(`${model} returned unparseable output (len=${content.length}, finish=${fr})`);
  }
  return ex;
}

/** Explain one sentence: KV cache → free-model chain with automatic fallback → mock when no key. */
export async function explain(env: Env, r: ExplainRequest): Promise<Explanation> {
  const chain = modelChain(env);
  if (!env.OPENROUTER_API_KEY || !chain.length) return mockExplanation(r);

  const key = "ex:" + (await sha256([r.level, r.book, r.sentence, r.focus, r.question].join("|")));
  const hit = await env.STATE.get(key, "json").catch(() => null);
  if (hit) return { ...(hit as Explanation), cached: true };

  const deadline = Date.now() + 45_000;
  let lastErr: Error | null = null;
  for (const model of chain) {
    const left = deadline - Date.now();
    if (left < 3_000) break;
    try {
      const ex = await callOpenRouter(env, model, r, Math.min(25_000, left));
      // Follow-up questions depend on the conversation; cache everything else for 30 days.
      if (!r.question) {
        await env.STATE.put(key, JSON.stringify(ex), { expirationTtl: 60 * 60 * 24 * 30 }).catch(() => {});
      }
      return ex;
    } catch (e) {
      lastErr = e as Error;
      console.warn("model failed, trying next:", lastErr.message);
    }
  }
  throw lastErr ?? new Error("no free model available");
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
