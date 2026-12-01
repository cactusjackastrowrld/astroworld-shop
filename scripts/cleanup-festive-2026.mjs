#!/usr/bin/env node
/**
 * Strips all FESTIVE2026 seasonal blocks from docs/index.html and validates:
 * 1. No FESTIVE2026 / preview / testDate / seasonal tokens remain
 * 2. Essential HTML landmarks + all 6 Part A permanent fixes remain intact
 * 3. File size is within a sane range (28 KB – 52 KB)
 * 4. Every <script> block passes `node --check`
 * 5. Headless Chrome/Brave smoke test loads the cleaned page with 0 console/page errors
 *
 * Exits non-zero WITHOUT writing the target file if any check fails.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);
function getArg(flag, fallback = null) {
  const idx = args.indexOf(flag);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
}
const targetFile = path.resolve(getArg("--file", "docs/index.html"));
const shouldWrite = args.includes("--write");
const skipBrowser = args.includes("--skip-browser");

function fail(msg) {
  console.error(`❌ CLEANUP VALIDATION FAILED: ${msg}`);
  process.exit(1);
}

if (!fs.existsSync(targetFile)) {
  fail(`Target file does not exist: ${targetFile}`);
}

const orig = fs.readFileSync(targetFile, "utf8");

// Guard against unbalanced markers before stripping
const startCss = (orig.match(/\/\* FESTIVE2026:START \*\//g) || []).length;
const endCss = (orig.match(/\/\* FESTIVE2026:END \*\//g) || []).length;
const startHtml = (orig.match(/<!-- FESTIVE2026:START -->/g) || []).length;
const endHtml = (orig.match(/<!-- FESTIVE2026:END -->/g) || []).length;
if (startCss !== endCss) fail(`Unbalanced CSS markers: START=${startCss}, END=${endCss}`);
if (startHtml !== endHtml) fail(`Unbalanced HTML markers: START=${startHtml}, END=${endHtml}`);

const cleaned = orig
  .replace(/\n?\/\* FESTIVE2026:START \*\/[\s\S]*?\/\* FESTIVE2026:END \*\//g, "")
  .replace(/\n?[ \t]*<!-- FESTIVE2026:START -->[\s\S]*?<!-- FESTIVE2026:END -->/g, "")
  .replace(/\n{3,}/g, "\n\n");

// Gate 1: Zero seasonal leftovers
const forbiddenPatterns = [
  ["FESTIVE2026", /FESTIVE2026/i],
  ["FESTIVE_CAMPAIGN", /FESTIVE_CAMPAIGN/],
  ["HOLIDAY_HOURS", /HOLIDAY_HOURS/],
  ["festiveMessage", /festiveMessage/],
  ["testDate override", /testDate/],
  ["?preview hook", /URLSearchParams\(location\.search\)\.get\(["']preview["']\)/],
  ["theme-festive-prep", /theme-festive-prep/],
  ["theme-christmas", /theme-christmas/],
  ["theme-newyear-2027", /theme-newyear-2027/],
  ["festive-banner", /festive-banner/],
  ["festive-strip", /festive-strip/],
  ["festive-hours", /festive-hours/],
  ["SVG hats", /f-hat-(santa|party)/],
];
for (const [label, re] of forbiddenPatterns) {
  if (re.test(cleaned)) fail(`Seasonal token still present after strip: ${label}`);
}

// Gate 2: Core landmarks + all 6 Part A permanent fixes intact
const requiredChecks = [
  ["<title>Astro World Cyber</title>", /<title>Astro World Cyber<\/title>/],
  ['id="movies"', /id="movies"/],
  ['id="book"', /id="book"/],
  ["closing </html> tag", /<\/html>\s*$/],
  ["Part A1 (Request card start alignment)", /\.req-two\{align-items:start\}/],
  ["Part A1 (how-card class)", /class="card c3 how-card"/],
  ["Part A2 (3-col services desktop grid)", /#svc\{grid-template-columns:repeat\(3,1fr\)\}/],
  ["Part A3 (compact phone WhatsApp pill)", /\.fab \.fab-label\{display:none\}/],
  ["Part A3 (compact phone Chat pill)", /#cw-btn \.cw-label\{display:none\}/],
  ["Part A4 (high-contrast muted text)", /--mut:#cfc4ff/],
  ["Part A5 (Updated chat header text)", /We reply as soon as we can/],
  ["Part A6 (Official portals & OTP warning)", /Use official portals only for results and applications\. Never share passwords, PINs or OTP codes with anyone\./],
];
for (const [label, re] of requiredChecks) {
  if (!re.test(cleaned)) fail(`Missing required permanent landmark/fix: ${label}`);
}
if (/we usually reply in minutes/i.test(cleaned)) {
  fail("Old chat subtitle 'we usually reply in minutes' reappeared");
}
const tinyFontMatch = cleaned.match(/font-size:\s*(10|11|12)px\b/i);
if (tinyFontMatch) {
  fail(`Found sub-13px font-size (${tinyFontMatch[0]}) violating Part A4`);
}

// Gate 3: Sane file size
const byteLen = Buffer.byteLength(cleaned, "utf8");
if (byteLen < 28000 || byteLen > 52000) {
  fail(`Cleaned file size (${byteLen} bytes) outside sane range [28000..52000]`);
}

// Gate 4: `node --check` on every extracted <script> block
const scriptMatches = [...cleaned.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
if (scriptMatches.length < 2) {
  fail(`Expected at least 2 <script> blocks, found ${scriptMatches.length}`);
}
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "festive-clean-check-"));
try {
  scriptMatches.forEach((m, idx) => {
    const jsFile = path.join(tmpDir, `script-${idx + 1}.js`);
    fs.writeFileSync(jsFile, m[1], "utf8");
    try {
      execFileSync(process.execPath, ["--check", jsFile], { stdio: "pipe" });
    } catch (err) {
      fail(`Syntax error in <script> block #${idx + 1}: ${err.stderr?.toString() || err.message}`);
    }
  });
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

// Gate 5: Headless browser smoke test
async function findPuppeteerAndBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium-browser",
    "/usr/bin/chromium",
    "/usr/bin/brave-browser",
  ].filter(Boolean);
  const executablePath = candidates.find(p => fs.existsSync(p));
  if (!executablePath) fail(`No Chrome/Chromium/Brave binary found among: ${candidates.join(", ")}`);

  const tryImports = ["puppeteer-core", process.env.PUPPETEER_CORE_PATH].filter(Boolean);
  for (const spec of tryImports) {
    try {
      const mod = await import(spec);
      const p = mod.default?.launch ? mod.default : mod.puppeteer?.launch ? mod.puppeteer : mod;
      if (typeof p?.launch === "function") return { puppeteer: p, executablePath };
    } catch (_) {}
  }
  fail("puppeteer-core could not be loaded (install puppeteer-core or set PUPPETEER_CORE_PATH)");
}

if (!skipBrowser) {
  const { puppeteer, executablePath } = await findPuppeteerAndBrowser();
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(cleaned);
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;

  const browser = await puppeteer.launch({
    executablePath,
    headless: "new",
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-gpu", "--disable-dev-shm-usage"],
  });
  try {
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    page.on("request", req => {
      if (req.url().startsWith(`http://127.0.0.1:${port}`)) req.continue();
      else req.abort();
    });
    const errors = [];
    page.on("pageerror", e => errors.push(`pageerror: ${e.message}`));
    page.on("console", m => {
      if (m.type() === "error" && !m.text().includes("ERR_FAILED")) {
        errors.push(`console.error: ${m.text()}`);
      }
    });
    await page.setViewport({ width: 1280, height: 800 });
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded", timeout: 15000 });
    await new Promise(r => setTimeout(r, 250));
    const domCheck = await page.evaluate(() => ({
      title: document.title,
      svcCards: document.querySelectorAll("#svc .card").length,
      hasMovies: !!document.getElementById("movies"),
      hasBook: !!document.getElementById("book"),
      hasChat: !!document.getElementById("cw-btn"),
      hasPortalNote: !!document.querySelector(".portal-note"),
      festiveClass: document.body.classList.contains("festive-on"),
    }));
    if (errors.length > 0) fail(`Headless browser reported errors:\n${errors.join("\n")}`);
    if (domCheck.title !== "Astro World Cyber") fail(`Unexpected document.title: ${domCheck.title}`);
    if (domCheck.svcCards !== 9) fail(`Expected 9 service cards, got ${domCheck.svcCards}`);
    if (!domCheck.hasMovies || !domCheck.hasBook || !domCheck.hasChat || !domCheck.hasPortalNote) {
      fail(`Missing DOM landmarks in headless check: ${JSON.stringify(domCheck)}`);
    }
    if (domCheck.festiveClass) fail("festive-on class remained active after cleanup");
    console.log(`✅ Headless browser smoke test passed (${executablePath}, 9 service cards, 0 console errors).`);
  } finally {
    await browser.close();
    server.close();
  }
}

if (shouldWrite) {
  if (cleaned !== orig) {
    fs.writeFileSync(targetFile, cleaned, "utf8");
    console.log(`✅ Wrote cleaned ${targetFile} (${orig.length} -> ${byteLen} bytes).`);
  } else {
    console.log(`ℹ️ ${targetFile} was already clean (${byteLen} bytes).`);
  }
} else {
  console.log(`✅ Dry-run validation passed (${orig.length} -> ${byteLen} bytes, ${scriptMatches.length} scripts checked).`);
}
