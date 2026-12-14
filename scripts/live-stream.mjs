// Live timing of streaming explain under Node (workerd in the dev VM can't use the egress proxy).
// Usage: OPENROUTER_API_KEY=... [CHAIN="m1:free,m2:free"] node scripts/live-stream.mjs long|short
import { build } from "esbuild";
import { readFileSync } from "node:fs";

const out = "/tmp/easysink-explain-live.mjs";
await build({ entryPoints: ["src/explain.ts"], bundle: true, format: "esm", platform: "neutral", outfile: out, logLevel: "error" });
const { explainStream, modelChain } = await import(out + "?t=" + Date.now());
const cfg = readFileSync("wrangler.jsonc", "utf8");
const v = (k) => cfg.match(new RegExp(`"${k}"\\s*:\\s*"([^"]*)"`))[1];
const chain = (process.env.CHAIN || [v("OPENROUTER_MODEL"), v("OPENROUTER_FALLBACK_MODELS")].join(",")).split(",");
const env = {
  OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
  OPENROUTER_BASE_URL: v("OPENROUTER_BASE_URL"),
  OPENROUTER_MODEL: chain[0],
  OPENROUTER_FALLBACK_MODELS: chain.slice(1).join(","),
  STATE: { get: async () => null, put: async () => {} },
};
const S = {
  long: "When the “Jazz History of the World” was over, girls were putting their heads on men’s shoulders in a puppyish, convivial way, girls were swooning backward playfully into men’s arms, even into groups, knowing that someone would arrest their falls—but no one swooned backward on Gatsby, and no French bob touched Gatsby’s shoulder, and no singing quartets were formed with Gatsby’s head for one link.",
  short: "In my younger and more vulnerable years my father gave me some advice that I’ve been turning over in my mind ever since.",
};
const which = process.argv[2] || "short";
console.log("chain:", modelChain(env).join(" → "), "| sentence:", which, S[which].length, "chars");
const t0 = Date.now();
let first = 0;
const ex = await explainStream(env, { sentence: S[which], book: "The Great Gatsby", level: "normal" }, (e) => {
  const t = Date.now() - t0;
  if (e.type === "model") console.log(`${t}ms try ${e.model}`);
  if (e.type === "switch") console.log(`${t}ms switch from ${e.from}: ${e.reason}`);
  if (e.type === "partial" && !first) { first = t; console.log(`${t}ms FIRST MEANING (${e.model}): ${e.ex.translation.slice(0, 30)}…`); }
  if (e.type === "error") console.log(`${t}ms ERROR ${e.message}`);
});
const total = Date.now() - t0;
if (ex) console.log(`${total}ms DONE model=${ex.model} partial=${!!ex.partial} keyPoints=${ex.keyPoints.length} structure=${ex.structure ? "yes" : "no"} tip=${ex.tip ? "yes" : "no"}\n意思：${ex.translation}\n难点：${ex.keyPoints.map((k) => k.term).join(" / ")}`);
