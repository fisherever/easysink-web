import type { Env } from "./env";
import { explain, normalizeRequest } from "./explain";
import { handleWebhook } from "./webhook";

// Best-effort per-isolate rate limit for the public explain endpoint (protects model credits).
const hits = new Map<string, { n: number; reset: number }>();
function rateLimited(ip: string, limit = 30, windowMs = 60_000): boolean {
  const now = Date.now();
  const h = hits.get(ip);
  if (!h || h.reset < now) {
    hits.set(ip, { n: 1, reset: now + windowMs });
    if (hits.size > 5000) hits.clear();
    return false;
  }
  h.n++;
  return h.n > limit;
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname === "/webhook/linq" && request.method === "POST") {
      return handleWebhook(request, env, ctx);
    }

    if (pathname === "/api/explain" && request.method === "POST") {
      const ip = request.headers.get("CF-Connecting-IP") ?? "local";
      if (rateLimited(ip)) return json({ error: "太快啦，稍等一下再点～" }, 429);
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return json({ error: "invalid json" }, 400);
      }
      const req = normalizeRequest(body);
      if (typeof req === "string") return json({ error: req }, 400);
      try {
        return json(await explain(env, req));
      } catch (e) {
        console.error("explain error", (e as Error).message);
        return json({ error: "讲解服务暂时不可用，请稍后再试" }, 502);
      }
    }

    if (pathname === "/api/config") {
      return json({
        imessageNumber: env.LINQ_PUBLIC_NUMBER || null,
        mock: !env.OPENROUTER_API_KEY,
        model: env.OPENROUTER_MODEL,
        provider: "OpenRouter (free models)",
      });
    }

    if (pathname === "/api/health") return json({ ok: true });

    if (pathname === "/api/debug/outbox" && env.DEV_MODE === "1") {
      if (request.method === "DELETE") {
        await env.STATE.delete("debug:outbox");
        return json({ cleared: true });
      }
      return json((await env.STATE.get("debug:outbox", "json")) ?? []);
    }

    if (pathname.startsWith("/api/") || pathname.startsWith("/webhook/")) {
      return json({ error: "not found" }, 404);
    }
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
