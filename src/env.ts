export interface Env {
  ASSETS: Fetcher;
  STATE: KVNamespace;

  // OpenRouter (OpenAI-compatible API) — zero-priced ":free" models only
  OPENROUTER_BASE_URL: string;
  OPENROUTER_MODEL: string;
  OPENROUTER_FALLBACK_MODELS: string; // comma-separated, tried in order on 429/5xx/timeout
  OPENROUTER_API_KEY?: string; // secret; absent => mock explanations
  PUBLIC_URL?: string;

  // Linq Partner API v3 (iMessage)
  LINQ_API_BASE: string;
  LINQ_API_KEY?: string; // secret; absent => dry-run (calls are logged, not sent)
  LINQ_WEBHOOK_SECRET?: string; // secret "whsec_..." from the webhook subscription
  LINQ_PUBLIC_NUMBER?: string;

  // Merry Shipmas "Connect your app" ingest ping
  MS_INGEST_URL?: string;
  MS_INGEST_KEY?: string; // secret

  DEV_MODE?: string; // "1" enables /api/debug/* locally
}
