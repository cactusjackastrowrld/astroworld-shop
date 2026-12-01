# Astro World Cyber Shop — Project Memory & Architecture (`AGENTS.md`)

This file is automatically read by Antigravity on any machine (Windows or Linux Mint) so the AI assistant immediately knows the full project setup, architecture, and rules without needing prior chat history.

## 1. Project Identity & Live URLs
- **Business:** Astro World Cyber (Kenya) — Phone: `+254 751 116 241` | Email: `astroprint27@gmail.com`
- **GitHub Repo:** `https://github.com/cactusjackastrowrld/astroworld-shop`
- **Live Customer Site:** `https://cactusjackastrowrld.github.io/astroworld-shop/`
- **Live Admin Portal:** `https://cactusjackastrowrld.github.io/astroworld-shop/admin.html`
- **Supabase Project Ref:** `iqdzokybhggiilzscnxv` (`https://iqdzokybhggiilzscnxv.supabase.co`)

## 2. File Structure
- `docs/index.html` — Public website with movie catalog, service booking, movie requests, customer reviews, and live customer chat widget (with Web-Audio notification tunes). Served by GitHub Pages from `main` `/docs`.
- `docs/admin.html` — Admin dashboard (Overview, Bookings, Requests, Reviews, Catalog, Bot & Post, Live Chat, Team with Primary-Owner privilege delegation, My Account, and show/hide password eye toggles). Served by GitHub Pages from `main` `/docs` (`noindex, nofollow`).
- `supabase/functions/shop-feed/index.ts` — Public GET endpoint for active catalog items & approved reviews.
- `supabase/functions/shop-intake/index.ts` — Public POST endpoint for bookings, movie requests, and reviews (+ Telegram alerts).
- `supabase/functions/shop-bot/index.ts` — Telegram webhook bot for owner management.
- `supabase/functions/shop-admin/index.ts` — Admin portal API + Live Chat API (`/chat/open`, `/chat/message`, `/chat/poll`, `/chat/end`, `/chat/conversations`, `/chat/messages`, `/chat/reply`, `/chat/close`, `/chat/delete`).
- `supabase/*.sql` — Database schema files (`schema.sql`, `admin-schema.sql`, `chat-schema.sql`).

## 3. Strict Project Rules & Guidelines
1. **Never expose secrets:** Never print or hardcode `SHOP_BOT_TOKEN`, `SHOP_WEBHOOK_SECRET`, or `SUPABASE_SERVICE_ROLE_KEY` in code or chat.
2. **Design & Branding:** Keep the dark space neon aesthetic (`--bg:#05030f`, `--pink:#ff3d9a`, `--cyan:#2ee6ff`, `--yel:#ffd23f`, `--grn:#39ff88`, `--pur:#8b5cff`). Never add "Aether Ghost Crop" anywhere.
3. **Single Source in `docs/`:** GitHub Pages serves from the `main` branch `/docs` folder (`docs/index.html` and `docs/admin.html`). Do not create duplicate HTML files in the repository root.
4. **Deploying Edge Functions (No Docker required):**
   ```bash
   npx supabase functions deploy shop-admin --no-verify-jwt
   npx supabase functions deploy shop-feed --no-verify-jwt
   npx supabase functions deploy shop-intake --no-verify-jwt
   npx supabase functions deploy shop-bot --no-verify-jwt
   ```

## 4. Seasonal Festive Schedule (2026–2027) & Early Shutoff
- **Schedule (Kenya time, `UTC+03:00`):** `docs/index.html` automatically runs three seasonal themes inside `FESTIVE2026:START` / `FESTIVE2026:END` markers using server time from `shop-feed`'s `Date` header (falling back to device clock):
  - `festive-prep`: `2026-12-01 00:00` – `2026-12-24 23:59`
  - `christmas`: `2026-12-25 00:00` – `2026-12-31 23:59`
  - `newyear-2027`: `2027-01-01 00:00` – `2027-01-07 23:59`
  - Returns to normal automatically at `2027-01-08 00:00+03:00`.
- **Automatic code removal:** `.github/workflows/cleanup-festive-2026.yml` (backed by `scripts/cleanup-festive-2026.mjs`) runs at `04:17` Kenya time on **8 Jan 2027** (`17 1 8 1 *` UTC), tags `pre-festive-cleanup-2027`, strips & validates all `FESTIVE2026` blocks, pushes to `main`, triggers a GitHub Pages rebuild, deletes `xmas-polish*` branches, and disables itself.
- **How to turn off early:**
  - *Temporary switch-off:* Set `enabled: false` in `window.FESTIVE_CAMPAIGN` in `docs/index.html`, commit, and push to `main`.
  - *Permanent removal early:* Open GitHub → **Actions** → **Auto-cleanup 2026-2027 Festive Themes** → **Run workflow** with `dry_run` unchecked (`false`), or run `gh workflow run cleanup-festive-2026.yml -f dry_run=false`.
