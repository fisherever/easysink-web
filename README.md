# EasySink — English books, one text away

**EasySink** helps native Chinese speakers with intermediate English read real English novels. Tap any sentence in the web reader — or just text it over iMessage — and get a context-aware Chinese explanation: a natural translation, the key words and phrases as used *in this sentence*, and a breakdown of long sentences. Too hard? Ask for "simpler" (或回一个 `?`).

Built for **Merry Shipmas 2026** (main challenge: Linq "One Text Away").

## What's inside

| Part | Path | Notes |
|---|---|---|
| Web reader (no login) | `public/` | Chinese UI, library of 3 public-domain books, paged / two-page spread on wide screens, tap or select a sentence → explanation panel, "再简单点", word list in `localStorage`, day/night theme, font size, reading progress |
| `POST /api/explain` | `src/explain.ts` | Calls an LLM through OpenRouter (free models only), structured JSON, sentence + surrounding paragraph + book title as context, KV cache |
| `POST /webhook/linq` | `src/webhook.ts`, `src/linq.ts` | iMessage bot via Linq Partner API |
| Router | `src/index.ts` | `/api/*`, `/webhook/*` hit the Worker; everything else is static assets |

Runs on **Cloudflare Workers** (static assets + one Worker + one KV namespace).

## How it uses Linq (iMessage)

`POST /webhook/linq` receives Linq webhook events and:

1. **Verifies the signature** (Standard Webhooks style: `webhook-id`, `webhook-timestamp`, `webhook-signature` with `v1,` HMAC-SHA256, 5-minute tolerance) using `LINQ_WEBHOOK_SECRET`. Bad signature → `401`.
2. **Returns `200` immediately** (Linq times out in ~10 s), then does the real work in `ctx.waitUntil`.
3. De-duplicates retries by event id, ignores our own outbound messages (no loops).
4. Marks the chat read, **reacts** to the message (👀 tapback / custom emoji), **starts the typing indicator**, generates the explanation, and **replies threaded** to the user's original message (`reply_to`).
5. Commands:
   - any English sentence → explanation
   - `?` / `❓` (or a ❓ reaction on our reply) → simpler version of the last explanation
   - `book <name>` / "在读 Gatsby" → sets the book context for later explanations
   - `words` / `生词` → recent key words
   - a Chinese follow-up question → answered about the last sentence
6. **No links in the first message of a new conversation** (Linq deliverability rule). The welcome is plain text; the web-reader link is only offered later.
7. Optional **Merry Shipmas ingest ping** once per sender (`X-MS-Ingest-Key` header). It sends a SHA-256 hash of the sender handle, never the phone number. Skipped if `MS_INGEST_URL` or `MS_INGEST_KEY` is missing. ⚠️ The exact endpoint and payload must be copied from the project page's "Connect your app" snippet before going live.

Linq API base (visible in `wrangler.jsonc`): `https://api.linqapp.com/api/partner/v3`. Without `LINQ_API_KEY` the Linq client runs **dry-run**: outgoing calls are only logged (and, with `DEV_MODE=1`, stored for `GET /api/debug/outbox`).

## How it uses the model (OpenRouter, free models only)

- OpenAI-compatible endpoint: **`https://openrouter.ai/api/v1`** (`OPENROUTER_BASE_URL` in `wrangler.jsonc`)
- Default model: **`nvidia/nemotron-3-ultra-550b-a55b:free`** (`OPENROUTER_MODEL`)
- Fallbacks, tried in order on 429 / 5xx / timeout / unparseable output (`OPENROUTER_FALLBACK_MODELS`):
  `nvidia/nemotron-3.5-super-vl:free`, `google/gemma-4-31b-it:free`, `meta/muse-ember-1.1:free`, `nvidia/nemotron-3.5-lightning:free`
- **Streaming (v2)**: `/api/explain` with `Accept: text/event-stream` streams Server-Sent Events. The model writes
  line-delimited sections with the meaning (意思) first, so the reader sees it within seconds while hard words and
  structure follow. Fail fast: a model gets ~7 s to show a first visible token (reasoning is turned off), and if the
  current model is silent for 3.5 s the next free model starts in parallel — the first to write the meaning wins.
  If no meaning has appeared after 20 s the reader gets a clear message and a retry button. Plain JSON still works
  (the iMessage webhook uses it).
- **Only ids ending in `:free` are ever called** — anything else is filtered out in `modelChain()`; no paid fallback exists.
- Results are cached in KV for 30 days by SHA-256 of (level, book, sentence, focus); follow-up questions are not cached.
- With no `OPENROUTER_API_KEY` the app runs in **mock mode**: canned, clearly-labelled sample explanations (real ones for each book's opening sentence) so the UI and bot can be tested offline.

The default was picked on 2026-12-13 after a liveness probe of OpenRouter's zero-priced models: Nemotron 3 Ultra gave the most natural Chinese translation and was the fastest of the three tested. Free models come and go, so the list is just config — change it without touching code.

## Run locally

```bash
npm install
cp .dev.vars.example .dev.vars        # leave keys empty → mock / dry-run mode
npm run dev                           # wrangler dev → http://127.0.0.1:8787
npm run test:explain                  # smoke test: reader, books, /api/explain (JSON + SSE)
npm run test:stream                   # offline: streaming parser, timeout fallback, hedging, caps, cache
npm run test:webhook                  # signs and posts sample Linq webhooks (11 checks)
OPENROUTER_API_KEY=... node scripts/live-explain.mjs   # one real explain call under Node (optional)
```

`npm run books` rebuilds `public/books/*.json` from Standard Ebooks sources (`tools/build_books.py`).

## Deploy (Cloudflare Workers Free plan)

```bash
npx wrangler kv namespace create STATE          # put the id into wrangler.jsonc
npx wrangler secret put OPENROUTER_API_KEY
npx wrangler secret put LINQ_API_KEY
npx wrangler secret put LINQ_WEBHOOK_SECRET
npx wrangler secret put MS_INGEST_KEY           # optional
npx wrangler deploy
```

Then set `LINQ_PUBLIC_NUMBER`, `PUBLIC_URL` and `MS_INGEST_URL` in `wrangler.jsonc` and point the Linq webhook subscription at `https://<your-worker>/webhook/linq`. No secrets live in this repo.

## Books

From [Standard Ebooks](https://standardebooks.org), which releases its editions to the public domain under CC0; the texts are public domain in the United States:

- *The Adventures of Sherlock Holmes* — Arthur Conan Doyle (first 3 stories)
- *Pride and Prejudice* — Jane Austen (chapters 1–6)
- *The Great Gatsby* — F. Scott Fitzgerald (chapters 1–3; US public domain since 2021)

Copyright may differ outside the US.

## Prior work & AI disclosure

- **Concepts reused** from Fisher's own **EasySink macOS app** (the tap-a-sentence, explain-in-Chinese reading idea). No code from that app was copied; this web/iMessage version is a new codebase.
- **All code in this repository was written during Merry Shipmas, Dec 12–19, 2026, with AI coding agents** under Fisher's direction.
- Explanations are generated by free LLMs via OpenRouter and can be wrong; they are a reading aid, not a reference.
- Tools: Cloudflare Workers / Wrangler, TypeScript, esbuild, lxml (book build), Standard Ebooks texts.

## 中文说明

EasySink 是给英语中级、想读英文原著的中文读者用的：在网页阅读器里点任意一句，或者直接用 iMessage 把句子发过来，就能收到结合上下文的中文讲解，包括意译、本句里的难词和短语、长句结构拆解。看不懂可以点“再简单点”，或者回一个 `?`。

- 讲解只用 OpenRouter 上的**免费模型**（代码只放行以 `:free` 结尾的模型），主模型限流或出错时自动切到备用模型；没配 key 时走演示模式。
- iMessage 部分接的是 Linq：验签后先回 200，再在后台加表情回应、显示“正在输入”，最后在原消息下线程回复；新会话的第一条消息不带链接。
- 本地运行：`npm install && npm run dev`；测试：`npm run test:explain`、`npm run test:webhook`。
- 复用说明：沿用了 Fisher 的 EasySink macOS 应用的理念，代码是 2026-12-12 至 12-19 期间借助 AI 编程代理新写的。

MIT License.
