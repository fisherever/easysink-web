#!/usr/bin/env node
// Smoke test for the web side: assets, config, explain (mock or real), validation.
const BASE = process.argv[2] || "http://127.0.0.1:8787";
let failures = 0;
const check = (cond, what) => { console.log(`${cond ? "PASS" : "FAIL"} ${what}`); if (!cond) failures++; };

let r = await fetch(BASE + "/");
check(r.ok && (await r.text()).includes("EasySink"), "GET / serves the reader");
r = await fetch(BASE + "/books/index.json");
const idx = await r.json();
check(idx.length === 3, `book index lists 3 books (${idx.map((b) => b.id).join(", ")})`);
r = await fetch(BASE + "/books/pride-and-prejudice.json");
check(r.ok, "book JSON served");
const cfg = await (await fetch(BASE + "/api/config")).json();
console.log("config:", JSON.stringify(cfg));

r = await fetch(BASE + "/api/explain", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    sentence: "It is a truth universally acknowledged, that a single man in possession of a good fortune, must be in want of a wife.",
    book: "Pride and Prejudice",
    context: "",
  }),
});
const ex = await r.json();
check(r.ok && ex.translation && Array.isArray(ex.keyPoints), "explain returns structured JSON");
console.log(JSON.stringify(ex, null, 1));

r = await fetch(BASE + "/api/explain", {
  method: "POST",
  headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
  body: JSON.stringify({ sentence: "To Sherlock Holmes she is always the woman.", book: "Sherlock Holmes" }),
});
const sse = await r.text();
const evs = [...sse.matchAll(/^event: (\w+)$/gm)].map((m) => m[1]);
check((r.headers.get("content-type") || "").includes("text/event-stream") && evs.indexOf("partial") >= 0 && evs.at(-1) === "done" && evs.indexOf("partial") < evs.indexOf("done"),
  `explain streams over SSE: partial before done (${evs.join(",")})`);

r = await fetch(BASE + "/api/explain", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sentence: "你好" }) });
check(r.status === 400, "rejects non-English input");
r = await fetch(BASE + "/api/debug/nothing");
check(r.status === 404, "unknown api path 404");
process.exit(failures ? 1 : 0);
