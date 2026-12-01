import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const botToken = Deno.env.get("SHOP_BOT_TOKEN") ?? "";
const ownerId = Deno.env.get("SHOP_OWNER_ID") ?? "";
const adminJwtSecret = Deno.env.get("ADMIN_JWT_SECRET") ?? "";
const webhookSecret = Deno.env.get("SHOP_WEBHOOK_SECRET") ?? "";
const TOKEN_TTL_SECONDS = 12 * 60 * 60; // 12 hours
const LEGACY_SALT = "astro-world-salt-2026";
const PBKDF2_ITERATIONS = 600_000;
const MIN_PASSWORD_LEN = 12;
const LEAKED_SEED_HASH = "db812db08007152375fbf084d0664856b2633f7d0594fa2599a31edae8dbf393";

const FORBIDDEN_SUBTITLE_RE = /\b(cam|hdcam|camrip|ts|hdts|telesync|tc|telecine|hdrip|webrip|web-dl|webdl|bluray|blu-ray|brrip|bdrip|dvdrip|dvdscr|screener|xvid|x264|x265|hevc|1080p|720p|2160p|480p|hd)\b/i;

function validateSubtitle(raw: unknown): { ok: boolean; value: string | null; error?: string } {
  const clean = String(raw || "").replace(/[\x00-\x1F\x7F]/g, "").trim().slice(0, 150);
  if (!clean) return { ok: true, value: null };
  if (FORBIDDEN_SUBTITLE_RE.test(clean)) {
    return {
      ok: false,
      value: null,
      error: "Subtitle cannot include quality or source labels (such as CAM, HDCAM, TS, HDRip, WEBRip, or HD). Use year, runtime, or Season/Episode instead.",
    };
  }
  return { ok: true, value: clean };
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.length % 2 === 0 ? hex : "0" + hex;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0;
  }
  return out;
}

// Constant-time string comparison (never short-circuits on content)
function constantTimeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ba = enc.encode(a);
  const bb = enc.encode(b);
  const len = Math.max(ba.length, bb.length);
  let diff = ba.length ^ bb.length;
  for (let i = 0; i < len; i++) {
    diff |= (ba[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

async function hashIp(ip: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip));
  return bytesToHex(new Uint8Array(buf));
}

// Prefer non-spoofable Cloudflare header; fall back to rightmost X-Forwarded-For hop
function getClientIp(req: Request): string {
  const cfIp = req.headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return cfIp;
  const xff = (req.headers.get("x-forwarded-for") || "").split(",").map(s => s.trim()).filter(Boolean);
  return xff.length ? xff[xff.length - 1] : "127.0.0.1";
}

async function isRateLimited(db: any, ipHash: string, maxAttempts: number, windowMinutes = 10): Promise<boolean> {
  const since = new Date(Date.now() - windowMinutes * 60 * 1000).toISOString();
  const { count } = await db.from("rate_limits")
    .select("id", { count: "exact", head: true })
    .eq("ip_hash", ipHash)
    .gte("created_at", since);
  return count !== null && count >= maxAttempts;
}

const ALLOWED_ORIGIN = "https://cactusjackastrowrld.github.io";

function isAllowedOrigin(o: string | null) {
  if (!o) return true;
  return o === ALLOWED_ORIGIN;
}

function getCorsHeaders(_origin: string | null) {
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-admin-token, x-session-id",
    "Vary": "Origin",
  };
}

function isDisallowedHost(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !host ||
    host === "localhost" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host === "::" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.startsWith("127.") ||
    host.startsWith("10.") ||
    host.startsWith("192.168.") ||
    host.startsWith("169.254.") ||
    host.startsWith("fe80:") ||
    host.startsWith("fc") ||
    host.startsWith("fd")
  ) {
    return true;
  }
  const m172 = host.match(/^172\.(\d{1,3})\./);
  if (m172) {
    const second = parseInt(m172[1], 10);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

function validatePublicHttpsUrl(rawUrl: unknown, maxLen = 500): { ok: boolean; url?: string; error?: string } {
  const str = String(rawUrl || "").trim();
  if (!str) return { ok: false, error: "URL is required" };
  if (str.length > maxLen) return { ok: false, error: `URL too long (max ${maxLen} characters)` };
  let parsed: URL;
  try {
    parsed = new URL(str);
  } catch {
    return { ok: false, error: "Invalid URL format" };
  }
  if (parsed.protocol !== "https:" || isDisallowedHost(parsed.hostname)) {
    return { ok: false, error: "URL must be a valid public https:// address" };
  }
  return { ok: true, url: parsed.toString() };
}

function detectImageMimeFromBytes(bytes: Uint8Array): { mime: string; ext: string } | null {
  if (bytes.length >= 3 && bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) {
    return { mime: "image/jpeg", ext: "jpg" };
  }
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) {
    return { mime: "image/png", ext: "png" };
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return { mime: "image/webp", ext: "webp" };
  }
  return null;
}

async function uploadBase64Poster(db: any, imageBase64: string, slugSource: string): Promise<{ ok: boolean; path?: string; error?: string }> {
  const match = imageBase64.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=]+)$/i);
  if (!match) {
    return { ok: false, error: "Only JPG, PNG, or WebP poster images are allowed" };
  }
  let binStr: string;
  try {
    binStr = atob(match[2]);
  } catch {
    return { ok: false, error: "Invalid base64 image data" };
  }
  if (binStr.length > 5 * 1024 * 1024) {
    return { ok: false, error: "Poster image exceeds 5 MB limit" };
  }
  const bytes = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
  const detected = detectImageMimeFromBytes(bytes);
  if (!detected) {
    return { ok: false, error: "File content is not a valid JPG, PNG, or WebP image" };
  }
  const safeSlug = String(slugSource || "poster").toLowerCase().replace(/[^a-z0-9]/g, "-").replace(/-+/g, "-").slice(0, 40) || "poster";
  const fileName = `${Date.now()}-${safeSlug}.${detected.ext}`;
  const { error: upErr } = await db.storage.from("posters").upload(fileName, bytes, {
    contentType: detected.mime,
    upsert: true,
  });
  if (upErr) return { ok: false, error: "Failed to upload poster image" };
  return { ok: true, path: fileName };
}

async function pbkdf2Hex(password: string, saltBytes: Uint8Array, iterations = PBKDF2_ITERATIONS): Promise<string> {
  const baseKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: saltBytes, iterations },
    baseKey,
    256
  );
  return bytesToHex(new Uint8Array(bits));
}

async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const derived = await pbkdf2Hex(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${bytesToHex(salt)}$${derived}`;
}

async function isSeedPasswordString(password: string): Promise<boolean> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(LEGACY_SALT + password));
  return constantTimeEqual(bytesToHex(new Uint8Array(buf)), LEAKED_SEED_HASH);
}

// Strict PBKDF2-only verification (legacy SHA-256 fallback removed; all accounts are PBKDF2)
async function verifyPassword(
  password: string,
  storedHash: string | null | undefined
): Promise<{ valid: boolean; needsRehash: boolean }> {
  const dummySalt = new Uint8Array(16);
  const submittedSeed = await isSeedPasswordString(password);

  if (!storedHash || !storedHash.startsWith("pbkdf2$") || constantTimeEqual(storedHash, LEAKED_SEED_HASH)) {
    await pbkdf2Hex(password, dummySalt, PBKDF2_ITERATIONS);
    return { valid: false, needsRehash: false };
  }

  const parts = storedHash.split("$");
  const iter = parseInt(parts[1] || "", 10) || PBKDF2_ITERATIONS;
  const saltHex = parts[2] || "";
  const expectedHex = parts[3] || "";
  const derivedHex = await pbkdf2Hex(password, hexToBytes(saltHex), iter);
  const match = constantTimeEqual(derivedHex, expectedHex) && !submittedSeed;
  return { valid: match, needsRehash: match && iter < PBKDF2_ITERATIONS };
}

async function createToken(payload: { id: string; username: string; role: string; iat: number }) {
  if (!adminJwtSecret || adminJwtSecret.length < 64) {
    throw new Error("Server misconfigured: missing or short ADMIN_JWT_SECRET");
  }
  const header = btoa(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const exp = Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS;
  const body = btoa(JSON.stringify({ ...payload, exp }));
  const unsigned = `${header}.${body}`;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(adminJwtSecret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(unsigned));
  const sigB64 = btoa(String.fromCharCode(...new Uint8Array(sig)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${unsigned}.${sigB64}`;
}

async function verifyToken(token: string): Promise<any | null> {
  try {
    if (!adminJwtSecret || adminJwtSecret.length < 64) return null;
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const unsigned = `${parts[0]}.${parts[1]}`;
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(adminJwtSecret),
      { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    const sigStr = atob(parts[2].replace(/-/g, "+").replace(/_/g, "/"));
    const sigBytes = new Uint8Array(sigStr.split("").map(c => c.charCodeAt(0)));
    const valid = await crypto.subtle.verify("HMAC", key, sigBytes, new TextEncoder().encode(unsigned));
    if (!valid) return null;
    const payload = JSON.parse(atob(parts[1]));
    if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch { return null; }
}

async function tgMessage(text: string) {
  if (!botToken || !ownerId) return;
  await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: ownerId, text, parse_mode: "HTML" }),
  });
}
async function tgPhoto(photo: string, caption: string) {
  if (!botToken || !ownerId) return;
  await fetch(`https://api.telegram.org/bot${botToken}/sendPhoto`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: ownerId, photo, caption, parse_mode: "HTML" }),
  });
}

function background(p: Promise<unknown>) {
  const safe = p.catch(() => {});
  // deno-lint-ignore no-explicit-any
  const rt = (globalThis as any).EdgeRuntime;
  if (rt?.waitUntil) rt.waitUntil(safe);
}

function escTg(s: string) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const CANONICAL_GENRES = [
  "Action", "Action & Adventure", "Adventure", "Animation", "Comedy", "Crime",
  "Documentary", "Drama", "Family", "Fantasy", "History", "Horror", "Kids",
  "Music", "Mystery", "News", "Reality", "Romance", "Sci-Fi & Fantasy",
  "Science Fiction", "Soap", "Talk", "Thriller", "TV Movie", "War",
  "War & Politics", "Western", "Spy"
];

const GENRE_TOKEN_REGEX = /\b(science\s+fiction\s*(?:&|and)\s*fantasy|sci(?:-|\s)?fi\s*(?:&|and)\s*fantasy|action\s*(?:&|and)\s*adventure|war\s*(?:&|and)\s*politics|science\s+fiction|sci(?:-|\s)?fi|scifi|tv(?:-|\s)+movie|documentary|animation|adventure|thriller|animated|children|cartoons|cartoon|western|romance|mystery|history|reality|fantasy|comedy|horror|family|action|crime|drama|music|kids|news|soap|talk|war|spy|docu|doc)\b/gi;

function normalizeGenres(input: unknown): string[] {
  const raw = Array.isArray(input) ? input.join(", ") : String(input || "");
  const cleaned = raw.replace(/[,/|]+/g, " , ");
  const result = new Set<string>();
  for (const match of cleaned.matchAll(GENRE_TOKEN_REGEX)) {
    const tok = match[1].toLowerCase().replace(/\s+/g, " ").trim();
    if (tok.includes("fantasy") && (tok.includes("sci") || tok.includes("science"))) result.add("Sci-Fi & Fantasy");
    else if (tok.startsWith("action") && tok.includes("adventure")) result.add("Action & Adventure");
    else if (tok.startsWith("war") && tok.includes("politics")) result.add("War & Politics");
    else if (tok === "science fiction" || tok === "sci-fi" || tok === "sci fi" || tok === "scifi") result.add("Science Fiction");
    else if (tok.startsWith("tv") && tok.endsWith("movie")) result.add("TV Movie");
    else if (tok === "animated" || tok === "cartoon" || tok === "cartoons") result.add("Animation");
    else if (tok === "children") result.add("Kids");
    else if (tok === "doc" || tok === "docu") result.add("Documentary");
    else {
      const canonical = CANONICAL_GENRES.find(g => g.toLowerCase() === tok);
      if (canonical) result.add(canonical);
    }
  }
  return Array.from(result);
}

function normalizeCategoryAndSub(rawCat: unknown, rawSub: unknown): { category: string | null; sub: string | null } {
  const c = String(rawCat || "").trim().toLowerCase();
  let category: string | null = null;
  if (["series", "tv", "show", "shows", "tv series", "tv-series"].includes(c)) category = "series";
  else if (["movies", "movie", "film", "films"].includes(c)) category = "movies";
  else if (["animation", "animations", "animated", "cartoon", "cartoons"].includes(c)) category = "animation";
  else if (["anime", "animes"].includes(c)) category = "anime";

  let sub: string | null = null;
  if (category === "animation") {
    const s = String(rawSub || "").trim().toLowerCase();
    if (["kids", "kid", "children", "child", "kids animation"].includes(s)) sub = "kids";
    else if (["adult", "adults", "mature", "adult animation"].includes(s)) sub = "adult";
    else if (["series", "tv", "show", "animated series"].includes(s)) sub = "series";
  }
  return { category, sub };
}

function safeIso(v: string | null) {
  if (!v) return new Date(0).toISOString();
  const d = new Date(v);
  return isNaN(d.getTime()) ? new Date(0).toISOString() : v.trim();
}

const VALID_BOOKING_STATUSES = ["new", "confirmed", "completed", "done", "cancelled"];
const VALID_REQUEST_STATUSES = ["new", "ready", "completed", "done"];
const VALID_REVIEW_STATUSES = ["pending", "approved", "rejected"];
const VALID_ADMIN_ROLES = ["Staff", "Operator", "Manager", "Owner"];
const USERNAME_RE = /^[a-z0-9._-]{3,40}$/;

serve(async (req) => {
  const origin = req.headers.get("origin");
  if (req.method === "OPTIONS") return new Response("ok", { headers: getCorsHeaders(origin) });

  const cors = getCorsHeaders(origin);
  const json = (data: any, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { ...cors, "Content-Type": "application/json" } });

  if (origin && !isAllowedOrigin(origin)) {
    return json({ ok: false, error: "Forbidden: invalid origin" }, 403);
  }

  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/shop-admin/, "").replace(/\/$/, "");

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const db = createClient(supabaseUrl, supabaseKey);

  // Auto-delete chat history >90 days and stale rate_limits >24h
  const purgeOldData = async () => {
    const chatCutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
    const rateCutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    await Promise.all([
      db.from("messages").delete().lt("created_at", chatCutoff),
      db.from("conversations").delete().lt("updated_at", chatCutoff),
      db.from("rate_limits").delete().lt("created_at", rateCutoff),
    ]);
  };

  // ─── PUBLIC: Chat widget endpoints (no auth) ───────────────────────────────

  if (path === "/chat/open" && req.method === "POST") {
    background(purgeOldData());
    const clientIp = getClientIp(req);
    const openRateKey = await hashIp("chat:open:" + clientIp);
    const ipHash = await hashIp("chat:ip:" + clientIp);

    const [rateLimited, { count: openSessions }] = await Promise.all([
      isRateLimited(db, openRateKey, 5, 10),
      db.from("conversations")
        .select("id", { count: "exact", head: true })
        .eq("ip_hash", ipHash)
        .eq("status", "open"),
    ]);

    if (rateLimited) {
      return json({ ok: false, error: "Too many chat sessions opened. Please wait a few minutes." }, 429);
    }
    if ((openSessions ?? 0) >= 3) {
      return json({ ok: false, error: "Maximum number of open chat sessions (3) reached for your connection." }, 429);
    }

    background(Promise.resolve(db.from("rate_limits").insert({ ip_hash: openRateKey })));
    const body = await req.json().catch(() => ({}));
    const name = String(body.name || "Customer").replace(/[\x00-\x1F\x7F]/g, "").trim().slice(0, 40) || "Customer";
    const sessionId = crypto.randomUUID();
    const { data: conv, error } = await db.from("conversations")
      .insert({ session_id: sessionId, customer_name: name, status: "open", ip_hash: ipHash })
      .select("id").single();
    if (error || !conv) return json({ ok: false, error: "Could not start chat" }, 500);
    return json({ ok: true, session_id: sessionId });
  }

  if (path === "/chat/message" && req.method === "POST") {
    const body = await req.json().catch(() => ({}));
    const sessionId = String(body.session_id || "").trim();
    const rawText = String(body.text || "").replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "").trim();
    if (!sessionId || !rawText) return json({ ok: false, error: "Missing session_id or text" }, 400);
    if (rawText.length > 500) {
      return json({ ok: false, error: "Message too long (maximum 500 characters)" }, 400);
    }

    const msgRateKey = await hashIp("chat:msg:" + getClientIp(req));
    if (await isRateLimited(db, msgRateKey, 15, 1)) {
      return json({ ok: false, error: "Sending messages too fast. Please wait a moment." }, 429);
    }

    const { data: conv } = await db.from("conversations").select("id, customer_name, status").eq("session_id", sessionId).maybeSingle();
    if (!conv) return json({ ok: false, error: "Session not found" }, 404);
    if (conv.status === "closed") return json({ ok: false, closed: true, error: "This chat was closed" }, 409);

    const { count: sessMsgCount } = await db.from("messages")
      .select("id", { count: "exact", head: true })
      .eq("conversation_id", conv.id)
      .eq("sender", "customer");
    if ((sessMsgCount ?? 0) >= 50) {
      return json({ ok: false, error: "Maximum messages per chat session (50) reached." }, 429);
    }

    const now = new Date().toISOString();
    const [{ data: msg }] = await Promise.all([
      db.from("messages").insert({ conversation_id: conv.id, sender: "customer", sender_name: conv.customer_name, text: rawText })
        .select("id, sender, sender_name, text, created_at").single(),
      db.from("conversations").update({ updated_at: now }).eq("id", conv.id),
      db.from("rate_limits").insert({ ip_hash: msgRateKey }),
    ]);

    const tgConvKey = await hashIp("chat:tg:conv:" + conv.id);
    const tgGlobalKey = await hashIp("chat:tg:global");
    const [convAlerted, globalAlerted] = await Promise.all([
      isRateLimited(db, tgConvKey, 1, 2),
      isRateLimited(db, tgGlobalKey, 5, 5),
    ]);
    if (!convAlerted && !globalAlerted) {
      background(
        Promise.all([
          db.from("rate_limits").insert([{ ip_hash: tgConvKey }, { ip_hash: tgGlobalKey }]),
          tgMessage(`💬 <b>New Chat Message</b>\n<b>${escTg(conv.customer_name)}:</b> ${escTg(rawText)}\n\n<i>Reply in Admin Dashboard → Live Chat</i>`),
        ])
      );
    }
    return json({ ok: true, message: msg });
  }

  if (path === "/chat/poll" && req.method === "GET") {
    const sessionId = url.searchParams.get("session_id");
    if (!sessionId) return json({ ok: false, error: "Missing session_id" }, 400);
    const since = safeIso(url.searchParams.get("since"));

    const { data: conv } = await db.from("conversations").select("id, status").eq("session_id", sessionId).maybeSingle();
    if (!conv) return json({ ok: true, messages: [], status: "gone" });

    const { data: msgs } = await db.from("messages")
      .select("id, sender, sender_name, text, created_at")
      .eq("conversation_id", conv.id)
      .gt("created_at", since)
      .order("created_at", { ascending: true });

    return json({ ok: true, messages: msgs || [], status: conv.status });
  }

  if (path === "/chat/end" && req.method === "POST") {
    let sessionId = "";
    try { sessionId = JSON.parse(await req.text()).session_id || ""; } catch { /* ignore */ }
    if (sessionId) {
      await db.from("conversations").update({ status: "closed" }).eq("session_id", sessionId).eq("status", "open");
    }
    return json({ ok: true });
  }

  // ─── PUBLIC LOGIN ──────────────────────────────────────────────────────────

  if (path === "/login" && req.method === "POST") {
    background(purgeOldData());
    const body = await req.json().catch(() => ({}));
    const username = String(body.username || "").trim().toLowerCase().slice(0, 60);
    const password = String(body.password || "");
    if (!username || !password) return json({ ok: false, error: "Username and password required" }, 400);

    const ipHash = await hashIp("login:ip:" + getClientIp(req));
    const userHash = await hashIp("login:user:" + username);
    const [ipLimited, userLimited] = await Promise.all([
      isRateLimited(db, ipHash, 10, 15),
      isRateLimited(db, userHash, 5, 15),
    ]);
    if (ipLimited || userLimited) {
      return json({ ok: false, error: "Too many failed login attempts. Try again in 15 minutes." }, 429);
    }

    const { data: admin } = await db.from("admins")
      .select("id, username, password_hash, display_name, role, delegated_owner, blocked, must_change_password")
      .eq("username", username).maybeSingle();

    const { valid, needsRehash } = await verifyPassword(password, admin?.password_hash);

    if (!admin || !valid) {
      await db.from("rate_limits").insert([{ ip_hash: ipHash }, { ip_hash: userHash }]);
      return json({ ok: false, error: "Invalid username or password" }, 401);
    }
    if (admin.blocked) {
      await db.from("rate_limits").insert([{ ip_hash: ipHash }, { ip_hash: userHash }]);
      return json({ ok: false, error: "This account has been suspended. Contact the shop owner." }, 403);
    }

    const updates: Record<string, unknown> = { last_seen: new Date().toISOString() };
    if (needsRehash) {
      updates.password_hash = await hashPassword(password);
    }
    await db.from("admins").update(updates).eq("id", admin.id);

    const iat = Math.floor(Date.now() / 1000);
    const token = await createToken({ id: admin.id, username: admin.username, role: admin.role, iat });

    return json({
      ok: true,
      token,
      admin: {
        id: admin.id,
        username: admin.username,
        display_name: admin.display_name,
        role: admin.role,
        delegated_owner: Boolean(admin.delegated_owner),
        must_change_password: Boolean(admin.must_change_password),
      },
    });
  }

  // ─── AUTHENTICATED ADMIN ROUTES ────────────────────────────────────────────

  const authHeader = req.headers.get("authorization") || req.headers.get("x-admin-token") || "";
  const rawToken = authHeader.replace(/^Bearer\s+/i, "").trim();

  if (path === "/bot/sync-webhook" && req.method === "POST") {
    const isAdminSecret = Boolean(adminJwtSecret && rawToken && constantTimeEqual(rawToken, adminJwtSecret));
    const ownerSession = !isAdminSecret ? await verifyToken(rawToken) : null;
    if (!isAdminSecret && ownerSession?.role !== "Owner") {
      return json({ ok: false, error: "Forbidden" }, 403);
    }
    if (!botToken || !webhookSecret) {
      return json({ ok: false, error: "Missing SHOP_BOT_TOKEN or SHOP_WEBHOOK_SECRET" }, 500);
    }
    const targetUrl = `${supabaseUrl}/functions/v1/shop-bot`;
    const setRes = await fetch(`https://api.telegram.org/bot${botToken}/setWebhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: targetUrl, secret_token: webhookSecret }),
    }).then(r => r.json());
    const infoRes = await fetch(`https://api.telegram.org/bot${botToken}/getWebhookInfo`).then(r => r.json());
    return json({
      ok: Boolean(setRes?.ok),
      description: setRes?.description || "",
      webhook_url: infoRes?.result?.url || "",
      pending_update_count: infoRes?.result?.pending_update_count ?? 0,
    });
  }

  const session = await verifyToken(rawToken);
  if (!session) return json({ ok: false, error: "Unauthorized" }, 401);

  const { data: selfAdmin } = await db.from("admins")
    .select("id, username, display_name, role, delegated_owner, blocked, session_invalidated_at, last_seen, must_change_password")
    .eq("id", session.id).maybeSingle();

  if (!selfAdmin || selfAdmin.blocked) return json({ ok: false, error: "Account suspended" }, 403);
  const isPrimaryOwner = selfAdmin.role === "Owner";
  const hasFullAccess = isPrimaryOwner || Boolean(selfAdmin.delegated_owner);

  if (selfAdmin.session_invalidated_at) {
    const invalidatedAt = Math.floor(new Date(selfAdmin.session_invalidated_at).getTime() / 1000);
    if (session.iat && session.iat < invalidatedAt) {
      return json({ ok: false, error: "Session expired. Please log in again." }, 401);
    }
  }
  if (selfAdmin.must_change_password && path !== "/change-password") {
    return json({
      ok: false,
      must_change_password: true,
      error: `You must set a new password (at least ${MIN_PASSWORD_LEN} characters) before continuing.`,
    }, 403);
  }

  const lastSeenMs = selfAdmin.last_seen ? new Date(selfAdmin.last_seen).getTime() : 0;
  if (Date.now() - lastSeenMs > 60_000) {
    background(Promise.resolve(db.from("admins").update({ last_seen: new Date().toISOString() }).eq("id", session.id)));
  }

  try {

    // ── STATS (+ live self profile/privilege sync) ───────────────────────────
    if (path === "/stats" && req.method === "GET") {
      const [
        { count: catCount }, { count: bkTotal }, { count: bkPending },
        { count: reqTotal }, { count: reqNew }, { count: rvTotal }, { count: rvPending },
        { count: chatOpen },
      ] = await Promise.all([
        db.from("catalog").select("id", { count: "exact", head: true }).eq("active", true),
        db.from("bookings").select("id", { count: "exact", head: true }),
        db.from("bookings").select("id", { count: "exact", head: true }).eq("status", "new"),
        db.from("requests").select("id", { count: "exact", head: true }),
        db.from("requests").select("id", { count: "exact", head: true }).eq("status", "new"),
        db.from("reviews").select("id", { count: "exact", head: true }),
        db.from("reviews").select("id", { count: "exact", head: true }).eq("status", "pending"),
        db.from("conversations").select("id", { count: "exact", head: true }).eq("status", "open"),
      ]);
      return json({
        ok: true,
        me: {
          id: selfAdmin.id,
          username: selfAdmin.username,
          display_name: selfAdmin.display_name,
          role: selfAdmin.role,
          delegated_owner: Boolean(selfAdmin.delegated_owner),
          must_change_password: Boolean(selfAdmin.must_change_password),
        },
        stats: {
          catalog: catCount ?? 0, bookingsTotal: bkTotal ?? 0, bookingsPending: bkPending ?? 0,
          requestsTotal: reqTotal ?? 0, requestsNew: reqNew ?? 0,
          reviewsTotal: rvTotal ?? 0, reviewsPending: rvPending ?? 0, chatOpen: chatOpen ?? 0,
        },
      });
    }

    // ── BOOKINGS ─────────────────────────────────────────────────────────────
    if (path === "/bookings") {
      if (req.method === "GET") {
        const { data, error } = await db.from("bookings").select("*").order("created_at", { ascending: false }).limit(200);
        if (error) throw error;
        return json({ ok: true, data });
      }
      if (req.method === "PATCH") {
        const { id, status } = await req.json();
        const nextStatus = String(status || "").trim().toLowerCase();
        if (!id || !VALID_BOOKING_STATUSES.includes(nextStatus)) {
          return json({ ok: false, error: "Invalid booking id or status" }, 400);
        }
        const { error } = await db.from("bookings").update({ status: nextStatus }).eq("id", id);
        if (error) throw error;
        return json({ ok: true });
      }
      if (req.method === "DELETE") {
        if (!hasFullAccess) return json({ ok: false, error: "Only the shop Owner (or delegated admin) can delete records" }, 403);
        const { id } = await req.json();
        if (!id) return json({ ok: false, error: "Missing booking id" }, 400);
        const { error } = await db.from("bookings").delete().eq("id", id);
        if (error) throw error;
        return json({ ok: true });
      }
    }

    // ── REQUESTS ─────────────────────────────────────────────────────────────
    if (path === "/requests") {
      if (req.method === "GET") {
        const { data, error } = await db.from("requests").select("*").order("created_at", { ascending: false }).limit(200);
        if (error) throw error;
        return json({ ok: true, data });
      }
      if (req.method === "PATCH") {
        const { id, status } = await req.json();
        const nextStatus = String(status || "").trim().toLowerCase();
        if (!id || !VALID_REQUEST_STATUSES.includes(nextStatus)) {
          return json({ ok: false, error: "Invalid request id or status" }, 400);
        }
        const { error } = await db.from("requests").update({ status: nextStatus }).eq("id", id);
        if (error) throw error;
        return json({ ok: true });
      }
      if (req.method === "DELETE") {
        if (!hasFullAccess) return json({ ok: false, error: "Only the shop Owner (or delegated admin) can delete records" }, 403);
        const { id } = await req.json();
        if (!id) return json({ ok: false, error: "Missing request id" }, 400);
        const { error } = await db.from("requests").delete().eq("id", id);
        if (error) throw error;
        return json({ ok: true });
      }
    }

    // ── REVIEWS ──────────────────────────────────────────────────────────────
    if (path === "/reviews") {
      if (req.method === "GET") {
        const { data, error } = await db.from("reviews").select("*").order("created_at", { ascending: false }).limit(200);
        if (error) throw error;
        const rows = (data || []).map((r: any) => ({ ...r, approved: r.status === "approved" }));
        return json({ ok: true, data: rows });
      }
      if (req.method === "PATCH") {
        const body = await req.json();
        const { id, approved, status } = body;
        const nextStatus = String(status || (approved ? "approved" : "pending")).trim().toLowerCase();
        if (!id || !VALID_REVIEW_STATUSES.includes(nextStatus)) {
          return json({ ok: false, error: "Invalid review id or status" }, 400);
        }
        const { error } = await db.from("reviews").update({ status: nextStatus }).eq("id", id);
        if (error) throw error;
        return json({ ok: true });
      }
      if (req.method === "DELETE") {
        if (!hasFullAccess) return json({ ok: false, error: "Only the shop Owner (or delegated admin) can delete records" }, 403);
        const { id } = await req.json();
        if (!id) return json({ ok: false, error: "Missing review id" }, 400);
        const { error } = await db.from("reviews").delete().eq("id", id);
        if (error) throw error;
        return json({ ok: true });
      }
    }

    // ── CATALOG ──────────────────────────────────────────────────────────────
    if (path === "/catalog") {
      if (req.method === "GET") {
        const { data, error } = await db.from("catalog").select("*").order("created_at", { ascending: false });
        if (error) throw error;
        const items = (data || []).map((row: any) => ({
          ...row,
          img: row.image_path
            ? (row.image_path.startsWith("http") ? row.image_path : `${supabaseUrl}/storage/v1/object/public/posters/${row.image_path}`)
            : "",
        }));
        return json({ ok: true, data: items });
      }
      if (req.method === "POST") {
        const body = await req.json();
        const { title, subtitle, category: rawCat, sub: rawSub, genres, description, image_url, image_base64, trending, announce_telegram } = body;
        const cleanTitle = String(title || "").trim().slice(0, 200);
        const { category, sub } = normalizeCategoryAndSub(rawCat, rawSub);
        if (!cleanTitle || !category) {
          return json({ ok: false, error: "Title and valid Category (series, movies, animation, anime) required" }, 400);
        }
        if (category === "animation" && !sub) {
          return json({ ok: false, error: "Please select an Animation sub-category (kids, adult, or series)" }, 400);
        }
        const subCheck = validateSubtitle(subtitle);
        if (!subCheck.ok) return json({ ok: false, error: subCheck.error }, 400);

        const genresList = normalizeGenres(genres);
        if (!genresList.length) {
          return json({ ok: false, error: "Please select at least one valid genre" }, 400);
        }

        let finalImagePath: string | null = null;
        if (image_base64 && typeof image_base64 === "string" && image_base64.startsWith("data:image/")) {
          const up = await uploadBase64Poster(db, image_base64, cleanTitle);
          if (!up.ok) return json({ ok: false, error: up.error }, 400);
          finalImagePath = up.path ?? null;
        } else if (image_url && String(image_url).trim() !== "") {
          const urlCheck = validatePublicHttpsUrl(image_url, 500);
          if (!urlCheck.ok) return json({ ok: false, error: `Poster ${urlCheck.error}` }, 400);
          finalImagePath = urlCheck.url ?? null;
        } else {
          return json({ ok: false, error: "Poster image URL or uploaded image file is required" }, 400);
        }

        const cleanDesc = String(description || "").trim().slice(0, 2000);
        const { data, error } = await db.from("catalog").insert({
          title: cleanTitle,
          subtitle: subCheck.value,
          category,
          sub,
          genres: genresList,
          description: cleanDesc,
          image_path: finalImagePath,
          trending: Boolean(trending),
          active: true,
        }).select().single();
        if (error) throw error;

        if (announce_telegram && hasFullAccess && botToken && ownerId) {
          const publicPoster = data.image_path
            ? (data.image_path.startsWith("https://") ? data.image_path : `${supabaseUrl}/storage/v1/object/public/posters/${data.image_path}`)
            : "";
          const cap = `🔥 <b>New Title Added!</b>\n🎬 <b>${escTg(data.title)}</b>\n` +
            (data.subtitle ? `📌 <i>${escTg(data.subtitle)}</i>\n` : "") +
            `📂 ${escTg(data.category.toUpperCase())}` + (data.sub ? ` (${escTg(data.sub)})` : "") + `\n` +
            `🏷️ ${escTg(data.genres.join(", "))}\n\n📝 ${escTg(data.description || "Available now at Astro World Cyber!")}`;
          if (publicPoster.startsWith("https://")) await tgPhoto(publicPoster, cap);
          else await tgMessage(cap);
        }
        return json({ ok: true, data });
      }
      if (req.method === "PATCH") {
        const body = await req.json();
        const { id, title, subtitle, category: rawCat, sub: rawSub, genres, description, image_url, image_base64, trending, active } = body;
        if (!id) return json({ ok: false, error: "Missing catalog item id" }, 400);
        const updates: Record<string, unknown> = {};

        if (title !== undefined) {
          const cleanTitle = String(title || "").trim().slice(0, 200);
          if (!cleanTitle) return json({ ok: false, error: "Title cannot be empty" }, 400);
          updates.title = cleanTitle;
        }
        if (subtitle !== undefined) {
          const subCheck = validateSubtitle(subtitle);
          if (!subCheck.ok) return json({ ok: false, error: subCheck.error }, 400);
          updates.subtitle = subCheck.value;
        }
        if (rawCat !== undefined) {
          const { category, sub } = normalizeCategoryAndSub(rawCat, rawSub);
          if (!category) {
            return json({ ok: false, error: "Invalid category (must be movies, series, animation, or anime)" }, 400);
          }
          if (category === "animation" && !sub) {
            return json({ ok: false, error: "Please select an Animation sub-category (kids, adult, or series)" }, 400);
          }
          updates.category = category;
          updates.sub = sub;
        }
        if (genres !== undefined) {
          const genresList = normalizeGenres(genres);
          if (!genresList.length) {
            return json({ ok: false, error: "Please select at least one valid genre" }, 400);
          }
          updates.genres = genresList;
        }
        if (description !== undefined) {
          updates.description = String(description || "").trim().slice(0, 2000);
        }
        if (image_base64 && typeof image_base64 === "string" && image_base64.startsWith("data:image/")) {
          const up = await uploadBase64Poster(db, image_base64, `edit-${String(updates.title || "poster")}`);
          if (!up.ok) return json({ ok: false, error: up.error }, 400);
          updates.image_path = up.path;
        } else if (image_url !== undefined && String(image_url || "").trim() !== "") {
          const urlCheck = validatePublicHttpsUrl(image_url, 500);
          if (!urlCheck.ok) return json({ ok: false, error: `Poster ${urlCheck.error}` }, 400);
          updates.image_path = urlCheck.url;
        }
        if (trending !== undefined) updates.trending = Boolean(trending);
        if (active !== undefined) updates.active = Boolean(active);

        const { data, error } = await db.from("catalog").update(updates).eq("id", id).select().single();
        if (error) throw error;
        return json({ ok: true, data });
      }
      if (req.method === "DELETE") {
        if (!hasFullAccess) return json({ ok: false, error: "Only the shop Owner (or delegated admin) can delete records" }, 403);
        const { id } = await req.json();
        if (!id) return json({ ok: false, error: "Missing catalog item id" }, 400);
        const { error } = await db.from("catalog").delete().eq("id", id);
        if (error) throw error;
        return json({ ok: true });
      }
    }

    // ── BOT SEND (OWNER OR DELEGATED ADMIN ONLY) ─────────────────────────────
    if (path === "/bot/send" && req.method === "POST") {
      if (!hasFullAccess) return json({ ok: false, error: "Only the shop Owner (or delegated admin) can send Telegram bot messages" }, 403);
      const body = await req.json().catch(() => ({}));
      if (body.chat_id !== undefined) {
        return json({ ok: false, error: "Custom chat_id is not allowed" }, 400);
      }
      const message = String(body.message || "").trim();
      const photoUrl = String(body.photo_url || "").trim();
      if (!message && !photoUrl) return json({ ok: false, error: "Message or photo URL required" }, 400);
      if (message.length > 1000) return json({ ok: false, error: "Message too long (max 1000 characters)" }, 400);

      if (photoUrl) {
        const urlCheck = validatePublicHttpsUrl(photoUrl, 500);
        if (!urlCheck.ok || !urlCheck.url) {
          return json({ ok: false, error: `Photo ${urlCheck.error || "URL invalid"}` }, 400);
        }
        try {
          const headRes = await fetch(urlCheck.url, { method: "HEAD" });
          if (!headRes.ok) return json({ ok: false, error: "Photo URL is not reachable" }, 400);
          const cType = (headRes.headers.get("content-type") || "").toLowerCase();
          const cLen = parseInt(headRes.headers.get("content-length") || "0", 10);
          if (cType && !cType.startsWith("image/")) {
            return json({ ok: false, error: "Photo URL must point to an image" }, 400);
          }
          if (cLen > 5 * 1024 * 1024) {
            return json({ ok: false, error: "Photo exceeds 5 MB size limit" }, 400);
          }
        } catch {
          return json({ ok: false, error: "Could not verify photo URL" }, 400);
        }
        await tgPhoto(urlCheck.url, escTg(message));
      } else {
        await tgMessage(escTg(message));
      }
      return json({ ok: true });
    }

    // ── LIVE CHAT (ADMIN SIDE) ────────────────────────────────────────────────
    if (path === "/chat/conversations" && req.method === "GET") {
      background(purgeOldData());
      const { data: convs } = await db.from("conversations")
        .select("id, customer_name, status, created_at, updated_at")
        .order("updated_at", { ascending: false }).limit(100);
      const list = convs || [];
      const last: Record<string, any> = {};
      const counts: Record<string, number> = {};
      if (list.length) {
        const { data: msgs } = await db.from("messages")
          .select("conversation_id, sender, text, created_at")
          .in("conversation_id", list.map(c => c.id))
          .order("created_at", { ascending: false }).limit(2000);
        for (const m of msgs || []) {
          counts[m.conversation_id] = (counts[m.conversation_id] || 0) + 1;
          if (!last[m.conversation_id]) last[m.conversation_id] = m;
        }
      }
      const data = list.map(c => ({
        ...c,
        last_text: last[c.id]?.text || "",
        last_sender: last[c.id]?.sender || "",
        needs_reply: c.status === "open" && last[c.id]?.sender === "customer",
        message_count: counts[c.id] || 0,
      }));
      return json({ ok: true, data });
    }

    if (path === "/chat/messages" && req.method === "GET") {
      const convId = url.searchParams.get("conversation_id");
      const since = safeIso(url.searchParams.get("since"));
      if (!convId) return json({ ok: false, error: "Missing conversation_id" }, 400);
      const [{ data }, { data: conv }] = await Promise.all([
        db.from("messages")
          .select("id, sender, sender_name, text, created_at")
          .eq("conversation_id", convId)
          .gt("created_at", since)
          .order("created_at", { ascending: true }),
        db.from("conversations").select("status").eq("id", convId).maybeSingle(),
      ]);
      return json({ ok: true, messages: data || [], status: conv?.status || "gone" });
    }

    if (path === "/chat/reply" && req.method === "POST") {
      const body = await req.json();
      const { conversation_id, text } = body;
      if (!conversation_id || !text?.trim()) return json({ ok: false, error: "Missing fields" }, 400);
      const [{ data: msg, error }] = await Promise.all([
        db.from("messages").insert({
          conversation_id,
          sender: "admin",
          sender_name: selfAdmin.display_name || session.username || "Astro World",
          text: String(text).trim().slice(0, 1000),
        }).select("id, sender, sender_name, text, created_at").single(),
        db.from("conversations").update({ updated_at: new Date().toISOString() }).eq("id", conversation_id),
      ]);
      if (error) return json({ ok: false, error: "Could not send" }, 500);
      return json({ ok: true, message: msg });
    }

    if (path === "/chat/close" && req.method === "POST") {
      const { conversation_id } = await req.json();
      if (!conversation_id) return json({ ok: false, error: "Missing conversation_id" }, 400);
      await db.from("conversations").update({ status: "closed" }).eq("id", conversation_id);
      return json({ ok: true });
    }

    if (path === "/chat/delete" && req.method === "POST") {
      if (!hasFullAccess) return json({ ok: false, error: "Only the shop Owner (or delegated admin) can delete chats" }, 403);
      const { conversation_id, all_closed } = await req.json();
      if (all_closed) {
        const { data } = await db.from("conversations").delete().eq("status", "closed").select("id");
        return json({ ok: true, deleted: data?.length || 0 });
      }
      if (!conversation_id) return json({ ok: false, error: "Missing conversation_id" }, 400);
      await db.from("conversations").delete().eq("id", conversation_id);
      return json({ ok: true, deleted: 1 });
    }

    // ── ADMINS (Owner or Delegated sees all; regular Staff sees own account) ─
    if (path === "/admins" && req.method === "GET") {
      let query = db.from("admins")
        .select("id, username, display_name, role, delegated_owner, blocked, must_change_password, last_seen, created_at")
        .order("created_at", { ascending: true });
      if (!hasFullAccess) {
        query = query.eq("id", session.id);
      }
      const { data } = await query;
      return json({ ok: true, data: data || [] });
    }

    if (path === "/change-password" && req.method === "POST") {
      const { current_password, new_password } = await req.json();
      const curPwd = String(current_password || "");
      const nextPwd = String(new_password || "");
      if (!curPwd || !nextPwd || nextPwd.length < MIN_PASSWORD_LEN || nextPwd.length > 200) {
        return json({ ok: false, error: `New password must be between ${MIN_PASSWORD_LEN} and 200 characters` }, 400);
      }
      if (await isSeedPasswordString(nextPwd)) {
        return json({ ok: false, error: "Cannot use the old default password. Choose a unique password." }, 400);
      }
      if (constantTimeEqual(curPwd, nextPwd)) {
        return json({ ok: false, error: "New password must be different from your current password." }, 400);
      }
      const { data: admin } = await db.from("admins").select("password_hash, username, display_name, role, delegated_owner").eq("id", session.id).single();
      const { valid } = await verifyPassword(curPwd, admin?.password_hash);
      if (!admin || !valid) return json({ ok: false, error: "Current password incorrect" }, 400);
      const nowIso = new Date().toISOString();
      const { error } = await db.from("admins").update({
        password_hash: await hashPassword(nextPwd),
        must_change_password: false,
        session_invalidated_at: nowIso,
      }).eq("id", session.id);
      if (error) throw error;
      const iat = Math.floor(new Date(nowIso).getTime() / 1000) + 1;
      const newToken = await createToken({ id: session.id, username: admin.username, role: admin.role, iat });
      return json({
        ok: true,
        token: newToken,
        admin: {
          id: session.id,
          username: admin.username,
          display_name: admin.display_name,
          role: admin.role,
          delegated_owner: Boolean(admin.delegated_owner),
          must_change_password: false,
        },
      });
    }

    if (path === "/update-profile" && req.method === "POST") {
      const { display_name, username } = await req.json();
      const newU = String(username || "").trim().toLowerCase();
      if (!USERNAME_RE.test(newU)) {
        return json({ ok: false, error: "Username must be 3–40 lowercase letters, numbers, dots, underscores, or hyphens" }, 400);
      }
      const { data: existing } = await db.from("admins").select("id").eq("username", newU).neq("id", session.id).maybeSingle();
      if (existing) return json({ ok: false, error: "Username already taken" }, 400);
      const updates: Record<string, unknown> = { username: newU };
      if (display_name) updates.display_name = String(display_name).trim().slice(0, 80);
      const { data: updated, error } = await db.from("admins").update(updates).eq("id", session.id)
        .select("id, username, display_name, role, delegated_owner, must_change_password").single();
      if (error) throw error;
      const newToken = await createToken({ id: updated.id, username: updated.username, role: updated.role, iat: Math.floor(Date.now() / 1000) });
      return json({ ok: true, admin: updated, token: newToken });
    }

    // ── PRIMARY-OWNER ONLY: GRANT / REVERT DELEGATED FULL PRIVILEGES ─────────
    if (path === "/admin/delegate" && req.method === "POST") {
      if (!isPrimaryOwner) {
        return json({ ok: false, error: "Only the primary shop Owner can grant or revert full privileges" }, 403);
      }
      const { id, delegated } = await req.json();
      if (!id || id === session.id) {
        return json({ ok: false, error: "Invalid target account" }, 400);
      }
      const { data: target } = await db.from("admins").select("id, role, display_name").eq("id", id).maybeSingle();
      if (!target) return json({ ok: false, error: "Admin account not found" }, 404);
      if (target.role === "Owner") {
        return json({ ok: false, error: "Primary Owner accounts already hold permanent full privileges" }, 400);
      }
      const nextDelegated = Boolean(delegated);
      const { error } = await db.from("admins").update({ delegated_owner: nextDelegated }).eq("id", id);
      if (error) throw error;
      return json({ ok: true, delegated_owner: nextDelegated });
    }

    // ── ADMIN MANAGEMENT (Primary Owner or Delegated; Primary Owners protected) ──
    if (!hasFullAccess) {
      if (["/admin/add", "/admin/delete", "/admin/block", "/admin/unblock", "/admin/force-logout", "/admin/reset-password"].includes(path)) {
        return json({ ok: false, error: "Only the shop Owner (or delegated admin) can manage admin accounts" }, 403);
      }
    }

    // Helper: Delegated admins can never modify a Primary Owner or another Delegated admin
    const ensureCanManageTarget = async (targetId: string): Promise<{ ok: boolean; error?: string }> => {
      if (!targetId) return { ok: false, error: "Missing target admin id" };
      const { data: target } = await db.from("admins").select("id, role, delegated_owner").eq("id", targetId).maybeSingle();
      if (!target) return { ok: false, error: "Admin account not found" };
      if (!isPrimaryOwner && (target.role === "Owner" || target.delegated_owner)) {
        return { ok: false, error: "Delegated admins cannot modify Owner or delegated accounts" };
      }
      return { ok: true };
    };

    if (path === "/admin/add" && req.method === "POST") {
      const { username, display_name, role, password } = await req.json();
      const u = String(username || "").trim().toLowerCase();
      const pwd = String(password || "");
      const cleanRole = VALID_ADMIN_ROLES.includes(role) ? role : "Staff";
      if (cleanRole === "Owner" && !isPrimaryOwner) {
        return json({ ok: false, error: "Only the primary shop Owner can create another Owner account" }, 403);
      }
      if (!USERNAME_RE.test(u) || !pwd || pwd.length < MIN_PASSWORD_LEN || pwd.length > 200) {
        return json({ ok: false, error: `Valid username (3–40 chars) and password (${MIN_PASSWORD_LEN}+ chars) required` }, 400);
      }
      if (await isSeedPasswordString(pwd)) {
        return json({ ok: false, error: "Cannot use the old default password." }, 400);
      }
      const hash = await hashPassword(pwd);
      const { data, error } = await db.from("admins").insert({
        username: u,
        display_name: String(display_name || u).trim().slice(0, 80),
        role: cleanRole,
        delegated_owner: false,
        password_hash: hash,
        must_change_password: true,
      }).select("id, username, display_name, role, delegated_owner, must_change_password").single();
      if (error) {
        const dup = String(error.message || "").toLowerCase().includes("unique");
        return json({ ok: false, error: dup ? "Username already exists" : "Could not create admin account" }, 400);
      }
      return json({ ok: true, data });
    }

    if (path === "/admin/reset-password" && req.method === "POST") {
      const { id, new_password } = await req.json();
      const nextPwd = String(new_password || "");
      if (!id || !nextPwd || nextPwd.length < MIN_PASSWORD_LEN || nextPwd.length > 200) {
        return json({ ok: false, error: `Password must be at least ${MIN_PASSWORD_LEN} characters` }, 400);
      }
      const check = await ensureCanManageTarget(id);
      if (!check.ok) return json({ ok: false, error: check.error }, 403);
      if (await isSeedPasswordString(nextPwd)) {
        return json({ ok: false, error: "Cannot use the old default password." }, 400);
      }
      const nowIso = new Date().toISOString();
      const { error } = await db.from("admins").update({
        password_hash: await hashPassword(nextPwd),
        must_change_password: id !== session.id,
        session_invalidated_at: nowIso,
      }).eq("id", id);
      if (error) throw error;
      return json({ ok: true });
    }

    if (path === "/admin/delete" && req.method === "POST") {
      const { id } = await req.json();
      if (id === session.id) return json({ ok: false, error: "You cannot delete your own account" }, 400);
      const check = await ensureCanManageTarget(id);
      if (!check.ok) return json({ ok: false, error: check.error }, 403);
      const { error } = await db.from("admins").delete().eq("id", id);
      if (error) throw error;
      return json({ ok: true });
    }

    if (path === "/admin/block" && req.method === "POST") {
      const { id } = await req.json();
      if (id === session.id) return json({ ok: false, error: "You cannot block yourself" }, 400);
      const check = await ensureCanManageTarget(id);
      if (!check.ok) return json({ ok: false, error: check.error }, 403);
      await db.from("admins").update({ blocked: true, session_invalidated_at: new Date().toISOString() }).eq("id", id);
      return json({ ok: true });
    }

    if (path === "/admin/unblock" && req.method === "POST") {
      const { id } = await req.json();
      const check = await ensureCanManageTarget(id);
      if (!check.ok) return json({ ok: false, error: check.error }, 403);
      await db.from("admins").update({ blocked: false }).eq("id", id);
      return json({ ok: true });
    }

    if (path === "/admin/force-logout" && req.method === "POST") {
      const { id, all } = await req.json();
      const nowIso = new Date().toISOString();
      if (all) {
        let q = db.from("admins").update({ session_invalidated_at: nowIso }).neq("id", session.id);
        if (!isPrimaryOwner) {
          q = q.neq("role", "Owner").eq("delegated_owner", false);
        }
        await q;
        return json({ ok: true });
      }
      if (id === session.id) return json({ ok: false, error: "Cannot force-logout yourself" }, 400);
      const check = await ensureCanManageTarget(id);
      if (!check.ok) return json({ ok: false, error: check.error }, 403);
      await db.from("admins").update({ session_invalidated_at: nowIso }).eq("id", id);
      return json({ ok: true });
    }

    return json({ ok: false, error: "Endpoint not found" }, 404);
  } catch (err: any) {
    console.error("shop-admin internal error:", err);
    return json({ ok: false, error: "Request could not be processed" }, 500);
  }
});
