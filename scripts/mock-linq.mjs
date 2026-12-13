#!/usr/bin/env node
// Post signed sample Linq webhooks to the local worker and print what the bot "sent".
// Usage: npm run dev (in another terminal), then: node scripts/mock-linq.mjs [baseUrl]
// Uses the LINQ_WEBHOOK_SECRET from .dev.vars and runs with LINQ_API_KEY empty (dry-run outbox).
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

const BASE = process.argv[2] || "http://127.0.0.1:8787";
const vars = Object.fromEntries(
  readFileSync(new URL("../.dev.vars", import.meta.url), "utf8")
    .split("\n")
    .filter((l) => l.includes("=") && !l.startsWith("#"))
    .map((l) => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim()]),
);
const SECRET = vars.LINQ_WEBHOOK_SECRET;
if (!SECRET) throw new Error("LINQ_WEBHOOK_SECRET missing in .dev.vars");

const CHAT = "chat-" + randomUUID().slice(0, 8);
const USER = "+15555550123";
const BOT = "+15555550999";

function sign(id, ts, body) {
  const key = Buffer.from(SECRET.replace(/^whsec_/, ""), "base64");
  return createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest("base64");
}

async function post(payload, { badSig = false } = {}) {
  const body = JSON.stringify(payload);
  const id = payload.event_id;
  const ts = String(Math.floor(Date.now() / 1000));
  const res = await fetch(`${BASE}/webhook/linq?version=2026-02-03`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": ts,
      "webhook-signature": `v1,${badSig ? "AAAA" + sign(id, ts, body).slice(4) : sign(id, ts, body)}`,
    },
    body,
  });
  return { status: res.status, body: await res.text() };
}

// 2026-02-03 payload shape (message at data.id, nested chat + sender_handle + parts)
function msg(text, opts = {}) {
  return {
    api_version: "v3",
    webhook_version: "2026-02-03",
    event_type: "message.received",
    event_id: opts.eventId || randomUUID(),
    created_at: new Date().toISOString(),
    data: {
      id: opts.msgId || "msg-" + randomUUID().slice(0, 8),
      chat: { id: CHAT, is_group: false, owner_handle: { handle: BOT, is_me: true } },
      direction: opts.fromMe ? "outbound" : "inbound",
      sender_handle: { handle: opts.fromMe ? BOT : USER, is_me: !!opts.fromMe },
      service: "iMessage",
      parts: [{ type: "text", value: text }],
      sent_at: new Date().toISOString(),
    },
  };
}

// 2025-01-01 payload shape (data.chat_id, data.from, data.message.parts)
function msgV1(text) {
  return {
    api_version: "v3",
    event_type: "message.received",
    event_id: randomUUID(),
    data: {
      chat_id: CHAT,
      from: USER,
      recipient_phone: BOT,
      is_from_me: false,
      service: "iMessage",
      message: { id: "msg-" + randomUUID().slice(0, 8), parts: [{ type: "text", value: text }] },
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function outbox() {
  return (await fetch(`${BASE}/api/debug/outbox`)).json();
}
let seen = 0;
async function showNew(label) {
  await sleep(1200); // background work runs in waitUntil
  const box = await outbox();
  const fresh = box.slice(seen);
  seen = box.length;
  console.log(`\n=== ${label} → ${fresh.length} Linq call(s)`);
  for (const c of fresh) {
    const text = c.body?.message?.parts?.[0]?.value;
    const extra = c.body?.message?.reply_to ? `  [reply_to ${c.body.message.reply_to.message_id}]` : "";
    console.log(`  ${c.method} ${c.path}${extra}${c.body?.type ? "  " + JSON.stringify(c.body) : ""}`);
    if (text) console.log("    " + text.replace(/\n/g, "\n    "));
  }
  return fresh;
}

let failures = 0;
const check = (cond, what) => {
  console.log(`  ${cond ? "PASS" : "FAIL"} ${what}`);
  if (!cond) failures++;
};

await fetch(`${BASE}/api/debug/outbox`, { method: "DELETE" });

let r = await post(msg("hi"), { badSig: true });
console.log(`bad signature → HTTP ${r.status}`);
check(r.status === 401, "rejects bad signature");

r = await post(msg("你好"));
check(r.status === 200, "acks first message with 200");
let calls = await showNew("first contact (Chinese, no sentence)");
const welcome = calls.find((c) => c.path.endsWith("/messages"));
check(!!welcome && !/https?:\/\//.test(welcome.body.message.parts[0].value), "welcome sent, contains no links");

r = await post(msg("在读 Pride and Prejudice"));
calls = await showNew("set book");
check(calls.some((c) => c.path.includes("/reactions")), "reacts to book message");

const sentId = "msg-sentence-1";
const evt = msg(
  "It is a truth universally acknowledged, that a single man in possession of a good fortune, must be in want of a wife.",
  { msgId: sentId },
);
r = await post(evt);
calls = await showNew("explain a sentence");
check(calls.some((c) => c.path === "/chats/" + CHAT + "/typing" && c.method === "POST"), "typing indicator started");
check(calls.some((c) => c.path === `/messages/${sentId}/reactions`), "👀 reaction on the user's message");
check(calls.some((c) => c.body?.message?.reply_to?.message_id === sentId), "reply is threaded to the original message");

r = await post(evt);
check(r.body.includes("duplicate"), "duplicate event id is ignored (retry-safe)");

r = await post(msg("?"));
calls = await showNew("simpler please (?)");
check(calls.some((c) => /简单说/.test(c.body?.message?.parts?.[0]?.value || "")), "simpler version sent");

r = await post(msg("in want of 还能怎么用？"));
calls = await showNew("follow-up question in Chinese");
check(calls.some((c) => /回答/.test(c.body?.message?.parts?.[0]?.value || "")), "follow-up answered");

r = await post(msg("生词"));
calls = await showNew("word list");
check(calls.some((c) => /universally acknowledged/.test(c.body?.message?.parts?.[0]?.value || "")), "word list includes terms");

r = await post(msg("echo from bot", { fromMe: true }));
calls = await showNew("bot's own outbound message");
check(calls.length === 0, "ignores is_me / outbound messages (no loops)");

r = await post(msgV1("To Sherlock Holmes she is always the woman."));
calls = await showNew("legacy 2025-01-01 payload");
check(calls.some((c) => c.path.endsWith("/messages")), "legacy payload shape handled");

console.log(failures ? `\n${failures} check(s) FAILED` : "\nAll webhook checks passed.");
process.exit(failures ? 1 : 0);
