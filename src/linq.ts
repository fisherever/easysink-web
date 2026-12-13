import type { Env } from "./env";

// ---------------------------------------------------------------------------
// Signature verification — Linq uses the Standard Webhooks scheme:
// headers webhook-id / webhook-timestamp / webhook-signature ("v1,<base64>" …),
// signed content `${id}.${timestamp}.${rawBody}`, HMAC-SHA256 with the base64
// secret that follows the "whsec_" prefix.
// ---------------------------------------------------------------------------

const TOLERANCE_SECONDS = 5 * 60;

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64(bytes: ArrayBuffer): string {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s);
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function signPayload(secret: string, id: string, ts: string, body: string): Promise<string> {
  const keyBytes = b64ToBytes(secret.replace(/^whsec_/, ""));
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${ts}.${body}`));
  return bytesToB64(sig);
}

export async function verifyWebhook(env: Env, headers: Headers, rawBody: string): Promise<boolean> {
  const secret = env.LINQ_WEBHOOK_SECRET;
  if (!secret) return false;
  const id = headers.get("webhook-id");
  const ts = headers.get("webhook-timestamp");
  const sigHeader = headers.get("webhook-signature");
  if (!id || !ts || !sigHeader) return false;
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(ts)) > TOLERANCE_SECONDS) return false;
  const expected = await signPayload(secret, id, ts, rawBody);
  return sigHeader
    .split(" ")
    .map((s) => s.trim())
    .filter(Boolean)
    .some((s) => {
      const [ver, val] = s.split(",", 2);
      return ver === "v1" && !!val && timingSafeEqual(val, expected);
    });
}

// ---------------------------------------------------------------------------
// Event normalisation — accept both payload versions (2025-01-01 and 2026-02-03).
// ---------------------------------------------------------------------------

export interface InboundMessage {
  kind: "message";
  eventId: string;
  chatId: string;
  messageId: string;
  sender: string;
  text: string;
  fromMe: boolean;
  isGroup: boolean;
  repliedToId?: string;
}

export interface InboundReaction {
  kind: "reaction";
  eventId: string;
  chatId: string;
  messageId: string; // the message that was reacted to
  reaction: string;
  fromMe: boolean;
  sender: string;
}

export type InboundEvent = InboundMessage | InboundReaction | { kind: "other"; eventId: string; type: string };

type J = Record<string, any>;

function textOf(parts: unknown): string {
  if (!Array.isArray(parts)) return "";
  return parts
    .filter((p: J) => p && p.type === "text" && typeof p.value === "string")
    .map((p: J) => p.value)
    .join("\n")
    .trim();
}

export function parseEvent(body: J, headerId: string | null): InboundEvent {
  const type: string = body.event_type ?? body.type ?? "";
  const eventId: string = body.event_id ?? body.id ?? headerId ?? crypto.randomUUID();
  const d: J = body.data ?? {};

  if (type === "message.received") {
    if (d.message) {
      // 2025-01-01 shape
      return {
        kind: "message",
        eventId,
        chatId: d.chat_id,
        messageId: d.message.id,
        sender: d.from ?? "",
        text: textOf(d.message.parts),
        fromMe: !!d.is_from_me,
        isGroup: !!d.is_group,
        repliedToId: d.message.reply_to?.message_id ?? d.message.replied_to_chat_message_id,
      };
    }
    // 2026-02-03 shape
    return {
      kind: "message",
      eventId,
      chatId: d.chat?.id ?? d.chat_id,
      messageId: d.id,
      sender: d.sender_handle?.handle ?? d.from ?? "",
      text: textOf(d.parts),
      fromMe: !!(d.sender_handle?.is_me || d.direction === "outbound" || d.is_from_me),
      isGroup: !!d.chat?.is_group,
      repliedToId: d.reply_to?.message_id ?? d.replied_to_message_id,
    };
  }

  if (type === "reaction.added") {
    return {
      kind: "reaction",
      eventId,
      chatId: d.chat_id ?? d.chat?.id,
      messageId: d.message_id ?? d.message?.id,
      reaction: String(d.reaction_type ?? d.reaction ?? d.type ?? d.operation_type ?? "").toLowerCase(),
      fromMe: !!(d.is_from_me || d.from_handle?.is_me || d.sender_handle?.is_me),
      sender: d.from ?? d.from_handle?.handle ?? d.sender_handle?.handle ?? "",
    };
  }

  return { kind: "other", eventId, type };
}

// ---------------------------------------------------------------------------
// API client. Without LINQ_API_KEY every call is a dry run: logged and, in
// DEV_MODE, recorded to KV so the local test script can inspect the "outbox".
// ---------------------------------------------------------------------------

export interface SendOptions {
  replyTo?: string;
  idempotencyKey?: string;
  bold?: [number, number][];
}

export class Linq {
  constructor(private env: Env) {}

  get dryRun(): boolean {
    return !this.env.LINQ_API_KEY;
  }

  private async call(method: string, path: string, body?: unknown): Promise<J | null> {
    if (this.dryRun) {
      console.log(`[linq dry-run] ${method} ${path}`, body ? JSON.stringify(body) : "");
      if (this.env.DEV_MODE === "1") {
        const box = ((await this.env.STATE.get("debug:outbox", "json")) as J[] | null) ?? [];
        box.push({ at: new Date().toISOString(), method, path, body });
        await this.env.STATE.put("debug:outbox", JSON.stringify(box.slice(-50)));
      }
      return { id: `dry-${crypto.randomUUID()}` };
    }
    const res = await fetch(`${this.env.LINQ_API_BASE}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.env.LINQ_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      console.warn(`[linq] ${method} ${path} -> ${res.status} ${await res.text().catch(() => "")}`);
      return null;
    }
    return res.status === 204 ? {} : ((await res.json().catch(() => ({}))) as J);
  }

  markRead(chatId: string) {
    return this.call("POST", `/chats/${chatId}/read`);
  }
  startTyping(chatId: string) {
    return this.call("POST", `/chats/${chatId}/typing`);
  }
  stopTyping(chatId: string) {
    return this.call("DELETE", `/chats/${chatId}/typing`);
  }
  react(messageId: string, emoji: string) {
    const standard = ["love", "like", "dislike", "laugh", "emphasize", "question"];
    const body = standard.includes(emoji)
      ? { operation: "add", type: emoji }
      : { operation: "add", type: "custom", custom_emoji: emoji };
    return this.call("POST", `/messages/${messageId}/reactions`, body);
  }

  /** Send one text message into an existing chat. Returns the new message id if known. */
  async send(chatId: string, text: string, opts: SendOptions = {}): Promise<string | undefined> {
    const part: J = { type: "text", value: text };
    if (opts.bold?.length) part.text_decorations = opts.bold.map((range) => ({ range, style: "bold" }));
    const message: J = { parts: [part] };
    if (opts.replyTo) message.reply_to = { message_id: opts.replyTo };
    if (opts.idempotencyKey) message.idempotency_key = opts.idempotencyKey;
    const res = await this.call("POST", `/chats/${chatId}/messages`, { message });
    return res?.id ?? res?.message?.id ?? res?.data?.id;
  }
}
