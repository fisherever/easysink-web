// Live test of src/explain.ts under Node (workerd in the dev VM can't use the egress proxy).
// Usage: OPENROUTER_API_KEY=... node scripts/live-explain.mjs   (bundles src/explain.ts with esbuild first)
import { build } from "esbuild";
import { readFileSync } from "node:fs";

const out = "/tmp/easysink-explain.mjs";
await build({ entryPoints: ["src/explain.ts"], bundle: true, format: "esm", platform: "neutral", outfile: out, logLevel: "error" });
const { explain, modelChain } = await import(out + "?t=" + Date.now());

const cfg = readFileSync("wrangler.jsonc", "utf8");
const v = (k) => cfg.match(new RegExp(`"${k}"\\s*:\\s*"([^"]*)"`))[1];
const store = new Map();
const env = {
  OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
  OPENROUTER_BASE_URL: v("OPENROUTER_BASE_URL"),
  OPENROUTER_MODEL: process.env.OPENROUTER_MODEL || v("OPENROUTER_MODEL"),
  OPENROUTER_FALLBACK_MODELS: process.env.OPENROUTER_FALLBACK_MODELS ?? v("OPENROUTER_FALLBACK_MODELS"),
  STATE: { get: async (k) => (store.has(k) ? JSON.parse(store.get(k)) : null), put: async (k, val) => void store.set(k, val) },
};
console.log("chain:", modelChain(env).join(" → "));
const sentence = "In my younger and more vulnerable years my father gave me some advice that I’ve been turning over in my mind ever since.";
const req = { book: "The Great Gatsby", sentence, context: sentence };
const t0 = Date.now();
const ex = await explain(env, req);
console.log(`(${Date.now() - t0}ms)`, JSON.stringify(ex, null, 2));
const again = await explain(env, req);
console.log("second call cached:", again.cached === true);
