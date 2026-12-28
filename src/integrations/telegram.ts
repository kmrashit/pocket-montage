import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { ROOT_DIR, SLUG_RE, STORIES_DIR } from "../core/config.ts";
import { readJson } from "../core/fs.ts";

const ENV_PATH = join(ROOT_DIR, ".env");
const OUTBOX_PATH = join(ROOT_DIR, "local", "telegram-outbox.json");
const UI_API = process.env.PM_UI_API ?? "http://127.0.0.1:3456";
const MAX_BOT_FILE_BYTES = 49 * 1024 * 1024; // Telegram Bot API 50 MB upload cap

export type BundlePart = "video" | "thumbnail" | "srt" | "description";

export interface OutboxItem {
  id: string;
  kind: "bundle" | "message";
  projectDir?: string;
  sentParts?: BundlePart[];
  text?: string;
  attempts: number;
  createdAt: string;
  lastAttemptAt?: string;
  nextRetryAt: number;
  lastError?: string;
}

export interface TelegramConfig {
  token: string;
  chatId: string;
  autoSend: boolean;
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

interface TgUpdate {
  update_id: number;
  message?: { chat: { id: number; type?: string }; text?: string };
  channel_post?: { chat: { id: number; type?: string }; text?: string };
}

function readEnvFile(): Record<string, string> {
  if (!existsSync(ENV_PATH)) return {};
  const out: Record<string, string> = {};
  for (const raw of readFileSync(ENV_PATH, "utf-8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
  }
  return out;
}

function saveChatIdToEnv(chatId: string): void {
  const existing = existsSync(ENV_PATH) ? readFileSync(ENV_PATH, "utf-8") : "";
  const next = /^TELEGRAM_CHAT_ID=/m.test(existing)
    ? existing.replace(/^TELEGRAM_CHAT_ID=.*$/m, `TELEGRAM_CHAT_ID=${chatId}`)
    : `${existing.trimEnd()}\nTELEGRAM_CHAT_ID=${chatId}\n`;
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

function scrubToken(msg: string, token: string): string {
  return token ? msg.replaceAll(token, "<redacted>") : msg;
}

function readOutbox(): OutboxItem[] {
  if (!existsSync(OUTBOX_PATH)) return [];
  try {
    const parsed = JSON.parse(readFileSync(OUTBOX_PATH, "utf-8"));
    return Array.isArray(parsed) ? (parsed as OutboxItem[]) : [];
  } catch {
    return [];
  }
}

function writeOutbox(items: OutboxItem[]): void {
  mkdirSync(dirname(OUTBOX_PATH), { recursive: true });
  const tmp = `${OUTBOX_PATH}.tmp`;
  writeFileSync(tmp, JSON.stringify(items, null, 2) + "\n", "utf-8");
  renameSync(tmp, OUTBOX_PATH);
}

function retryDelayMs(attempts: number): number {
  return Math.min(300_000, 30_000 * 2 ** Math.min(4, Math.max(0, attempts - 1)));
}

function isFatalTgError(description?: string): boolean {
  if (!description) return false;
  return /\b(chat not found|bot was blocked|user is deactivated|forbidden|not enough rights|file is too big|wrong file identifier)\b/i.test(
    description,
  );
}

export function enqueueOutboxBundle(
  projectDir: string,
  sentParts: BundlePart[],
  lastError: string,
  token = "",
): OutboxItem {
  const normDir = resolve(ROOT_DIR, projectDir);
  const items = readOutbox();
  const now = new Date().toISOString();
  const safeErr = scrubToken(lastError, token).slice(0, 240);
  const existing = items.find((i) => i.kind === "bundle" && i.projectDir && resolve(ROOT_DIR, i.projectDir) === normDir);
  if (existing) {
    existing.sentParts = Array.from(new Set([...(existing.sentParts ?? []), ...sentParts]));
    existing.attempts += 1;
    existing.lastAttemptAt = now;
    existing.nextRetryAt = Date.now() + retryDelayMs(existing.attempts);
    existing.lastError = safeErr;
    writeOutbox(items);
    return existing;
  }
  const item: OutboxItem = {
    id: `bundle:${normDir.split("/").pop() ?? Date.now()}`,
    kind: "bundle",
    projectDir: normDir,
    sentParts: Array.from(new Set(sentParts)),
    attempts: 1,
    createdAt: now,
    lastAttemptAt: now,
    nextRetryAt: Date.now() + retryDelayMs(1),
    lastError: safeErr,
  };
  items.push(item);
  writeOutbox(items);
  return item;
}

export function enqueueOutboxMessage(text: string, lastError: string, token = ""): OutboxItem {
  const items = readOutbox();
  const now = new Date().toISOString();
  const item: OutboxItem = {
    id: `msg:${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    kind: "message",
    text,
    attempts: 1,
    createdAt: now,
    lastAttemptAt: now,
    nextRetryAt: Date.now() + retryDelayMs(1),
    lastError: scrubToken(lastError, token).slice(0, 240),
  };
  items.push(item);
  writeOutbox(items);
  return item;
}

export function listTelegramOutbox(): OutboxItem[] {
  return readOutbox();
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
    return { ok: false, description: scrubToken(err instanceof Error ? err.message : String(err), token) };
  } finally {
    clearTimeout(timer);
  }
}

export async function sendTelegramMessage(
  text: string,
  opts?: { token?: string; chatId?: string; queueOnFail?: boolean },
): Promise<boolean> {
  const cfg = loadTelegramConfig();
  const token = opts?.token ?? cfg?.token ?? "";
  const chatId = opts?.chatId ?? cfg?.chatId ?? "";
  if (!token || !chatId) return false;
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > 3900) {
    chunks.push(rest.slice(0, 3900));
    rest = rest.slice(3900);
  }
  chunks.push(rest);
  let okAll = true;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    const res = await tgCall(token, "sendMessage", { chat_id: chatId, text: chunk, disable_web_page_preview: true });
    if (!res.ok) {
      const errMsg = scrubToken(res.description ?? "unknown", token);
      console.warn(`[TG] sendMessage failed: ${errMsg}`);
      if (opts?.queueOnFail && !isFatalTgError(errMsg)) {
        enqueueOutboxMessage(chunks.slice(i).join(""), errMsg, token);
      }
      okAll = false;
      break;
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
): Promise<{ ok: boolean; error?: string; fatal?: boolean }> {
  if (!existsSync(filePath)) return { ok: false, error: `Missing file: ${filePath}`, fatal: true };
  const size = statSync(filePath).size;
  if (size > MAX_BOT_FILE_BYTES) {
    await sendTelegramMessage(
      `Skipped ${filePath.split("/").pop()} (${(size / 1024 / 1024).toFixed(1)} MB) — exceeds Telegram's 50 MB Bot API limit.`,
      { token, chatId },
    );
    return { ok: false, error: "Exceeds 50 MB limit", fatal: true };
  }
  const form = new FormData();
  form.append("chat_id", chatId);
  form.append(field, Bun.file(filePath));
  if (caption) form.append("caption", caption.slice(0, 1024));
  if (method === "sendVideo") form.append("supports_streaming", "true");

  const controller = new AbortController();
  const timeoutMs = method === "sendVideo" ? 120_000 : 45_000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(tgUrl(token, method), { method: "POST", body: form, signal: controller.signal });
    const data = (await res.json()) as { ok: boolean; description?: string };
    if (!data.ok) {
      const errMsg = scrubToken(data.description ?? `HTTP ${res.status}`, token);
      console.warn(`[TG] ${method} failed (${filePath}): ${errMsg}`);
      return { ok: false, error: errMsg, fatal: isFatalTgError(errMsg) };
    }
    return { ok: true };
  } catch (err) {
    const errMsg = scrubToken(err instanceof Error ? err.message : String(err), token);
    console.warn(`[TG] ${method} failed (${filePath}): ${errMsg}`);
    return { ok: false, error: errMsg, fatal: false };
  } finally {
    clearTimeout(timer);
  }
}

export async function sendBundleToTelegram(
  projectDir: string,
  opts?: {
    token?: string;
    chatId?: string;
    force?: boolean;
    skipParts?: BundlePart[];
    queueOnFail?: boolean;
    fromOutbox?: boolean;
  },
): Promise<{ ok: boolean; message: string; queued?: boolean; sentParts?: BundlePart[]; fatal?: boolean }> {
  const cfg = loadTelegramConfig();
  const token = opts?.token ?? cfg?.token ?? "";
  const chatId = opts?.chatId ?? cfg?.chatId ?? "";
  if (!token || !chatId) return { ok: false, message: "Telegram token or chat ID not configured in .env", fatal: true };
  if (!opts?.force && !opts?.fromOutbox && cfg && !cfg.autoSend) {
    return { ok: false, message: "Auto-send disabled (PM_TG_AUTO_SEND=0)", fatal: true };
  }

  const absDir = resolve(ROOT_DIR, projectDir);
  const outDir = join(absDir, "out");
  if (!existsSync(outDir)) return { ok: false, message: `Missing output folder: ${outDir}`, fatal: true };

  // Keep strict FIFO order: if earlier items are already held, queue this behind them instead of jumping ahead.
  if (!opts?.fromOutbox && !opts?.force && opts?.queueOnFail !== false) {
    const pending = readOutbox();
    if (pending.some((it) => it.kind === "bundle" && (!it.projectDir || resolve(ROOT_DIR, it.projectDir) !== absDir))) {
      const titleFallback = absDir.split("/").pop() ?? "story";
      enqueueOutboxBundle(absDir, [], "Queued behind earlier held Telegram item", token);
      return {
        ok: false,
        queued: true,
        sentParts: [],
        message: `Queued "${titleFallback}" behind earlier held Telegram items (strict FIFO order)`,
      };
    }
  }

  const meta = readJson<StoryMetadata>(join(outDir, "metadata.json"));
  const files = readdirSync(outDir);
  const videoName = meta?.file ?? files.find((f) => f.endsWith(".mp4"));
  const srtName = meta?.captions ?? files.find((f) => f.endsWith(".srt"));
  const thumbName = meta?.thumbnail ?? files.find((f) => f.endsWith("_thumb.jpg") || f.endsWith(".jpg"));
  const title = meta?.title ?? absDir.split("/").pop() ?? "story";

  const skip = new Set<BundlePart>(opts?.skipParts ?? []);
  const sent: BundlePart[] = [...skip];
  const newlySent: BundlePart[] = [];
  const transientFailures: string[] = [];

  const attemptFile = async (
    part: BundlePart,
    method: "sendVideo" | "sendPhoto" | "sendDocument",
    field: "video" | "photo" | "document",
    fileName: string | undefined,
    caption: string,
  ) => {
    if (skip.has(part) || !fileName) return;
    const filePath = join(outDir, fileName);
    if (!existsSync(filePath)) return;
    const r = await sendFile(token, chatId, method, field, filePath, caption);
    if (r.ok) {
      sent.push(part);
      newlySent.push(part);
    } else if (!r.fatal) {
      transientFailures.push(`${part}: ${r.error ?? "failed"}`);
    }
  };

  const cap = [`🎬 ${title}`, meta?.duration_sec ? `${meta.duration_sec.toFixed(1)}s` : "", meta?.resolution ?? "", meta?.theme ?? ""]
    .filter(Boolean)
    .join(" · ");
  await attemptFile("video", "sendVideo", "video", videoName, cap);
  await attemptFile("thumbnail", "sendPhoto", "photo", thumbName, `Thumbnail: ${title}`);
  await attemptFile("srt", "sendDocument", "document", srtName, `Subtitles (SRT): ${title}`);

  if (!skip.has("description")) {
    const descParts = [
      `📌 Title:\n${title}`,
      meta?.description ? `📝 Description:\n${meta.description}` : "",
      meta?.tags?.length ? `🏷 Tags:\n${meta.tags.join(", ")}` : "",
      `👶 Made for Kids: ${meta?.madeForKids === false ? "No" : "Yes"}`,
    ].filter(Boolean);
    const okDesc = await sendTelegramMessage(descParts.join("\n\n"), { token, chatId });
    if (okDesc) {
      sent.push("description");
      newlySent.push("description");
    } else {
      transientFailures.push("description: sendMessage failed");
    }
  }

  const shouldQueue = opts?.queueOnFail !== false && !opts?.fromOutbox;
  if (transientFailures.length > 0) {
    const errSummary = transientFailures.join("; ");
    if (shouldQueue) {
      enqueueOutboxBundle(absDir, sent, errSummary, token);
      return {
        ok: false,
        queued: true,
        sentParts: sent,
        message: `Held "${title}" in Telegram outbox (${errSummary}) — will auto-send when back online`,
      };
    }
    return {
      ok: false,
      sentParts: sent,
      message: `Failed remaining parts for "${title}": ${errSummary}`,
    };
  }

  const uniqueSent = Array.from(new Set(sent));
  const summaryParts = newlySent.length > 0 ? newlySent : uniqueSent;
  return {
    ok: uniqueSent.length > 0,
    sentParts: uniqueSent,
    message: summaryParts.length > 0 ? `Sent ${summaryParts.join(", ")} for "${title}"` : "Nothing was sent",
  };
}

let flushingOutbox = false;

export async function flushTelegramOutbox(opts?: { token?: string; chatId?: string; force?: boolean }): Promise<{
  sent: number;
  remaining: number;
}> {
  if (flushingOutbox) return { sent: 0, remaining: readOutbox().length };
  const cfg = loadTelegramConfig();
  const token = opts?.token ?? cfg?.token ?? "";
  const chatId = opts?.chatId ?? cfg?.chatId ?? "";
  if (!token || !chatId) return { sent: 0, remaining: readOutbox().length };

  const items = readOutbox();
  if (items.length === 0) return { sent: 0, remaining: 0 };

  flushingOutbox = true;
  let sentCount = 0;
  try {
    const now = Date.now();
    const keep: OutboxItem[] = [];
    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx]!;
      // Preserve strict FIFO ordering: wait for the head item before sending later ones.
      if (!opts?.force && item.nextRetryAt > now) {
        keep.push(...items.slice(idx));
        break;
      }
      if (item.kind === "message" && item.text) {
        const ok = await sendTelegramMessage(item.text, { token, chatId });
        if (ok) {
          sentCount += 1;
          console.log(`[TG] Outbox delivered message ${item.id}`);
          continue;
        }
        item.attempts += 1;
        item.lastAttemptAt = new Date().toISOString();
        item.nextRetryAt = Date.now() + retryDelayMs(item.attempts);
        keep.push(item, ...items.slice(idx + 1));
        break;
      }
      if (item.kind === "bundle" && item.projectDir) {
        const res = await sendBundleToTelegram(item.projectDir, {
          token,
          chatId,
          fromOutbox: true,
          skipParts: item.sentParts ?? [],
          queueOnFail: false,
        });
        if (res.ok || res.fatal) {
          if (res.ok) {
            sentCount += 1;
            console.log(`[TG] Outbox delivered ${item.id}: ${res.message}`);
          } else {
            console.warn(`[TG] Outbox dropped ${item.id}: ${res.message}`);
          }
          continue;
        }
        item.sentParts = res.sentParts ?? item.sentParts ?? [];
        item.attempts += 1;
        item.lastAttemptAt = new Date().toISOString();
        item.nextRetryAt = Date.now() + retryDelayMs(item.attempts);
        item.lastError = scrubToken(res.message, token).slice(0, 240);
        keep.push(item, ...items.slice(idx + 1));
        console.log(`[TG] Outbox retry scheduled for ${item.id} (attempt ${item.attempts}): ${item.lastError}`);
        break;
      }
      // Drop malformed entry
    }
    writeOutbox(keep);
    return { sent: sentCount, remaining: keep.length };
  } finally {
    flushingOutbox = false;
  }
}

function listStoriesSummary(): Array<{ slug: string; title: string; status: string; pct: number; hasVideo: boolean }> {
  if (!existsSync(STORIES_DIR)) return [];
  return readdirSync(STORIES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && SLUG_RE.test(d.name))
    .map((d) => d.name)
    .sort()
    .reverse()
    .map((slug) => {
      const dir = join(STORIES_DIR, slug);
      const sb = readJson<{ title?: string }>(join(dir, "storyboard.json"));
      const st = readJson<{ status?: string; progressPct?: number }>(join(dir, "state.json"));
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
  "/outbox — Show & retry held Telegram sends",
  "/help — Show this menu",
].join("\n");

async function handleCommand(token: string, chatId: string, text: string): Promise<void> {
  const [rawCmd = "", ...args] = text.trim().split(/\s+/);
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
      await sendTelegramMessage(
        res.ok && data.ok
          ? `⏸ Pause requested for ${data.slug}. Will pause right after the current step finishes.`
          : `Cannot pause: ${data.error ?? "no running job"}`,
        { token, chatId },
      );
    } catch {
      await sendTelegramMessage("Dashboard API (port 3456) is unreachable.", { token, chatId });
    }
    return;
  }
  if (cmd === "/continue" || cmd === "/resume") {
    const slug = arg || listStoriesSummary().find((s) => s.status === "paused" || s.status === "running")?.slug || "";
    if (!slug || !SLUG_RE.test(slug)) {
      await sendTelegramMessage("No paused story found. Usage: /continue <slug>", { token, chatId });
      return;
    }
    try {
      const res = await fetch(`${UI_API}/api/stories/${encodeURIComponent(slug)}/resume`, { method: "POST" });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      await sendTelegramMessage(
        res.ok && data.ok
          ? `▶ Continuing ${slug} from last completed step! I'll send the bundle when done.`
          : `Failed to continue ${slug}: ${data.error ?? "unknown"}`,
        { token, chatId },
      );
    } catch {
      await sendTelegramMessage("Dashboard API (port 3456) is unreachable.", { token, chatId });
    }
    return;
  }
  if (cmd === "/send") {
    const slug = arg || listStoriesSummary().find((s) => s.hasVideo)?.slug || "";
    if (!slug || !SLUG_RE.test(slug) || !existsSync(join(STORIES_DIR, slug))) {
      await sendTelegramMessage("Story not found. Usage: /send <slug>", { token, chatId });
      return;
    }
    await sendTelegramMessage(`📤 Sending bundle for ${slug}...`, { token, chatId });
    const result = await sendBundleToTelegram(join("stories", slug), { token, chatId, force: true });
    await sendTelegramMessage(result.ok ? `✅ ${result.message}` : `⚠️ ${result.message}`, { token, chatId });
    return;
  }
  if (cmd === "/outbox") {
    const items = listTelegramOutbox();
    if (!items.length) {
      await sendTelegramMessage("Outbox is empty — nothing held.", { token, chatId });
      return;
    }
    const lines = items.map((it) => {
      const done = (it.sentParts ?? []).join(", ") || "none";
      return `• ${it.id} (tries: ${it.attempts}, sent: ${done})${it.lastError ? `\n  last: ${it.lastError}` : ""}`;
    });
    await sendTelegramMessage(`Held Telegram items (${items.length}):\n${lines.join("\n")}\n\nRetrying now...`, {
      token,
      chatId,
    });
    const flushed = await flushTelegramOutbox({ token, chatId, force: true });
    await sendTelegramMessage(`Outbox flush done: sent ${flushed.sent}, remaining ${flushed.remaining}.`, {
      token,
      chatId,
    });
    return;
  }
  await sendTelegramMessage("Unknown command. Send /help for available commands.", { token, chatId });
}

export async function runTelegramBot(): Promise<void> {
  const cfg = loadTelegramConfig();
  if (!cfg) {
    console.error("[TG] Missing TELEGRAM_BOT_TOKEN in .env");
    process.exit(1);
  }
  let allowedChatId = cfg.chatId;
  let me: { ok: boolean; result?: { username?: string }; description?: string } = { ok: false };
  while (!me.ok) {
    me = await tgCall<{ username?: string }>(cfg.token, "getMe");
    if (!me.ok) {
      console.warn(`[TG] getMe failed (${scrubToken(me.description ?? "unknown", cfg.token)}); retrying in 10s...`);
      await Bun.sleep(10_000);
    }
  }
  console.log(`[TG] Bot @${me.result?.username ?? "unknown"} online. Authorized chat: ${allowedChatId || "(waiting for first message)"}`);

  if (allowedChatId) {
    await flushTelegramOutbox({ token: cfg.token, chatId: allowedChatId, force: true });
    await sendTelegramMessage("hi — pocket-montage bot is online! Send /help for commands.", {
      token: cfg.token,
      chatId: allowedChatId,
    });
  }

  await tgCall(cfg.token, "setMyCommands", {
    commands: [
      { command: "status", description: "Live render status, RAM, temp & battery" },
      { command: "pause", description: "Pause after current step finishes" },
      { command: "continue", description: "Resume paused story from last done" },
      { command: "stories", description: "List stories & progress" },
      { command: "send", description: "Send video + SRT + thumb + description" },
      { command: "outbox", description: "Show & retry held Telegram sends" },
      { command: "help", description: "Show command help" },
    ],
  });

  let offset = 0;
  while (true) {
    const res = await tgCall<TgUpdate[]>(cfg.token, "getUpdates", { offset, timeout: 25, allowed_updates: ["message", "channel_post"] }, 35000);
    if (!res.ok) {
      await Bun.sleep(4000);
      continue;
    }
    if (allowedChatId && readOutbox().length > 0) {
      await flushTelegramOutbox({ token: cfg.token, chatId: allowedChatId });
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
