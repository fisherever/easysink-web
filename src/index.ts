import type { Env } from "./env";
import { explain, explainStream, normalizeRequest, type StreamEvent } from "./explain";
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
      // Streaming (SSE): the meaning shows up as soon as the model writes it.
      if ((request.headers.get("Accept") || "").includes("text/event-stream")) {
        const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
        const writer = writable.getWriter();
        const enc = new TextEncoder();
        let closed = false;
        const send = async (e: StreamEvent) => {
          if (closed) return;
          try {
            await writer.write(enc.encode(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`));
          } catch {
            closed = true; // client went away
          }
        };
        ctx.waitUntil(
          (async () => {
            try {
              await writer.write(enc.encode(": connected\n\n")).catch(() => {}); // flush headers immediately
              await explainStream(env, req, send);
            } catch (e) {
              console.error("explain stream error", (e as Error).message);
              await send({ type: "error", message: "讲解服务暂时不可用，请稍后再试" });
            } finally {
              closed = true;
              await writer.close().catch(() => {});
            }
          })(),
        );
        return new Response(readable, {
          headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Accel-Buffering": "no",
          },
        });
      }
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
