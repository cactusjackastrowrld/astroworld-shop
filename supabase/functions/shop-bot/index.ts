import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

// Canonical 28-genre list shared across bot, admin, and customer site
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

function escapeHtml(str: string): string {
  if (!str) return "";
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const FORBIDDEN_SUBTITLE_RE = /\b(cam|hdcam|camrip|ts|hdts|telesync|tc|telecine|hdrip|webrip|web-dl|webdl|bluray|blu-ray|brrip|bdrip|dvdrip|dvdscr|screener|xvid|x264|x265|hevc|1080p|720p|2160p|480p|hd)\b/i;

function detectImageMime(bytes: Uint8Array): { mime: string; ext: string } | null {
  if (bytes.length >= 3 && bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) return { mime: "image/jpeg", ext: "jpg" };
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) return { mime: "image/png", ext: "png" };
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return { mime: "image/webp", ext: "webp" };
  return null;
}

async function sendCatalogPage(botToken: string, supabase: any, chatId: number, offset = 0, search = "") {
  const pageSize = 10;
  let q = supabase
    .from("catalog")
    .select("id, title, category, sub, trending, active, created_at", { count: "exact" })
    .eq("active", true)
    .order("created_at", { ascending: false });
  if (search) q = q.ilike("title", `%${search}%`);
  const { data: items, count } = await q.range(offset, offset + pageSize - 1);
  const total = count ?? 0;

  if (!items || items.length === 0) {
    await tgCall(botToken, "sendMessage", {
      chat_id: chatId,
      text: search
        ? `🎬 No active titles matching "${escapeHtml(search)}".`
        : "🎬 Catalog is empty. Send a photo with a caption to add your first title!",
      parse_mode: "HTML",
    });
    return;
  }

  for (const item of items) {
    const itemMsg = `🎬 <b>${escapeHtml(item.title)}</b>\n` +
      `Category: ${escapeHtml(item.category)}${item.sub ? " (" + escapeHtml(item.sub) + ")" : ""}\n` +
      `Trending: ${item.trending ? "Yes ⭐" : "No"}`;
    await tgCall(botToken, "sendMessage", {
      chat_id: chatId,
      text: itemMsg,
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [
            { text: "✏️ Edit", callback_data: `cat:edit:${item.id}` },
            { text: "⚡ Toggle Trending", callback_data: `cat:trend:${item.id}` },
            { text: "🗑 Remove", callback_data: `cat:rem:${item.id}` },
          ],
        ],
      },
    });
  }

  if (total > pageSize && !search) {
    const navRow: any[] = [];
    if (offset > 0) navRow.push({ text: "⬅ Prev 10", callback_data: `list_p:${Math.max(0, offset - pageSize)}` });
    if (offset + pageSize < total) navRow.push({ text: "Next 10 ➡", callback_data: `list_p:${offset + pageSize}` });
    await tgCall(botToken, "sendMessage", {
      chat_id: chatId,
      text: `📄 Showing <b>${offset + 1}–${Math.min(offset + items.length, total)}</b> of <b>${total}</b> active titles.`,
      parse_mode: "HTML",
      reply_markup: navRow.length ? { inline_keyboard: [navRow] } : undefined,
    });
  }
}

async function tgCall(botToken: string, method: string, payload: any) {
  const url = `https://api.telegram.org/bot${botToken}/${method}`;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    return await res.json();
  } catch (err) {
    console.error(`Telegram API error on ${method}:`, err);
    return null;
  }
}

serve(async (req) => {
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  // 1. Webhook Secret Token Verification
  const webhookSecret = Deno.env.get("SHOP_WEBHOOK_SECRET");
  const receivedToken = req.headers.get("x-telegram-bot-api-secret-token");

  if (!webhookSecret || receivedToken !== webhookSecret) {
    return new Response("Unauthorized", { status: 401 });
  }

  let update: any;
  try {
    update = await req.json();
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }

  const botToken = Deno.env.get("SHOP_BOT_TOKEN") ?? "";
  const ownerId = Deno.env.get("SHOP_OWNER_ID") ?? "";
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const supabaseServiceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const supabase = createClient(supabaseUrl, supabaseServiceRoleKey);

  // 2. Sender Verification: Answer ONLY the owner, silently ignore all others
  const senderId = (
    update.message?.from?.id ||
    update.callback_query?.from?.id
  )?.toString();

  if (!senderId || senderId !== ownerId.toString()) {
    // Silently ignore strangers
    return new Response("OK", { status: 200 });
  }

  // ==========================================
  // CALLBACK QUERIES (Inline button clicks)
  // ==========================================
  if (update.callback_query) {
    const cb = update.callback_query;
    const data = cb.data || "";
    const chatId = cb.message?.chat?.id;
    const messageId = cb.message?.message_id;

    // Answer callback query so button stops spinning
    await tgCall(botToken, "answerCallbackQuery", { callback_query_id: cb.id });
    const safeOrigText = escapeHtml(cb.message?.text || "");

    // Pagination for /list
    if (data.startsWith("list_p:")) {
      const nextOffset = Math.max(0, parseInt(data.replace("list_p:", ""), 10) || 0);
      await sendCatalogPage(botToken, supabase, chatId, nextOffset, "");
      return new Response("OK", { status: 200 });
    }

    // Review Moderation: Approve
    if (data.startsWith("rev:app:")) {
      const reviewId = data.replace("rev:app:", "");
      await supabase.from("reviews").update({ status: "approved" }).eq("id", reviewId);

      await tgCall(botToken, "editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text: `${safeOrigText}\n\n✅ <b>Approved & published to website!</b>`,
        parse_mode: "HTML",
      });
      return new Response("OK", { status: 200 });
    }

    // Review Moderation: Reject
    if (data.startsWith("rev:rej:")) {
      const reviewId = data.replace("rev:rej:", "");
      await supabase.from("reviews").update({ status: "rejected" }).eq("id", reviewId);

      await tgCall(botToken, "editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text: `${safeOrigText}\n\n❌ <b>Rejected</b>`,
        parse_mode: "HTML",
      });
      return new Response("OK", { status: 200 });
    }

    // Booking or Request: Mark Done
    if (data.startsWith("done:booking:")) {
      const bookingId = data.replace("done:booking:", "");
      await supabase.from("bookings").update({ status: "done" }).eq("id", bookingId);

      await tgCall(botToken, "editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text: `${safeOrigText}\n\n✅ <b>Marked as Done!</b>`,
        parse_mode: "HTML",
      });
      return new Response("OK", { status: 200 });
    }

    if (data.startsWith("done:request:")) {
      const reqId = data.replace("done:request:", "");
      await supabase.from("requests").update({ status: "done" }).eq("id", reqId);

      await tgCall(botToken, "editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text: `${safeOrigText}\n\n✅ <b>Marked as Done!</b>`,
        parse_mode: "HTML",
      });
      return new Response("OK", { status: 200 });
    }

    // Catalog Removal (/list)
    if (data.startsWith("cat:rem:")) {
      const catId = data.replace("cat:rem:", "");
      await supabase.from("catalog").update({ active: false }).eq("id", catId);

      await tgCall(botToken, "editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text: `🗑 <b>Removed from catalog.</b> (active = false)`,
        parse_mode: "HTML",
      });
      return new Response("OK", { status: 200 });
    }

    // Catalog Toggle Trending (/list)
    if (data.startsWith("cat:trend:")) {
      const catId = data.replace("cat:trend:", "");
      const { data: item } = await supabase.from("catalog").select("title, trending").eq("id", catId).single();
      if (item) {
        const nextTrend = !item.trending;
        await supabase.from("catalog").update({ trending: nextTrend }).eq("id", catId);

        await tgCall(botToken, "editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          text: `⚡ <b>${escapeHtml(item.title)}</b> trending status is now: <b>${nextTrend ? "YES ⭐" : "NO"}</b>`,
          parse_mode: "HTML",
        });
      }
      return new Response("OK", { status: 200 });
    }

    // Catalog Edit menu (/list -> Edit)
    if (data.startsWith("cat:edit:")) {
      const catId = data.replace("cat:edit:", "");
      const { data: item } = await supabase
        .from("catalog")
        .select("id, title, subtitle, category, sub, genres, description, trending, active")
        .eq("id", catId)
        .maybeSingle();
      if (!item) {
        await tgCall(botToken, "sendMessage", { chat_id: chatId, text: "⚠️ Title not found." });
        return new Response("OK", { status: 200 });
      }
      const msgText = `✏️ <b>Editing: ${escapeHtml(item.title)}</b>\n` +
        `• <b>Subtitle:</b> ${escapeHtml(item.subtitle || "None")}\n` +
        `• <b>Category:</b> ${escapeHtml(item.category)}${item.sub ? " (" + escapeHtml(item.sub) + ")" : ""}\n` +
        `• <b>Genres:</b> ${escapeHtml((item.genres || []).join(", "))}\n` +
        `• <b>Description:</b> ${escapeHtml((item.description || "").slice(0, 120))}\n\n` +
        `Choose a field to edit:`;
      await tgCall(botToken, "editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text: msgText,
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            [
              { text: "📝 Title", callback_data: `ce_f:title:${item.id}` },
              { text: "📌 Subtitle", callback_data: `ce_f:subtitle:${item.id}` },
            ],
            [
              { text: "📂 Category", callback_data: `ce_f:cat:${item.id}` },
              { text: "🏷 Genres", callback_data: `ce_f:genres:${item.id}` },
            ],
            [
              { text: "📖 Description", callback_data: `ce_f:desc:${item.id}` },
              { text: "🖼 Poster", callback_data: `ce_f:poster:${item.id}` },
            ],
          ],
        },
      });
      return new Response("OK", { status: 200 });
    }

    // Catalog Edit field picked
    if (data.startsWith("ce_f:")) {
      const [, field, catId] = data.split(":");
      if (field === "cat") {
        await tgCall(botToken, "editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          text: `📂 <b>Choose the new Category:</b>`,
          parse_mode: "HTML",
          reply_markup: {
            inline_keyboard: [
              [
                { text: "🎬 Movies", callback_data: `ce_c:movies:${catId}` },
                { text: "📺 Series", callback_data: `ce_c:series:${catId}` },
              ],
              [
                { text: "🧒 Kids Animation", callback_data: `ce_c:anim_kids:${catId}` },
                { text: "🔞 Adult Animation", callback_data: `ce_c:anim_adult:${catId}` },
              ],
              [
                { text: "🎞 Animated Series", callback_data: `ce_c:anim_series:${catId}` },
                { text: "⚡ Anime", callback_data: `ce_c:anime:${catId}` },
              ],
            ],
          },
        });
        return new Response("OK", { status: 200 });
      }

      await supabase.from("drafts").upsert(
        {
          chat_id: chatId,
          step: `edit:${field}:${catId}`,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "chat_id" }
      );

      const prompts: Record<string, string> = {
        title: "✏️ Send the new <b>Title</b> (or /cancel):",
        subtitle: "✏️ Send the new <b>Subtitle / Season</b> (send <code>none</code> to clear, or /cancel):",
        genres: "✏️ Send the new <b>Genres</b> (e.g. <code>Action, Science Fiction</code>, or /cancel):",
        desc: "✏️ Send the new <b>Description</b> (or /cancel):",
        poster: "🖼 Send the new <b>Poster Photo</b> now (or /cancel):",
      };
      await tgCall(botToken, "sendMessage", {
        chat_id: chatId,
        text: prompts[field] || "Send the new value (or /cancel):",
        parse_mode: "HTML",
      });
      return new Response("OK", { status: 200 });
    }

    // Catalog Edit Category chosen directly
    if (data.startsWith("ce_c:")) {
      const [, pick, catId] = data.split(":");
      let category = "movies";
      let sub: string | null = null;
      if (pick === "series") category = "series";
      else if (pick === "movies") category = "movies";
      else if (pick === "anim_kids") { category = "animation"; sub = "kids"; }
      else if (pick === "anim_adult") { category = "animation"; sub = "adult"; }
      else if (pick === "anim_series") { category = "animation"; sub = "series"; }
      else if (pick === "anime") category = "anime";

      const { data: updated, error } = await supabase
        .from("catalog")
        .update({ category, sub })
        .eq("id", catId)
        .select("title, category, sub")
        .maybeSingle();

      if (error || !updated) {
        await tgCall(botToken, "sendMessage", { chat_id: chatId, text: "❌ Failed to update category." });
        return new Response("OK", { status: 200 });
      }
      await tgCall(botToken, "editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text: `✅ <b>${escapeHtml(updated.title)}</b> category updated to <b>${escapeHtml(updated.category)}${updated.sub ? " (" + escapeHtml(updated.sub) + ")" : ""}</b>`,
        parse_mode: "HTML",
      });
      return new Response("OK", { status: 200 });
    }

    // Category Pick in Poster Draft
    if (data.startsWith("cat_pick:")) {
      const pick = data.replace("cat_pick:", "");
      let category = "movies";
      let sub: string | null = null;

      if (pick === "series") category = "series";
      else if (pick === "movies") category = "movies";
      else if (pick === "anim_kids") { category = "animation"; sub = "kids"; }
      else if (pick === "anim_adult") { category = "animation"; sub = "adult"; }
      else if (pick === "anim_series") { category = "animation"; sub = "series"; }
      else if (pick === "anime") category = "anime";

      // Update draft
      await supabase.from("drafts").update({ category, sub, step: "trending" }).eq("chat_id", chatId);

      await tgCall(botToken, "editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text: `Category selected: <b>${category}${sub ? " (" + sub + ")" : ""}</b>\n\nShow this in <b>Trending now</b> carousel?`,
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            [
              { text: "⭐ Yes, Trending", callback_data: "trend_pick:yes" },
              { text: "❌ No", callback_data: "trend_pick:no" },
            ],
          ],
        },
      });
      return new Response("OK", { status: 200 });
    }

    // Trending Pick in Poster Draft
    if (data.startsWith("trend_pick:")) {
      const trending = data === "trend_pick:yes";

      // Fetch draft
      const { data: draft } = await supabase.from("drafts").select("*").eq("chat_id", chatId).single();

      if (!draft) {
        await tgCall(botToken, "sendMessage", {
          chat_id: chatId,
          text: "⚠️ No draft found or upload timed out. Please send the poster again.",
        });
        return new Response("OK", { status: 200 });
      }

      // Insert into catalog
      const { error: insertErr } = await supabase.from("catalog").insert({
        title: draft.title,
        subtitle: draft.subtitle || null,
        category: draft.category,
        sub: draft.sub || null,
        genres: draft.genres,
        description: draft.description,
        image_path: draft.storage_path,
        trending,
        active: true,
      });

      if (insertErr) {
        console.error("Failed to insert catalog item:", insertErr);
        await tgCall(botToken, "sendMessage", {
          chat_id: chatId,
          text: "❌ Failed to save catalog title. Please try again.",
        });
        return new Response("OK", { status: 200 });
      }

      // Delete draft
      await supabase.from("drafts").delete().eq("chat_id", chatId);

      await tgCall(botToken, "editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text: `🎉 <b>${escapeHtml(draft.title)}</b> is now live on the website!\n\n` +
          `• <b>Category:</b> ${draft.category}${draft.sub ? " (" + draft.sub + ")" : ""}\n` +
          `• <b>Genres:</b> ${draft.genres.join(", ")}\n` +
          `• <b>Trending:</b> ${trending ? "Yes ⭐" : "No"}\n` +
          `• <b>Subtitle:</b> ${escapeHtml(draft.subtitle || "None")}`,
        parse_mode: "HTML",
      });
      return new Response("OK", { status: 200 });
    }

    return new Response("OK", { status: 200 });
  }

  // ==========================================
  // TEXT MESSAGES & PHOTO UPLOADS
  // ==========================================
  const msg = update.message;
  if (!msg) return new Response("OK", { status: 200 });

  const chatId = msg.chat.id;
  const text = (msg.text || "").trim();

  // Command: /start or /help
  if (text === "/start" || text === "/help") {
    const welcome = `🚀 <b>Astro World Shop Bot</b>\n\n` +
      `Here is what you can do:\n\n` +
      `🖼 <b>Upload Poster</b>\n` +
      `Send a photo with this caption format:\n` +
      `<code>Title | Genres | Description | Season info (optional)</code>\n\n` +
      `📋 <b>Commands</b>\n` +
      `• /today - Today's new bookings, requests, and pending reviews\n` +
      `• /reviews - Review moderation queue\n` +
      `• /list - Browse catalog titles with remove & trending toggle\n` +
      `• /help - Show this message`;

    await tgCall(botToken, "sendMessage", { chat_id: chatId, text: welcome, parse_mode: "HTML" });
    return new Response("OK", { status: 200 });
  }

  // Command: /today (Kenya time EAT = UTC+03:00)
  if (text === "/today") {
    const eatNow = new Date(Date.now() + 3 * 3600 * 1000);
    const eatStartUtcMs = Date.UTC(eatNow.getUTCFullYear(), eatNow.getUTCMonth(), eatNow.getUTCDate()) - 3 * 3600 * 1000;
    const eatStartIso = new Date(eatStartUtcMs).toISOString();

    const [
      { count: todayBk }, { count: todayReq }, { count: todayRv },
      { count: newBookings }, { count: newRequests }, { count: pendingReviews },
    ] = await Promise.all([
      supabase.from("bookings").select("id", { count: "exact", head: true }).gte("created_at", eatStartIso),
      supabase.from("requests").select("id", { count: "exact", head: true }).gte("created_at", eatStartIso),
      supabase.from("reviews").select("id", { count: "exact", head: true }).gte("created_at", eatStartIso),
      supabase.from("bookings").select("id", { count: "exact", head: true }).eq("status", "new"),
      supabase.from("requests").select("id", { count: "exact", head: true }).eq("status", "new"),
      supabase.from("reviews").select("id", { count: "exact", head: true }).eq("status", "pending"),
    ]);

    const summary = `📊 <b>Today's Shop Summary (Kenya Time)</b>\n\n` +
      `<b>Submitted Today:</b>\n` +
      `• 📅 Bookings: ${todayBk || 0}\n` +
      `• 🎬 Requests: ${todayReq || 0}\n` +
      `• ⭐ Reviews: ${todayRv || 0}\n\n` +
      `<b>Open Queue (Needs Action):</b>\n` +
      `• 📅 Unhandled Bookings: ${newBookings || 0}\n` +
      `• 🎬 Unhandled Requests: ${newRequests || 0}\n` +
      `• ⭐ Pending Reviews: ${pendingReviews || 0}`;

    await tgCall(botToken, "sendMessage", { chat_id: chatId, text: summary, parse_mode: "HTML" });
    return new Response("OK", { status: 200 });
  }

  // Command: /reviews
  if (text === "/reviews") {
    const { data: pending } = await supabase
      .from("reviews")
      .select("id, name, rating, body, created_at")
      .eq("status", "pending")
      .order("created_at", { ascending: false });

    if (!pending || pending.length === 0) {
      await tgCall(botToken, "sendMessage", { chat_id: chatId, text: "⭐ No pending reviews right now." });
      return new Response("OK", { status: 200 });
    }

    for (const r of pending) {
      const stars = "★".repeat(r.rating) + "☆".repeat(5 - r.rating);
      const reviewMsg = `⭐ <b>Review from ${escapeHtml(r.name)}</b> (${stars})\n\n"${escapeHtml(r.body)}"`;
      await tgCall(botToken, "sendMessage", {
        chat_id: chatId,
        text: reviewMsg,
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            [
              { text: "✅ Approve", callback_data: `rev:app:${r.id}` },
              { text: "❌ Reject", callback_data: `rev:rej:${r.id}` },
            ],
          ],
        },
      });
    }
    return new Response("OK", { status: 200 });
  }

  // Command: /list or /list <search>
  if (text === "/list" || text.startsWith("/list ")) {
    const query = text.slice(5).trim();
    await sendCatalogPage(botToken, supabase, chatId, 0, query);
    return new Response("OK", { status: 200 });
  }

  // Cancel any active draft/edit
  if (text === "/cancel") {
    await supabase.from("drafts").delete().eq("chat_id", chatId);
    await tgCall(botToken, "sendMessage", { chat_id: chatId, text: "✅ Active action cancelled." });
    return new Response("OK", { status: 200 });
  }

  // Check if owner is currently in a /list Edit step
  const { data: activeDraft } = await supabase.from("drafts").select("step").eq("chat_id", chatId).maybeSingle();
  if (activeDraft?.step?.startsWith("edit:")) {
    const [, field, catId] = activeDraft.step.split(":");
    if (field === "poster") {
      if (!msg.photo || msg.photo.length === 0) {
        await tgCall(botToken, "sendMessage", { chat_id: chatId, text: "⚠️ Please send a photo for the new poster, or send /cancel." });
        return new Response("OK", { status: 200 });
      }
      const highestPhoto = msg.photo[msg.photo.length - 1];
      const fileInfo = await tgCall(botToken, "getFile", { file_id: highestPhoto.file_id });
      if (!fileInfo?.result?.file_path) {
        await tgCall(botToken, "sendMessage", { chat_id: chatId, text: "❌ Failed to fetch photo from Telegram." });
        return new Response("OK", { status: 200 });
      }
      const downloadUrl = `https://api.telegram.org/file/bot${botToken}/${fileInfo.result.file_path}`;
      const imgBytes = new Uint8Array(await (await fetch(downloadUrl)).arrayBuffer());
      if (imgBytes.length > 5 * 1024 * 1024) {
        await tgCall(botToken, "sendMessage", { chat_id: chatId, text: "⚠️ Poster exceeds the 5 MB limit." });
        return new Response("OK", { status: 200 });
      }
      const detected = detectImageMime(imgBytes);
      if (!detected) {
        await tgCall(botToken, "sendMessage", { chat_id: chatId, text: "⚠️ Only JPG, PNG, or WebP images are allowed." });
        return new Response("OK", { status: 200 });
      }
      const fileName = `${Date.now()}-edit-${catId.slice(0, 8)}.${detected.ext}`;
      const { error: upErr } = await supabase.storage.from("posters").upload(fileName, imgBytes, {
        contentType: detected.mime,
        upsert: true,
      });
      if (upErr) {
        await tgCall(botToken, "sendMessage", { chat_id: chatId, text: "❌ Failed to upload new poster." });
        return new Response("OK", { status: 200 });
      }
      const { data: updated, error } = await supabase
        .from("catalog")
        .update({ image_path: fileName })
        .eq("id", catId)
        .select("title")
        .maybeSingle();
      await supabase.from("drafts").delete().eq("chat_id", chatId);
      if (error || !updated) {
        await tgCall(botToken, "sendMessage", { chat_id: chatId, text: "❌ Failed to update catalog poster." });
        return new Response("OK", { status: 200 });
      }
      await tgCall(botToken, "sendMessage", {
        chat_id: chatId,
        text: `✅ Updated poster for <b>${escapeHtml(updated.title)}</b>!`,
        parse_mode: "HTML",
      });
      return new Response("OK", { status: 200 });
    }

    if (!text) {
      await tgCall(botToken, "sendMessage", { chat_id: chatId, text: "⚠️ Please send text for the new value, or /cancel." });
      return new Response("OK", { status: 200 });
    }

    const updates: Record<string, unknown> = {};
    if (field === "title") {
      const clean = text.slice(0, 200).trim();
      if (!clean) {
        await tgCall(botToken, "sendMessage", { chat_id: chatId, text: "⚠️ Title cannot be empty." });
        return new Response("OK", { status: 200 });
      }
      updates.title = clean;
    } else if (field === "subtitle") {
      const nextSub = text.toLowerCase() === "none" ? null : text.slice(0, 150).trim();
      if (nextSub && FORBIDDEN_SUBTITLE_RE.test(nextSub)) {
        await tgCall(botToken, "sendMessage", {
          chat_id: chatId,
          text: "⚠️ Subtitle cannot include quality/source labels (CAM, HDCAM, TS, HDRip, WEBRip, HD). Send year, runtime, or Season/Episode instead (or <code>none</code>).",
          parse_mode: "HTML",
        });
        return new Response("OK", { status: 200 });
      }
      updates.subtitle = nextSub;
    } else if (field === "genres") {
      const gList = normalizeGenres(text);
      if (!gList.length) {
        await tgCall(botToken, "sendMessage", {
          chat_id: chatId,
          text: `⚠️ No valid genres recognized. Allowed genres: ${escapeHtml(CANONICAL_GENRES.join(", "))}`,
          parse_mode: "HTML",
        });
        return new Response("OK", { status: 200 });
      }
      updates.genres = gList;
    } else if (field === "desc") {
      updates.description = text.slice(0, 2000).trim();
    }

    const { data: updated, error } = await supabase
      .from("catalog")
      .update(updates)
      .eq("id", catId)
      .select("title, subtitle, category, sub, genres, description")
      .maybeSingle();
    await supabase.from("drafts").delete().eq("chat_id", chatId);

    if (error || !updated) {
      await tgCall(botToken, "sendMessage", { chat_id: chatId, text: "❌ Failed to save changes." });
      return new Response("OK", { status: 200 });
    }

    await tgCall(botToken, "sendMessage", {
      chat_id: chatId,
      text: `✅ <b>Updated ${escapeHtml(updated.title)}!</b>\n` +
        `• <b>Subtitle:</b> ${escapeHtml(updated.subtitle || "None")}\n` +
        `• <b>Category:</b> ${escapeHtml(updated.category)}${updated.sub ? " (" + escapeHtml(updated.sub) + ")" : ""}\n` +
        `• <b>Genres:</b> ${escapeHtml((updated.genres || []).join(", "))}`,
      parse_mode: "HTML",
    });
    return new Response("OK", { status: 200 });
  }

  // PHOTO UPLOAD FLOW
  if (msg.photo && msg.photo.length > 0) {
    const caption = (msg.caption || "").trim();
    if (!caption) {
      await tgCall(botToken, "sendMessage", {
        chat_id: chatId,
        text: `⚠️ <b>Missing caption!</b>\n\nPlease send the photo with caption format:\n<code>Title | Genres | Description | Season info (optional)</code>`,
        parse_mode: "HTML",
      });
      return new Response("OK", { status: 200 });
    }

    const parts = caption.split("|").map((p: string) => p.trim());
    if (parts.length < 3) {
      await tgCall(botToken, "sendMessage", {
        chat_id: chatId,
        text: `⚠️ <b>Caption requires at least 3 parts:</b>\n<code>Title | Genres | Description | Season info (optional)</code>\n\nExample:\n<i>Gladiator II | Action, Adventure | Years after Lucilla's death... | In Cinemas</i>`,
        parse_mode: "HTML",
      });
      return new Response("OK", { status: 200 });
    }

    const title = parts[0].slice(0, 200);
    const genres = normalizeGenres(parts[1]);
    const description = parts[2].slice(0, 2000);
    const subtitle = (parts[3] || "").slice(0, 150);

    if (!genres.length) {
      await tgCall(botToken, "sendMessage", {
        chat_id: chatId,
        text: `⚠️ <b>No valid genres recognized in "${escapeHtml(parts[1])}".</b>\nAllowed genres: ${escapeHtml(CANONICAL_GENRES.join(", "))}`,
        parse_mode: "HTML",
      });
      return new Response("OK", { status: 200 });
    }
    if (subtitle && FORBIDDEN_SUBTITLE_RE.test(subtitle)) {
      await tgCall(botToken, "sendMessage", {
        chat_id: chatId,
        text: "⚠️ <b>Subtitle cannot include quality/source labels</b> (CAM, HDCAM, TS, HDRip, WEBRip, HD). Use year, runtime, or Season/Episode instead.",
        parse_mode: "HTML",
      });
      return new Response("OK", { status: 200 });
    }

    // Highest resolution photo is last element
    const highestPhoto = msg.photo[msg.photo.length - 1];
    const fileInfo = await tgCall(botToken, "getFile", { file_id: highestPhoto.file_id });

    if (!fileInfo || !fileInfo.result?.file_path) {
      await tgCall(botToken, "sendMessage", { chat_id: chatId, text: "❌ Failed to fetch photo from Telegram." });
      return new Response("OK", { status: 200 });
    }

    // Download image bytes from Telegram & verify size/type
    const downloadUrl = `https://api.telegram.org/file/bot${botToken}/${fileInfo.result.file_path}`;
    const imgResponse = await fetch(downloadUrl);
    const imgBytes = new Uint8Array(await imgResponse.arrayBuffer());
    if (imgBytes.length > 5 * 1024 * 1024) {
      await tgCall(botToken, "sendMessage", { chat_id: chatId, text: "⚠️ Poster image exceeds the 5 MB limit." });
      return new Response("OK", { status: 200 });
    }
    const detected = detectImageMime(imgBytes);
    if (!detected) {
      await tgCall(botToken, "sendMessage", { chat_id: chatId, text: "⚠️ Only JPG, PNG, or WebP poster images are allowed." });
      return new Response("OK", { status: 200 });
    }

    // Upload to posters storage bucket
    const fileName = `${Date.now()}-${title.toLowerCase().replace(/[^a-z0-9]/g, "-").slice(0, 40)}.${detected.ext}`;
    const { error: uploadError } = await supabase.storage.from("posters").upload(fileName, imgBytes, {
      contentType: detected.mime,
      upsert: true,
    });

    if (uploadError) {
      console.error("Storage upload error:", uploadError);
      await tgCall(botToken, "sendMessage", { chat_id: chatId, text: "❌ Failed to upload poster image to storage." });
      return new Response("OK", { status: 200 });
    }

    // Upsert into drafts table
    const { error: draftError } = await supabase.from("drafts").upsert(
      {
        chat_id: chatId,
        storage_path: fileName,
        title,
        genres,
        description,
        subtitle,
        step: "category",
        updated_at: new Date().toISOString(),
      },
      { onConflict: "chat_id" }
    );

    if (draftError) {
      console.error("Draft upsert error:", draftError);
      await tgCall(botToken, "sendMessage", { chat_id: chatId, text: "❌ Failed to save draft. Please retry." });
      return new Response("OK", { status: 200 });
    }

    // Prompt for category with inline buttons
    const catPrompt = `🖼 <b>Poster received for "${escapeHtml(title)}"!</b>\n\n` +
      `• <b>Genres:</b> ${genres.join(", ")}\n` +
      `• <b>Subtitle:</b> ${escapeHtml(subtitle || "None")}\n\n` +
      `Which category does this belong to?`;

    await tgCall(botToken, "sendMessage", {
      chat_id: chatId,
      text: catPrompt,
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [
            { text: "🎬 Movies", callback_data: "cat_pick:movies" },
            { text: "📺 Series", callback_data: "cat_pick:series" },
          ],
          [
            { text: "🧒 Kids Animation", callback_data: "cat_pick:anim_kids" },
            { text: "🔞 Adult Animation", callback_data: "cat_pick:anim_adult" },
          ],
          [
            { text: "🎞 Animated Series", callback_data: "cat_pick:anim_series" },
            { text: "⚡ Anime", callback_data: "cat_pick:anime" },
          ],
        ],
      },
    });

    return new Response("OK", { status: 200 });
  }

  return new Response("OK", { status: 200 });
});
