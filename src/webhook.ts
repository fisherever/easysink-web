import type { Env } from "./env";
import { explain, type Explanation, type Level } from "./explain";
import { Linq, parseEvent, verifyWebhook, type InboundMessage, type InboundReaction } from "./linq";

interface WordEntry {
  term: string;
  meaning: string;
  at: string;
}

interface ChatState {
  book?: string;
  greeted?: boolean;
  last?: { sentence: string; userMsgId: string; botMsgId?: string };
  words: WordEntry[];
}

const DAY = 60 * 60 * 24;

const WELCOME = [
  "嗨，我是 EasySink 📖",
  "读英文原版时卡住的句子，直接发给我，我用中文讲给你听：意思、难词、长句结构，一条消息讲清楚。",
  "",
  "先告诉我你在读哪本书？发「在读 书名」就行，比如：在读 Pride and Prejudice",
  "",
  "小技巧：回「?」讲得更简单 · 发「生词」看生词本 · 也可以直接用中文追问。",
].join("\n");

const HELP = [
  "怎么用 EasySink：",
  "• 直接发一句英文 → 中文讲解",
  "• 回「?」或对讲解点 ❓ → 讲得更简单",
  "• 用中文追问，比如「in want of 还能怎么用？」",
  "• 「在读 书名」→ 换书，讲解会结合这本书",
  "• 「生词」→ 发你最近查过的词",
].join("\n");

async function getState(env: Env, chatId: string): Promise<ChatState> {
  const s = (await env.STATE.get(`chat:${chatId}`, "json").catch(() => null)) as ChatState | null;
  return s ?? { words: [] };
}

async function saveState(env: Env, chatId: string, s: ChatState) {
  s.words = s.words.slice(-60);
  await env.STATE.put(`chat:${chatId}`, JSON.stringify(s), { expirationTtl: 30 * DAY });
}

/** Build the iMessage reply text and the bold ranges (UTF-16 offsets, as Linq expects). */
export function formatReply(ex: Explanation, level: Level): { text: string; bold: [number, number][] } {
  let text = "";
  const bold: [number, number][] = [];
  const section = (title: string, body: string) => {
    if (!body) return;
    if (text) text += "\n\n";
    const start = text.length;
    text += title;
    bold.push([start, text.length]);
    text += "\n" + body;
  };
  if (ex.answer) section("💬 回答", ex.answer);
  section(level === "simple" ? "📖 简单说" : "📖 意思", ex.translation);
  if (ex.keyPoints.length) {
    section(
      "🔑 难点",
      ex.keyPoints.map((k) => `• ${k.term} — ${k.meaning}${k.note ? `（${k.note}）` : ""}`).join("\n"),
    );
  }
  section("🧩 结构", ex.structure);
  section("👉 读下去", ex.tip);
  text += `\n\n${level === "simple" ? "还不清楚就用中文问我" : "回「?」讲得更简单"}`;
  if (ex.mock) text += "\n（演示模式：尚未接入模型）";
  return { text, bold };
}

type Intent =
  | { type: "help" }
  | { type: "simpler" }
  | { type: "words" }
  | { type: "book"; book: string }
  | { type: "explain"; sentence: string; question?: string }
  | { type: "followup"; question: string; focus?: string }
  | { type: "unknown" };

const CJK = /[\u3400-\u9fff]/;

export function detectIntent(raw: string, hasLast: boolean): Intent {
  const t = raw.trim();
  const low = t.toLowerCase();
  if (!t) return { type: "unknown" };
  if (["/help", "help", "帮助", "怎么用"].includes(low)) return { type: "help" };
  if (["?", "？", "❓", "??", "simpler", "/simpler", "再简单点", "简单点", "看不懂", "没懂", "没看懂"].includes(low))
    return { type: "simpler" };
  if (["words", "/words", "生词", "生词本"].includes(low)) return { type: "words" };
  const bookM = t.match(/^(?:\/?book|我在读|在读|正在读)\s*[:：]?\s*(.+)$/i);
  if (bookM) return { type: "book", book: bookM[1].trim().replace(/[《》“”"]/g, "") };

  const englishWords = (t.match(/[A-Za-z][A-Za-z’'-]*/g) || []).length;
  if (CJK.test(t)) {
    if (hasLast) {
      const eng = t.match(/[A-Za-z][A-Za-z’' -]*[A-Za-z]/);
      return { type: "followup", question: t, focus: eng ? eng[0].trim() : undefined };
    }
    if (englishWords >= 4) {
      const eng = t.match(/[A-Za-z][^\u3400-\u9fff]*/);
      return { type: "explain", sentence: eng ? eng[0].trim() : t, question: t };
    }
    return { type: "unknown" };
  }
  if (englishWords >= 1) return { type: "explain", sentence: t };
  return { type: "unknown" };
}

async function remember(state: ChatState, ex: Explanation) {
  const at = new Date().toISOString();
  for (const k of ex.keyPoints) {
    if (!state.words.some((w) => w.term.toLowerCase() === k.term.toLowerCase())) {
      state.words.push({ term: k.term, meaning: k.meaning, at });
    }
  }
}

async function pingIngest(env: Env, sender: string) {
  if (!env.MS_INGEST_URL || !env.MS_INGEST_KEY || !sender) return;
  // Count each sender once. We send a SHA-256 of the handle, not the phone number itself.
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sender));
  const hash = [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, "0")).join("");
  const seenKey = `ing:${hash}`;
  if (await env.STATE.get(seenKey)) return;
  try {
    const res = await fetch(env.MS_INGEST_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-MS-Ingest-Key": env.MS_INGEST_KEY },
      body: JSON.stringify({ sender: hash, channel: "imessage", at: new Date().toISOString() }),
      signal: AbortSignal.timeout(8_000),
    });
    if (res.ok) await env.STATE.put(seenKey, "1", { expirationTtl: 60 * DAY });
    else console.warn("ingest ping failed", res.status);
  } catch (e) {
    console.warn("ingest ping error", (e as Error).message);
  }
}

async function explainAndReply(
  env: Env,
  linq: Linq,
  m: { chatId: string; replyTo: string },
  state: ChatState,
  req: { sentence: string; level: Level; question?: string; focus?: string },
): Promise<void> {
  await linq.startTyping(m.chatId);
  let ex: Explanation;
  try {
    ex = await explain(env, { ...req, book: state.book, context: "" });
  } catch (e) {
    console.error("explain failed", (e as Error).message);
    await linq.stopTyping(m.chatId);
    await linq.send(m.chatId, "抱歉，刚才没讲出来 😵 稍等几秒再发一次这句试试。", { replyTo: m.replyTo });
    return;
  }
  const { text, bold } = formatReply(ex, req.level);
  const botMsgId = await linq.send(m.chatId, text, {
    replyTo: m.replyTo,
    bold,
    idempotencyKey: `ex-${m.replyTo}-${req.level}-${req.question ? "q" : "s"}`,
  });
  await remember(state, ex);
  state.last = { sentence: req.sentence, userMsgId: m.replyTo, botMsgId };
  if (botMsgId) {
    await env.STATE.put(
      `sent:${botMsgId}`,
      JSON.stringify({ chatId: m.chatId, sentence: req.sentence, userMsgId: m.replyTo }),
      { expirationTtl: 7 * DAY },
    );
  }
}

async function handleMessage(env: Env, m: InboundMessage) {
  if (m.fromMe || !m.chatId || !m.messageId) return;
  const linq = new Linq(env);
  const state = await getState(env, m.chatId);
  const firstContact = !state.greeted;
  const intent = detectIntent(m.text, !!state.last);

  await Promise.all([linq.markRead(m.chatId), pingIngest(env, m.sender)]);

  if (m.isGroup) {
    // Keep it simple: only respond in groups when someone asks explicitly.
    if (!/easysink/i.test(m.text)) return;
  }

  switch (intent.type) {
    case "help":
      await linq.send(m.chatId, HELP);
      break;
    case "unknown":
      // First message must not contain links (Linq rule) — WELCOME/HELP contain none.
      await linq.send(m.chatId, firstContact ? WELCOME : HELP);
      break;
    case "book":
      state.book = intent.book;
      await linq.react(m.messageId, "love");
      await linq.send(
        m.chatId,
        `好，记下了：你在读《${intent.book}》📚\n卡住的句子直接发过来，我会结合这本书来讲。`,
      );
      break;
    case "words": {
      const recent = state.words.slice(-12).reverse();
      await linq.send(
        m.chatId,
        recent.length
          ? `🗂 你最近查过的词（${recent.length}）：\n` + recent.map((w) => `• ${w.term} — ${w.meaning}`).join("\n")
          : "生词本还是空的～先发一句卡住的英文给我吧。",
      );
      break;
    }
    case "simpler":
      if (!state.last) {
        await linq.send(m.chatId, "先发一句英文给我，我讲完你再回「?」就能听到更简单的版本。");
        break;
      }
      await linq.react(m.messageId, "like");
      await explainAndReply(env, linq, { chatId: m.chatId, replyTo: state.last.userMsgId }, state, {
        sentence: state.last.sentence,
        level: "simple",
      });
      break;
    case "followup":
      await linq.react(m.messageId, "👀");
      await explainAndReply(env, linq, { chatId: m.chatId, replyTo: m.messageId }, state, {
        sentence: state.last!.sentence,
        level: "normal",
        question: intent.question,
        focus: intent.focus,
      });
      break;
    case "explain":
      await linq.react(m.messageId, "👀");
      await explainAndReply(env, linq, { chatId: m.chatId, replyTo: m.messageId }, state, {
        sentence: intent.sentence,
        level: "normal",
        question: intent.question,
      });
      if (firstContact) {
        await linq.send(m.chatId, "👋 我是 EasySink。之后卡住的句子都可以发给我；发「在读 书名」让讲解更贴合你的书。");
      }
      break;
  }
  state.greeted = true;
  await saveState(env, m.chatId, state);
}

async function handleReaction(env: Env, r: InboundReaction) {
  if (r.fromMe || !r.messageId) return;
  if (!["question", "❓", "?"].includes(r.reaction)) return;
  const sent = (await env.STATE.get(`sent:${r.messageId}`, "json").catch(() => null)) as
    | { chatId: string; sentence: string; userMsgId: string }
    | null;
  if (!sent) return; // not one of our explanations
  const linq = new Linq(env);
  const chatId = r.chatId || sent.chatId;
  const state = await getState(env, chatId);
  await explainAndReply(env, linq, { chatId, replyTo: sent.userMsgId }, state, {
    sentence: sent.sentence,
    level: "simple",
  });
  await saveState(env, chatId, state);
}

export async function handleWebhook(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const raw = await request.text();
  if (!(await verifyWebhook(env, request.headers, raw))) {
    return new Response("invalid signature", { status: 401 });
  }
  let body: Record<string, any>;
  try {
    body = JSON.parse(raw);
  } catch {
    return new Response("bad json", { status: 400 });
  }
  const evt = parseEvent(body, request.headers.get("webhook-id"));

  // Dedupe retries (same event id) for a day.
  const dedupeKey = `evt:${evt.eventId}`;
  if (await env.STATE.get(dedupeKey)) return Response.json({ ok: true, duplicate: true });
  await env.STATE.put(dedupeKey, "1", { expirationTtl: DAY });

  // Acknowledge immediately; do the slow work (LLM + Linq calls) in the background.
  if (evt.kind === "message") ctx.waitUntil(handleMessage(env, evt).catch((e) => console.error("handleMessage", e)));
  else if (evt.kind === "reaction")
    ctx.waitUntil(handleReaction(env, evt).catch((e) => console.error("handleReaction", e)));
  return Response.json({ ok: true });
}
