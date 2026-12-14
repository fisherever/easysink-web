#!/usr/bin/env node
// Offline tests for streaming explain: incremental parsing, fail-fast fallback, caps, cache.
// No network, no key: OpenRouter is replaced by a fake fetch that streams SSE with delays.
// Usage: node scripts/stream-test.mjs
import { build } from "esbuild";

const out = "/tmp/easysink-explain-stream-test.mjs";
await build({ entryPoints: ["src/explain.ts"], bundle: true, format: "esm", platform: "neutral", outfile: out, logLevel: "error" });
const { parseSections, explainStream, explain } = await import(out + "?t=" + Date.now());

let failures = 0;
const check = (cond, what) => { console.log(`${cond ? "PASS" : "FAIL"} ${what}`); if (!cond) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- parser ----------
const full = [
  "意思：有一条举世公认的真理：凡是有钱的单身汉，总想娶个太太。",
  "难点：universally acknowledged | 公认的 | 带反讽",
  "难点：in want of | 缺少、需要",
  "结构：无",
  "读下去：开篇即反讽。",
].join("\n");
let p = parseSections("意思：有一条举世公认");
check(p.translation === "有一条举世公认", "partial meaning is visible before its line ends");
p = parseSections(full.split("\n").slice(0, 2).join("\n"));
check(p.keyPoints.length === 0, "an unfinished hard-word line is held back");
p = parseSections(full.split("\n").slice(0, 3).join("\n"));
check(p.keyPoints.length === 1 && p.keyPoints[0].note === "带反讽", "a completed hard-word line is parsed with note");
p = parseSections(full, true);
check(p.keyPoints.length === 2 && p.structure === "" && p.tip === "开篇即反讽。", "final parse: 2 hard words, '无' structure → empty, tip");
p = parseSections("<think>let me think</think>\n**意思**：好的。\n难点：x | y", true);
check(p.translation === "好的。" && p.keyPoints.length === 1, "strips <think> blocks and markdown bold labels");
p = parseSections('{"translation":"JSON 版","keyPoints":[{"term":"a","meaning":"b"}],"structure":"","tip":"t"}', true);
check(p.translation === "JSON 版" && p.keyPoints.length === 1, "JSON output still accepted as fallback");
p = parseSections("回答：因为反讽。\n意思：译文", true);
check(p.answer === "因为反讽。" && p.translation === "译文", "answer line parsed");

// ---------- fake OpenRouter ----------
const enc = new TextEncoder();
function sseResponse(pieces, { firstDelay = 0, gap = 20, stallAfter = -1 } = {}, signal) {
  const body = new ReadableStream({
    async start(ctrl) {
      const aborted = () => signal?.aborted;
      const onAbort = () => { try { ctrl.error(new Error("aborted")); } catch {} };
      signal?.addEventListener("abort", onAbort);
      ctrl.enqueue(enc.encode(": OPENROUTER PROCESSING\n\n"));
      await sleep(firstDelay);
      for (let i = 0; i < pieces.length; i++) {
        if (aborted()) return;
        if (i === stallAfter) { await sleep(60_000); return; }
        ctrl.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: pieces[i] } }] })}\n\n`));
        await sleep(gap);
      }
      if (aborted()) return;
      ctrl.enqueue(enc.encode("data: [DONE]\n\n"));
      ctrl.close();
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}
const chunks = full.match(/[\s\S]{1,6}/g);
function fakeFetch(behaviour, calls) {
  return async (url, init) => {
    const model = JSON.parse(init.body).model;
    calls.push(model);
    const b = behaviour[model] || { status: 404 };
    if (b.status) return new Response("{}", { status: b.status });
    return sseResponse(chunks, b, init.signal);
  };
}
function mkEnv() {
  const store = new Map();
  return {
    OPENROUTER_API_KEY: "test-key",
    OPENROUTER_BASE_URL: "https://example.invalid/api/v1",
    OPENROUTER_MODEL: "a/slow:free",
    OPENROUTER_FALLBACK_MODELS: "b/limited:free,c/fast:free,d/paid",
    STATE: { get: async (k) => (store.has(k) ? JSON.parse(store.get(k)) : null), put: async (k, v) => void store.set(k, v) },
    _store: store,
  };
}
const req = { sentence: "It is a truth universally acknowledged.", book: "Pride and Prejudice", level: "normal" };
const fast = { firstTokenMs: 300, hedgeMs: 10_000, idleMs: 300, noMeaningMs: 3000, totalMs: 5000 }; // hedging off unless a test turns it on

// 1) first model never sends a token → fail fast; second is 429 → next; third streams.
{
  const env = mkEnv();
  const calls = [];
  const events = [];
  const t0 = Date.now();
  let firstMeaningAt = 0;
  const ex = await explainStream(env, req, (e) => {
    events.push(e);
    if (e.type === "partial" && !firstMeaningAt) firstMeaningAt = Date.now() - t0;
  }, { ...fast, fetchImpl: fakeFetch({ "a/slow:free": { firstDelay: 10_000 }, "b/limited:free": { status: 429 }, "c/fast:free": {} }, calls) });
  check(ex && ex.model === "c/fast:free", `falls back to the streaming model (${ex?.model})`);
  check(!calls.includes("d/paid"), "never calls a non-:free model");
  check(events.filter((e) => e.type === "switch").length === 2, "emits 2 switch events (timeout, 429)");
  const firstPartial = events.find((e) => e.type === "partial");
  check(firstPartial && firstPartial.ex.translation && firstPartial.ex.keyPoints.length === 0, "first partial carries the meaning before any hard word");
  check(firstMeaningAt > 0 && firstMeaningAt < 800, `first meaning after ${firstMeaningAt}ms (slow model cut at 300ms)`);
  check(events.at(-1).type === "done" && ex.keyPoints.length === 2, "ends with one done event and full sections");
  // cache
  const calls2 = [];
  const ev2 = [];
  const again = await explainStream(env, req, (e) => ev2.push(e), { ...fast, fetchImpl: fakeFetch({}, calls2) });
  check(again.cached === true && calls2.length === 0 && ev2.length === 1 && ev2[0].type === "done", "cache hit: instant single done event, no model call");
}

// 1b) hedging: slow first model (would answer after 1.5s) races a fast second one started at 200ms.
{
  const env = mkEnv();
  const calls = [];
  const events = [];
  const t0 = Date.now();
  let firstMeaningAt = 0;
  const ex = await explainStream(env, req, (e) => {
    events.push(e);
    if (e.type === "partial" && !firstMeaningAt) firstMeaningAt = Date.now() - t0;
  }, { ...fast, firstTokenMs: 5000, hedgeMs: 200, fetchImpl: fakeFetch({ "a/slow:free": { firstDelay: 1500 }, "b/limited:free": {} }, calls) });
  check(ex && ex.model === "b/limited:free" && calls.join(",") === "a/slow:free,b/limited:free", `hedge: second model started early and won (${ex?.model}, calls ${calls.join(",")})`);
  check(firstMeaningAt > 150 && firstMeaningAt < 700, `hedge: first meaning after ${firstMeaningAt}ms instead of ~1500ms`);
  check(events.every((e) => e.type !== "partial" || e.model === "b/limited:free"), "hedge: only the winner's text reaches the reader");
}

// 2) stream stalls after the meaning arrived → keep partial answer, don't restart.
{
  const env = mkEnv();
  const calls = [];
  const ex = await explainStream(env, req, () => {}, { ...fast, fetchImpl: fakeFetch({ "a/slow:free": { stallAfter: 8 } }, calls) });
  check(ex && ex.partial === true && ex.translation.length > 6 && calls.length === 1, "stall after meaning → returns partial explanation from same model");
  check(env._store.size === 0, "partial answers are not cached");
}

// 3) everything slow → clear error within the no-meaning cap.
{
  const env = mkEnv();
  const calls = [];
  const events = [];
  const t0 = Date.now();
  const ex = await explainStream(env, req, (e) => events.push(e), {
    ...fast,
    fetchImpl: fakeFetch({ "a/slow:free": { firstDelay: 10_000 }, "b/limited:free": { firstDelay: 10_000 }, "c/fast:free": { firstDelay: 10_000 } }, calls),
  });
  const took = Date.now() - t0;
  check(ex === null && events.at(-1).type === "error", "all models slow → error event");
  check(took < fast.noMeaningMs + 500, `error arrives within the cap (${took}ms ≤ ${fast.noMeaningMs + 500}ms)`);
}

// 4) non-streaming wrapper (iMessage webhook path) still returns an Explanation / throws.
{
  const env = mkEnv();
  const ex = await explain(env, req, { ...fast, fetchImpl: fakeFetch({ "a/slow:free": {} }, []) });
  check(ex.translation && ex.keyPoints.length === 2 && ex.model === "a/slow:free", "explain() wrapper returns full Explanation");
  let threw = false;
  try { await explain(mkEnv(), req, { ...fast, fetchImpl: fakeFetch({}, []) }); } catch { threw = true; }
  check(threw, "explain() wrapper throws when every model fails");
}

// 5) mock mode (no key) streams meaning first, then done.
{
  const env = { ...mkEnv(), OPENROUTER_API_KEY: "" };
  const events = [];
  const ex = await explainStream(env, { ...req, sentence: "It is a truth universally acknowledged, that a single man in possession of a good fortune, must be in want of a wife." }, (e) => events.push(e));
  const types = events.map((e) => e.type).join(",");
  check(ex.mock && types === "model,partial,partial,done", `mock mode streams (${types})`);
}

console.log(failures ? `${failures} FAILED` : "all stream tests passed");
process.exit(failures ? 1 : 0);
