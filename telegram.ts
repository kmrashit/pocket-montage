import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "fs";
import { join, resolve } from "path";

const ROOT = process.cwd();
const ENV_PATH = join(ROOT, ".env");
const STORIES_DIR = join(ROOT, "stories");
const UI_API = process.env.PM_UI_API ?? "http://127.0.0.1:3456";
const MAX_BOT_FILE_BYTES = 49 * 1024 * 1024; // Telegram Bot API 50 MB upload cap
const SLUG_RE = /^[a-z0-9][a-z0-9-_]*$/;

export interface TelegramConfig {
  token: string;
  chatId: string;
  autoSend: boolean;
}

function readEnvFile(): Record<string, string> {
  if (!existsSync(ENV_PATH)) return {};
  const out: Record<string, string> = {};
  for (const raw of readFileSync(ENV_PATH, "utf-8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    out[key] = val;
  }
  return out;
}

function saveChatIdToEnv(chatId: string): void {
  const existing = existsSync(ENV_PATH) ? readFileSync(ENV_PATH, "utf-8") : "";
  let next: string;
  if (/^TELEGRAM_CHAT_ID=/m.test(existing)) {
    next = existing.replace(/^TELEGRAM_CHAT_ID=.*$/m, `TELEGRAM_CHAT_ID=${chatId}`);
  } else {
    next = `${existing.trimEnd()}\nTELEGRAM_CHAT_ID=${chatId}\n`;
  }
  writeFileSync(ENV_PATH, next, { mode: 0o600 });
}

export function loadTelegramConfig(): TelegramConfig | null {
  const fileEnv = readEnvFile();
  const token = (process.env.TELEGRAM_BOT_TOKEN ?? fileEnv.TELEGRAM_BOT_TOKEN ?? "").trim();
  const chatId = (process.env.TELEGRAM_CHAT_ID ?? fileEnv.TELEGRAM_CHAT_ID ?? "").trim();
  const autoSendRaw = (process.env.PM_TG_AUTO_SEND ?? fileEnv.PM_TG_AUTO_SEND ?? "1").trim().toLowerCase();
  const autoSend = autoSendRaw !== "0" && autoSendRaw !== "false" && autoSendRaw !== "off";
  if (!token) return null;
  return { token, chatId, autoSend };
}

function tgUrl(token: string, method: string): string {
  return `https://api.telegram.org/bot${token}/${method}`;
}

export async function tgCall<T = unknown>(
  token: string,
  method: string,
  body?: Record<string, unknown>,
  timeoutMs = 30000,
): Promise<{ ok: boolean; result?: T; description?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(tgUrl(token, method), {
      method: body ? "POST" : "GET",
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    return (await res.json()) as { ok: boolean; result?: T; description?: string };
  } catch (err) {
    return { ok: false, description: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

export async function sendTelegramMessage(
  text: string,
  opts?: { token?: string; chatId?: string },
): Promise<boolean> {
  const cfg = loadTelegramConfig();
  const token = opts?.token ?? cfg?.token ?? "";
  const chatId = opts?.chatId ?? cfg?.chatId ?? "";
  if (!token || !chatId) return false;
  // Split long messages under Telegram's 4096-char limit
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > 3900) {
    chunks.push(rest.slice(0, 3900));
    rest = rest.slice(3900);
  }
  chunks.push(rest);
  let okAll = true;
  for (const chunk of chunks) {
    const res = await tgCall(token, "sendMessage", {
      chat_id: chatId,
      text: chunk,
      disable_web_page_preview: true,
    });
    if (!res.ok) {
      console.warn(`[TG] sendMessage failed: ${res.description ?? "unknown"}`);
      okAll = false;
    }
  }
  return okAll;
}

async function sendFile(
  token: string,
  chatId: string,
  method: "sendVideo" | "sendPhoto" | "sendDocument",
  field: "video" | "photo" | "document",
  filePath: string,
  caption?: string,
): Promise<boolean> {
  if (!existsSync(filePath)) return false;
  const size = statSync(filePath).size;
  if (size > MAX_BOT_FILE_BYTES) {
    await sendTelegramMessage(
      `Skipped ${filePath.split("/").pop()} (${(size / 1024 / 1024).toFixed(1)} MB) — exceeds Telegram's 50 MB Bot API limit.`,
      { token, chatId },
    );
    return false;
  }
  const form = new FormData();
  form.append("chat_id", chatId);
  form.append(field, Bun.file(filePath));
  if (caption) form.append("caption", caption.slice(0, 1024));
  if (method === "sendVideo") form.append("supports_streaming", "true");

  const res = await fetch(tgUrl(token, method), { method: "POST", body: form });
  const data = (await res.json()) as { ok: boolean; description?: string };
  if (!data.ok) {
    console.warn(`[TG] ${method} failed (${filePath}): ${data.description ?? "unknown"}`);
    return false;
  }
  return true;
}

interface StoryMetadata {
  title?: string;
  file?: string;
  captions?: string | null;
  thumbnail?: string | null;
  resolution?: string;
  theme?: string;
  duration_sec?: number;
  madeForKids?: boolean;
  description?: string;
  hashtags?: string[];
  tags?: string[];
}

export async function sendBundleToTelegram(
  projectDir: string,
  opts?: { token?: string; chatId?: string; force?: boolean },
): Promise<{ ok: boolean; message: string }> {
  const cfg = loadTelegramConfig();
  const token = opts?.token ?? cfg?.token ?? "";
  const chatId = opts?.chatId ?? cfg?.chatId ?? "";
  if (!token || !chatId) {
    return { ok: false, message: "Telegram token or chat ID not configured in .env" };
  }
  if (!opts?.force && cfg && !cfg.autoSend) {
    return { ok: false, message: "Auto-send disabled (PM_TG_AUTO_SEND=0)" };
  }

  const absDir = resolve(ROOT, projectDir);
  const outDir = join(absDir, "out");
  if (!existsSync(outDir)) {
    return { ok: false, message: `Missing output folder: ${outDir}` };
  }

  const metaPath = join(outDir, "metadata.json");
  const meta: StoryMetadata | null = existsSync(metaPath)
    ? (JSON.parse(readFileSync(metaPath, "utf-8")) as StoryMetadata)
    : null;

  const files = readdirSync(outDir);
  const videoName = meta?.file ?? files.find((f) => f.endsWith(".mp4"));
  const srtName = meta?.captions ?? files.find((f) => f.endsWith(".srt"));
  const thumbName = meta?.thumbnail ?? files.find((f) => f.endsWith("_thumb.jpg") || f.endsWith(".jpg"));
  const title = meta?.title ?? absDir.split("/").pop() ?? "story";

  const sent: string[] = [];

  if (videoName && existsSync(join(outDir, videoName))) {
    const cap = [
      `🎬 ${title}`,
      meta?.duration_sec ? `${meta.duration_sec.toFixed(1)}s` : "",
      meta?.resolution ?? "",
      meta?.theme ?? "",
    ]
      .filter(Boolean)
      .join(" · ");
    if (await sendFile(token, chatId, "sendVideo", "video", join(outDir, videoName), cap)) {
      sent.push("video");
    }
  }

  if (thumbName && existsSync(join(outDir, thumbName))) {
    if (await sendFile(token, chatId, "sendPhoto", "photo", join(outDir, thumbName), `Thumbnail: ${title}`)) {
      sent.push("thumbnail");
    }
  }

  if (srtName && existsSync(join(outDir, srtName))) {
    if (await sendFile(token, chatId, "sendDocument", "document", join(outDir, srtName), `Subtitles (SRT): ${title}`)) {
      sent.push("srt");
    }
  }

  const descParts = [
    `📌 Title:\n${title}`,
    meta?.description ? `📝 Description:\n${meta.description}` : "",
    meta?.tags?.length ? `🏷 Tags:\n${meta.tags.join(", ")}` : "",
    `👶 Made for Kids: ${meta?.madeForKids === false ? "No" : "Yes"}`,
  ].filter(Boolean);

  if (await sendTelegramMessage(descParts.join("\n\n"), { token, chatId })) {
    sent.push("description");
  }

  return {
    ok: sent.length > 0,
    message: sent.length > 0 ? `Sent ${sent.join(", ")} for "${title}"` : "Nothing was sent",
  };
}

function readJsonSafe<T>(p: string): T | null {
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf-8")) as T;
  } catch {
    return null;
  }
}

function listStoriesSummary(): Array<{ slug: string; title: string; status: string; pct: number; hasVideo: boolean }> {
  if (!existsSync(STORIES_DIR)) return [];
  const slugs = readdirSync(STORIES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && SLUG_RE.test(d.name))
    .map((d) => d.name)
    .sort()
    .reverse();

  return slugs.map((slug) => {
    const dir = join(STORIES_DIR, slug);
    const sb = readJsonSafe<{ title?: string }>(join(dir, "storyboard.json"));
    const st = readJsonSafe<{ status?: string; progressPct?: number }>(join(dir, "state.json"));
    const outDir = join(dir, "out");
    const hasVideo = existsSync(outDir) && readdirSync(outDir).some((f) => f.endsWith(".mp4"));
    return {
      slug,
      title: sb?.title ?? slug,
      status: st?.status ?? (hasVideo ? "done" : "draft"),
      pct: typeof st?.progressPct === "number" ? st.progressPct : hasVideo ? 100 : 0,
      hasVideo,
    };
  });
}

async function getStatusText(): Promise<string> {
  try {
    const res = await fetch(`${UI_API}/api/metrics`);
    if (res.ok) {
      const data = (await res.json()) as {
        metrics: {
          memAvailMB: number;
          memTotalMB: number;
          cpuPct: number;
          thermal?: { cpuMaxC?: number | null; battPct?: number | null; battC?: number | null; battStatus?: string | null };
        };
        job: { status?: string; slug?: string; stage?: string; progressPct?: number; message?: string; pauseRequested?: boolean } | null;
      };
      const m = data.metrics;
      const t = m.thermal;
      const lines = [
        `📊 pocket-montage status`,
        `RAM: ${m.memAvailMB} MiB free / ${m.memTotalMB} MiB`,
        `CPU: ${m.cpuPct}%${t?.cpuMaxC != null ? ` · max ${t.cpuMaxC.toFixed(1)}°C` : ""}`,
        t?.battPct != null ? `Battery: ${t.battPct}% (${t.battStatus ?? "?"})${t.battC != null ? ` · ${t.battC.toFixed(1)}°C` : ""}` : "",
      ].filter(Boolean);
      if (data.job) {
        const j = data.job;
        const lbl = j.pauseRequested ? "PAUSING" : (j.status ?? "idle").toUpperCase();
        lines.push("", `Job: [${lbl}] ${j.slug ?? ""}`, `Stage: ${j.stage ?? "-"} (${j.progressPct ?? 0}%)`);
        if (j.message) lines.push(j.message);
      } else {
        lines.push("", "Job: idle");
      }
      return lines.join("\n");
    }
  } catch {}
  const list = listStoriesSummary().slice(0, 5);
  return `Dashboard offline.\nRecent stories:\n` + list.map((s) => `• ${s.slug} [${s.status} ${s.pct}%]`).join("\n");
}

const HELP_TEXT = [
  "🤖 pocket-montage bot commands:",
  "/status — Live render progress, RAM, CPU temp & battery",
  "/pause — Pause cleanly after the current step finishes",
  "/continue [slug] — Resume last paused story (or given slug)",
  "/stories — List stories & status",
  "/send <slug> — Send video + thumbnail + SRT + description",
  "/help — Show this menu",
].join("\n");

async function handleCommand(token: string, chatId: string, text: string): Promise<void> {
  const clean = text.trim();
  const [rawCmd = "", ...args] = clean.split(/\s+/);
  const cmd = rawCmd.toLowerCase().replace(/@\w+$/, "");
  const arg = args.join(" ").trim();

  if (cmd === "/start" || cmd === "/help" || cmd === "hi" || cmd === "hello") {
    await sendTelegramMessage(`Hi! Connected to pocket-montage.\n\n${HELP_TEXT}`, { token, chatId });
    return;
  }

  if (cmd === "/status") {
    await sendTelegramMessage(await getStatusText(), { token, chatId });
    return;
  }

  if (cmd === "/stories") {
    const items = listStoriesSummary();
    if (!items.length) {
      await sendTelegramMessage("No stories yet.", { token, chatId });
      return;
    }
    const lines = items.slice(0, 15).map((s) => `• ${s.slug}\n  ${s.title} — [${s.status} ${s.pct}%]${s.hasVideo ? " 🎬" : ""}`);
    await sendTelegramMessage(lines.join("\n"), { token, chatId });
    return;
  }

  if (cmd === "/pause") {
    try {
      const res = await fetch(`${UI_API}/api/jobs/pause`, { method: "POST" });
      const data = (await res.json()) as { ok?: boolean; slug?: string; error?: string };
      if (res.ok && data.ok) {
        await sendTelegramMessage(`⏸ Pause requested for ${data.slug}. Will pause right after the current step finishes.`, { token, chatId });
      } else {
        await sendTelegramMessage(`Cannot pause: ${data.error ?? "no running job"}`, { token, chatId });
      }
    } catch {
      await sendTelegramMessage("Dashboard API (port 3456) is unreachable.", { token, chatId });
    }
    return;
  }

  if (cmd === "/continue" || cmd === "/resume") {
    let slug = arg;
    if (!slug) {
      const paused = listStoriesSummary().find((s) => s.status === "paused" || s.status === "running");
      slug = paused?.slug ?? "";
    }
    if (!slug || !SLUG_RE.test(slug)) {
      await sendTelegramMessage("No paused story found. Usage: /continue <slug>", { token, chatId });
      return;
    }
    try {
      const res = await fetch(`${UI_API}/api/stories/${encodeURIComponent(slug)}/resume`, { method: "POST" });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (res.ok && data.ok) {
        await sendTelegramMessage(`▶ Continuing ${slug} from last completed step! I'll send the bundle when done.`, { token, chatId });
      } else {
        await sendTelegramMessage(`Failed to continue ${slug}: ${data.error ?? "unknown"}`, { token, chatId });
      }
    } catch {
      await sendTelegramMessage("Dashboard API (port 3456) is unreachable.", { token, chatId });
    }
    return;
  }

  if (cmd === "/send") {
    let slug = arg;
    if (!slug) {
      const done = listStoriesSummary().find((s) => s.hasVideo);
      slug = done?.slug ?? "";
    }
    if (!slug || !SLUG_RE.test(slug) || !existsSync(join(STORIES_DIR, slug))) {
      await sendTelegramMessage("Story not found. Usage: /send <slug>", { token, chatId });
      return;
    }
    await sendTelegramMessage(`📤 Sending bundle for ${slug}...`, { token, chatId });
    const result = await sendBundleToTelegram(join("stories", slug), { token, chatId, force: true });
    await sendTelegramMessage(result.ok ? `✅ ${result.message}` : `⚠️ ${result.message}`, { token, chatId });
    return;
  }

  await sendTelegramMessage(`Unknown command. Send /help for available commands.`, { token, chatId });
}

interface TgUpdate {
  update_id: number;
  message?: { chat: { id: number; type?: string }; text?: string };
  channel_post?: { chat: { id: number; type?: string }; text?: string };
}

async function runBot(): Promise<void> {
  const cfg = loadTelegramConfig();
  if (!cfg) {
    console.error("[TG] Missing TELEGRAM_BOT_TOKEN in .env");
    process.exit(1);
  }
  let allowedChatId = cfg.chatId;
  const me = await tgCall<{ username?: string }>(cfg.token, "getMe");
  if (!me.ok) {
    console.error(`[TG] getMe failed: ${me.description ?? "unknown"}`);
    process.exit(1);
  }
  console.log(`[TG] Bot @${me.result?.username ?? "unknown"} online. Authorized chat: ${allowedChatId || "(waiting for first message)"}`);

  if (allowedChatId) {
    await sendTelegramMessage("hi — pocket-montage bot is online! Send /help for commands.", {
      token: cfg.token,
      chatId: allowedChatId,
    });
  }

  // Register menu commands in Telegram UI
  await tgCall(cfg.token, "setMyCommands", {
    commands: [
      { command: "status", description: "Live render status, RAM, temp & battery" },
      { command: "pause", description: "Pause after current step finishes" },
      { command: "continue", description: "Resume paused story from last done" },
      { command: "stories", description: "List stories & progress" },
      { command: "send", description: "Send video + SRT + thumb + description" },
      { command: "help", description: "Show command help" },
    ],
  });

  let offset = 0;
  while (true) {
    const res = await tgCall<TgUpdate[]>(
      cfg.token,
      "getUpdates",
      { offset, timeout: 25, allowed_updates: ["message", "channel_post"] },
      35000,
    );
    if (!res.ok) {
      await Bun.sleep(4000);
      continue;
    }
    for (const upd of res.result ?? []) {
      offset = upd.update_id + 1;
      const msg = upd.message ?? upd.channel_post;
      if (!msg?.text) continue;
      const chatId = String(msg.chat.id);
      if (!allowedChatId) {
        allowedChatId = chatId;
        saveChatIdToEnv(chatId);
        console.log(`[TG] Bound authorized chat_id=${chatId} -> .env`);
      } else if (chatId !== allowedChatId) {
        console.warn(`[TG] Ignored message from unauthorized chat_id=${chatId}`);
        continue;
      }
      await handleCommand(cfg.token, chatId, msg.text);
    }
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args[0] === "--send") {
    const target = args[1];
    if (!target) {
      console.error("Usage: bun run telegram.ts --send stories/<slug>");
      process.exit(1);
    }
    const r = await sendBundleToTelegram(target, { force: true });
    console.log(r.ok ? `[TG] ${r.message}` : `[TG] Failed: ${r.message}`);
    process.exit(r.ok ? 0 : 1);
  } else {
    await runBot();
  }
}
