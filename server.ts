import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { basename, extname, join, resolve } from "path";
import {
  buildNarrationVisualContext,
  formatVisualPromptForSd,
  loadAutoStorySeeds,
  loadImagePrompts,
  loadPromptDefaults,
  loadViewPrompts,
  selectCastForStory,
  type CameraView,
  type CharacterFraming,
  type CharacterGroup,
} from "./prompts.ts";
import { generateRemoteImage, getWorkerProgress, normalizeWorkerUrl, probeAllWorkers, probeWorker, type SdWorkerConfig } from "./workers.ts";

const PORT = Number(process.env.PM_PORT ?? 3456);
const HOST = process.env.PM_HOST ?? "0.0.0.0";
const ROOT = process.cwd();
const STORIES_DIR = join(ROOT, "stories");
const DEFAULT_CAST_PATH = join(ROOT, "characters", "cast.json");
const UI_PATH = join(ROOT, "ui", "index.html");
const CONFIG_PATH = process.env.PM_CONFIG ?? join(ROOT, "config.json");
const SLUG_RE = /^[a-z0-9][a-z0-9-_]*$/;

interface CastMember {
  id: string;
  name: string;
  group?: CharacterGroup;
  species?: string;
  framing?: CharacterFraming;
  themes?: string[];
  keywords?: string[];
  visual_lock?: string;
  negative_prompt?: string;
  seed_base?: number;
  tone?: string;
  catchphrase?: string;
  voice?: {
    speaker?: string;
    model?: string;
    lengthScale?: number;
    pitch?: number;
  };
}

interface ActiveJob {
  slug: string;
  kind: "render" | "regen-scene";
  pid: number;
  status: "running" | "paused" | "done" | "error" | "stopped";
  stage: string;
  pauseRequested?: boolean;
  progressPct: number;
  message: string;
  startedAtMs: number;
  etaSec?: number;
  workerName?: string;
  proc?: ReturnType<typeof Bun.spawn>;
  abort?: AbortController;
  child?: { pid: number; comm: string; rssMB: number; cpuPct: number } | null;
}

let activeJob: ActiveJob | null = null;
const storyLogs = new Map<string, string[]>();
let prevCpu: { idle: number; total: number } | null = null;

function stripAnsi(line: string): string {
  return line.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
}

function appendLog(slug: string, line: string, replaceLast = false): void {
  const clean = stripAnsi(line).trimEnd();
  if (!clean) return;
  let arr = storyLogs.get(slug);
  if (!arr) {
    arr = [];
    storyLogs.set(slug, arr);
  }
  if (replaceLast && arr.length > 0) {
    arr[arr.length - 1] = clean;
  } else {
    arr.push(clean);
  }
  if (arr.length > 250) arr.splice(0, arr.length - 250);
}

function readJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf-8")) as T;
  } catch {
    return null;
  }
}

function loadCastMap(storyCastPath?: string | null): Record<string, CastMember> {
  const readCast = (p?: string | null): Record<string, CastMember> => {
    if (!p || !existsSync(p)) return {};
    const raw = readJson<{ characters?: Record<string, CastMember> } | Record<string, CastMember>>(p);
    if (!raw || typeof raw !== "object") return {};
    if ("characters" in raw && raw.characters && typeof raw.characters === "object") {
      return raw.characters as Record<string, CastMember>;
    }
    return raw as Record<string, CastMember>;
  };
  const storyCast = readCast(storyCastPath);
  if (Object.keys(storyCast).length > 0) return storyCast;
  return readCast(DEFAULT_CAST_PATH);
}

function dirSize(dir: string): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) total += dirSize(full);
    else if (entry.isFile()) total += statSync(full).size;
  }
  return total;
}

function listFiles(dir: string, extFilter?: string[]): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && (!extFilter || extFilter.includes(extname(e.name).toLowerCase())))
    .map((e) => e.name)
    .sort();
}

function getCpuPct(): number {
  try {
    const line = readFileSync("/proc/stat", "utf-8").split("\n")[0] ?? "";
    const parts = line.trim().split(/\s+/).slice(1).map(Number);
    const idle = (parts[3] ?? 0) + (parts[4] ?? 0);
    const total = parts.reduce((a, b) => a + b, 0);
    if (!prevCpu) {
      prevCpu = { idle, total };
      return 0;
    }
    const dIdle = idle - prevCpu.idle;
    const dTotal = total - prevCpu.total;
    prevCpu = { idle, total };
    if (dTotal <= 0) return 0;
    return Math.round(((dTotal - dIdle) / dTotal) * 100);
  } catch {
    return 0;
  }
}

function getDiskStats(): { diskTotalGB: number; diskUsedGB: number; diskFreeGB: number } {
  try {
    const res = Bun.spawnSync(["df", "-k", ROOT]);
    const lines = res.stdout.toString().trim().split("\n");
    const cols = (lines[1] ?? "").trim().split(/\s+/);
    const totalKB = Number(cols[1] ?? 0);
    const usedKB = Number(cols[2] ?? 0);
    const availKB = Number(cols[3] ?? 0);
    return {
      diskTotalGB: Math.round(totalKB / 1048576),
      diskUsedGB: Math.round(usedKB / 1048576),
      diskFreeGB: Math.round(availKB / 1048576),
    };
  } catch {
    return { diskTotalGB: 0, diskUsedGB: 0, diskFreeGB: 0 };
  }
}

function getProcStats(pid: number): { pid: number; comm: string; rssMB: number; cpuPct: number } | null {
  try {
    const res = Bun.spawnSync(["ps", "-o", "pid=,rss=,pcpu=,comm=", "-p", String(pid)]);
    const line = res.stdout.toString().trim().split("\n").filter(Boolean).pop();
    if (!line) return null;
    const parts = line.trim().split(/\s+/);
    return {
      pid: Number(parts[0] ?? 0),
      rssMB: Math.round(Number(parts[1] ?? 0) / 1024),
      cpuPct: Math.round(Number(parts[2] ?? 0)),
      comm: parts[3] ?? "proc",
    };
  } catch {
    return null;
  }
}

function getActiveChild(parentPid: number): { pid: number; comm: string; rssMB: number; cpuPct: number } | null {
  try {
    const res = Bun.spawnSync(["ps", "-o", "pid=,rss=,pcpu=,comm=", "--ppid", String(parentPid)]);
    const line = res.stdout.toString().trim().split("\n").filter(Boolean).pop();
    if (!line) return null;
    const parts = line.trim().split(/\s+/);
    return {
      pid: Number(parts[0] ?? 0),
      rssMB: Math.round(Number(parts[1] ?? 0) / 1024),
      cpuPct: Math.round(Number(parts[2] ?? 0)),
      comm: parts[3] ?? "proc",
    };
  } catch {
    return null;
  }
}

function getThermalStats(): {
  cpuMaxC: number | null;
  cpuGoldC: number | null;
  cpuSilverC: number | null;
  gpuC: number | null;
  battC: number | null;
  battPct: number | null;
  battStatus: string | null;
  skinC: number | null;
} {
  let cpuGoldC: number | null = null;
  let cpuSilverC: number | null = null;
  let gpuC: number | null = null;
  let battC: number | null = null;
  let battPct: number | null = null;
  let battStatus: string | null = null;
  let skinC: number | null = null;
  let cpuMaxC: number | null = null;
  try {
    const base = "/sys/class/thermal";
    if (!existsSync(base)) return { cpuMaxC, cpuGoldC, cpuSilverC, gpuC, battC, battPct, battStatus, skinC };
    const toC = (raw: string): number | null => {
      const n = Number(raw.trim());
      if (!Number.isFinite(n) || n <= -30000 || n === 0) return null;
      return Math.round((Math.abs(n) > 200 ? n / 1000 : n) * 10) / 10;
    };
    const updateMax = (cur: number | null, v: number | null) =>
      v === null ? cur : cur === null || v > cur ? v : cur;

    for (const name of readdirSync(base)) {
      if (!name.startsWith("thermal_zone")) continue;
      const tPath = join(base, name, "type");
      const vPath = join(base, name, "temp");
      if (!existsSync(tPath) || !existsSync(vPath)) continue;
      const type = readFileSync(tPath, "utf-8").trim().toLowerCase();
      const val = toC(readFileSync(vPath, "utf-8"));
      if (val === null) continue;
      if (type.startsWith("cpu-1-") && (type.endsWith("-usr") || type.endsWith("-step"))) {
        cpuGoldC = updateMax(cpuGoldC, val);
        cpuMaxC = updateMax(cpuMaxC, val);
      } else if (type.startsWith("cpu-0-") && (type.endsWith("-usr") || type.endsWith("-step"))) {
        cpuSilverC = updateMax(cpuSilverC, val);
        cpuMaxC = updateMax(cpuMaxC, val);
      } else if (type.startsWith("cpuss-") && type.endsWith("-usr")) {
        cpuMaxC = updateMax(cpuMaxC, val);
      } else if (type === "gpuss-0-usr" || type === "gpuss-max-step") {
        gpuC = updateMax(gpuC, val);
      } else if (type === "battery") {
        battC = val;
      } else if (type === "quiet-therm-adc") {
        skinC = val;
      }
    }
    if (battC === null && existsSync("/sys/class/power_supply/battery/temp")) {
      const n = Number(readFileSync("/sys/class/power_supply/battery/temp", "utf-8").trim());
      if (Number.isFinite(n) && n > 0) battC = Math.round((n / 10) * 10) / 10;
    }
    if (existsSync("/sys/class/power_supply/battery/capacity")) {
      const n = Number(readFileSync("/sys/class/power_supply/battery/capacity", "utf-8").trim());
      if (Number.isFinite(n) && n >= 0 && n <= 100) battPct = Math.round(n);
    }
    if (existsSync("/sys/class/power_supply/battery/status")) {
      const s = readFileSync("/sys/class/power_supply/battery/status", "utf-8").trim();
      if (s) battStatus = s;
    }
  } catch {
    // ignore unavailable thermal sysfs
  }
  return { cpuMaxC, cpuGoldC, cpuSilverC, gpuC, battC, battPct, battStatus, skinC };
}

function collectMetrics() {
  const mem = readFileSync("/proc/meminfo", "utf-8");
  const grab = (k: string) => {
    const m = mem.match(new RegExp(`^${k}:\\s+(\\d+)\\s+kB`, "m"));
    return m ? Math.round(Number(m[1]) / 1024) : 0;
  };
  const memTotalMB = grab("MemTotal");
  const memAvailMB = grab("MemAvailable");
  const swapTotalMB = grab("SwapTotal");
  const swapFreeMB = grab("SwapFree");
  const loadAvg = readFileSync("/proc/loadavg", "utf-8").trim().split(/\s+/).slice(0, 3).join(" ");
  const cpuCores = navigator.hardwareConcurrency || 8;
  return {
    memTotalMB,
    memAvailMB,
    memUsedMB: Math.max(0, memTotalMB - memAvailMB),
    swapTotalMB,
    swapUsedMB: Math.max(0, swapTotalMB - swapFreeMB),
    cpuPct: getCpuPct(),
    cpuCores,
    loadAvg,
    thermal: getThermalStats(),
    ...getDiskStats(),
  };
}

function syncJobState(): Omit<ActiveJob, "proc" | "abort"> | null {
  if (!activeJob) return null;
  if (activeJob.status === "running") {
    if (activeJob.kind === "render") {
      const pauseFlag = join(STORIES_DIR, activeJob.slug, ".pause");
      activeJob.pauseRequested = existsSync(pauseFlag);
      const st = readJson<{ stage?: string; progressPct?: number; message?: string }>(
        join(STORIES_DIR, activeJob.slug, "state.json"),
      );
      if (st) {
        if (st.stage) activeJob.stage = st.stage;
        if (typeof st.progressPct === "number") activeJob.progressPct = st.progressPct;
        if (st.message) activeJob.message = st.message;
      }
      activeJob.child = getActiveChild(activeJob.pid);
    } else {
      // Remote regen-scene runs async via HTTP — never overwrite from stale state.json
      activeJob.pauseRequested = false;
      activeJob.child = activeJob.abort ? null : getProcStats(activeJob.pid);
    }
  }
  const { proc: _p, abort: _a, ...pub } = activeJob;
  return pub;
}

function summarizeStory(slug: string) {
  const dir = join(STORIES_DIR, slug);
  const sb = readJson<{ title?: string; resolution?: string; theme?: string; fps?: number; scenes?: unknown[] }>(
    join(dir, "storyboard.json"),
  );
  const st = readJson<{
    status?: string;
    progressPct?: number;
    stage?: string;
    message?: string;
    startedAt?: string;
    updatedAt?: string;
    elapsedSec?: number;
    etaSec?: number;
  }>(join(dir, "state.json"));
  const outputs = listFiles(join(dir, "out"), [".mp4"]);
  const hasVideo = outputs.length > 0;
  const sceneCount = Array.isArray(sb?.scenes) ? sb!.scenes.length : 0;
  const doneImages = listFiles(join(dir, "scenes"), [".png", ".jpg", ".webp"]).filter((f) => /^scene_\d+\./.test(f)).length;
  const doneAudio = listFiles(join(dir, "audio"), [".wav", ".mp3"]).filter((f) => /^scene_\d+\./.test(f)).length;
  const doneClips = listFiles(join(dir, "scenes"), [".mp4"]).filter((f) => /^clip_\d+\./.test(f)).length;

  let status = st?.status ?? (hasVideo ? "done" : "draft");
  let stage = st?.stage ?? (hasVideo ? "done" : "draft");
  let progressPct = typeof st?.progressPct === "number" ? st.progressPct : hasVideo ? 100 : 0;

  if (activeJob?.status === "running" && activeJob.slug === slug) {
    status = "running";
    stage = activeJob.stage;
    progressPct = activeJob.progressPct;
  } else if (status === "running") {
    status = "paused";
  }

  let elapsedSec: number | null = typeof st?.elapsedSec === "number" ? Math.round(st.elapsedSec) : null;
  if (elapsedSec === null && st?.startedAt && st?.updatedAt) {
    const span = (Date.parse(st.updatedAt) - Date.parse(st.startedAt)) / 1000;
    if (Number.isFinite(span) && span >= 0) elapsedSec = Math.round(span);
  }
  if (status === "running" && activeJob?.slug === slug && activeJob.startedAtMs > 0) {
    const liveRunSec = Math.max(0, Math.round((Date.now() - activeJob.startedAtMs) / 1000));
    elapsedSec = Math.max(elapsedSec ?? 0, liveRunSec);
  }

  let etaSec: number | null = null;
  if (status === "done") {
    etaSec = 0;
  } else if (typeof st?.etaSec === "number" && st.etaSec >= 0) {
    etaSec = Math.round(st.etaSec);
  } else if (sceneCount > 0) {
    const remImgs = Math.max(0, sceneCount - doneImages);
    const remAudio = Math.max(0, sceneCount - doneAudio);
    const remClips = Math.max(0, sceneCount - doneClips);
    etaSec = remImgs * 425 + remAudio * 2 + remClips * 6 + 15;
  }

  return {
    slug,
    title: sb?.title ?? slug,
    resolution: sb?.resolution ?? "1080x1920",
    theme: sb?.theme ?? "default",
    fps: sb?.fps ?? 30,
    sceneCount,
    doneImages,
    doneAudio,
    doneClips,
    status,
    progressPct,
    stage,
    hasVideo,
    elapsedSec,
    etaSec,
    startedAt: st?.startedAt ?? null,
    updatedAt: st?.updatedAt ?? null,
    totalBytes: dirSize(dir),
  };
}

function detailStory(slug: string) {
  const dir = join(STORIES_DIR, slug);
  const sb = readJson<Record<string, unknown>>(join(dir, "storyboard.json"));
  const st = readJson<Record<string, unknown>>(join(dir, "state.json"));
  const castObj = loadCastMap(join(dir, "cast.json"));
  const cast = Object.values(castObj);
  const outDir = join(dir, "out");
  const outputs = listFiles(outDir).map((name) => {
    const s = statSync(join(outDir, name));
    return { name, size: s.size, mtimeMs: Math.round(s.mtimeMs) };
  });
  const metadata = readJson<Record<string, unknown>>(join(outDir, "metadata.json"));
  return {
    ...summarizeStory(slug),
    storyboard: sb,
    state: st,
    cast,
    outputs,
    metadata,
    sceneImages: listFiles(join(dir, "scenes"), [".png", ".jpg", ".webp"]),
    candidates: listFiles(join(dir, "scenes", "candidates"), [".png", ".jpg", ".webp"]),
    audioFiles: listFiles(join(dir, "audio"), [".wav", ".mp3"]),
    logs: storyLogs.get(slug) ?? [],
  };
}

function mimeFor(path: string): string {
  switch (extname(path).toLowerCase()) {
    case ".mp4": return "video/mp4";
    case ".png": return "image/png";
    case ".jpg":
    case ".jpeg": return "image/jpeg";
    case ".webp": return "image/webp";
    case ".wav": return "audio/wav";
    case ".mp3": return "audio/mpeg";
    case ".json": return "application/json";
    case ".srt": return "text/plain; charset=utf-8";
    default: return "application/octet-stream";
  }
}

function serveFileWithRange(req: Request, target: string, download = false): Response {
  const file = Bun.file(target);
  const total = file.size;
  const headers: Record<string, string> = {
    "Content-Type": mimeFor(target),
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-cache",
  };
  if (download) {
    headers["Content-Disposition"] = `attachment; filename="${basename(target)}"`;
  }

  const range = req.headers.get("range");
  if (range) {
    const m = range.match(/^bytes=(\d*)-(\d*)$/);
    if (m) {
      const start = m[1] ? Number(m[1]) : 0;
      const end = m[2] ? Math.min(total - 1, Number(m[2])) : total - 1;
      if (start <= end && start < total) {
        headers["Content-Range"] = `bytes ${start}-${end}/${total}`;
        headers["Content-Length"] = String(end - start + 1);
        return new Response(file.slice(start, end + 1), { status: 206, headers });
      }
    }
  }

  headers["Content-Length"] = String(total);
  return new Response(file, { status: 200, headers });
}

function serveStoryFile(req: Request, slug: string, relPath: string): Response {
  const baseDir = resolve(STORIES_DIR, slug);
  const target = resolve(baseDir, relPath);
  if (!target.startsWith(baseDir + "/") || !existsSync(target) || !statSync(target).isFile()) {
    return new Response("Not found", { status: 404 });
  }
  const url = new URL(req.url);
  const download = url.searchParams.get("download") === "1";

  if (!download && url.searchParams.get("vtt") === "1" && extname(target).toLowerCase() === ".srt") {
    const srt = readFileSync(target, "utf-8").replace(/\r\n/g, "\n");
    const vtt = "WEBVTT\n\n" + srt.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2");
    return new Response(vtt, {
      status: 200,
      headers: {
        "Content-Type": "text/vtt; charset=utf-8",
        "Cache-Control": "no-cache",
      },
    });
  }

  return serveFileWithRange(req, target, download);
}

const LOCAL_VOICE_SAMPLES_DIR = join(ROOT, "local", "voice-samples");
const SDCARD_VOICE_SAMPLES_DIR = "/mnt/sdcard/Movies/pocket-montage/voice-samples";
let voicePreviewBusy = false;

function listAudioDir(dir: string, urlPrefix: string): Array<{ name: string; sizeBytes: number; mtimeMs: number; url: string }> {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /\.(wav|mp3|ogg|m4a)$/i.test(f) && !f.startsWith("_raw"))
    .sort()
    .map((name) => {
      const full = join(dir, name);
      const st = statSync(full);
      return { name, sizeBytes: st.size, mtimeMs: Math.round(st.mtimeMs), url: `${urlPrefix}/${encodeURIComponent(name)}?v=${Math.round(st.mtimeMs)}` };
    });
}

function listModelDir(dir: string): Array<{ name: string; sizeBytes: number }> {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => !f.startsWith(".") && statSync(join(dir, f)).isFile())
    .sort()
    .map((name) => ({ name, sizeBytes: statSync(join(dir, name)).size }));
}

function pipeLines(stream: ReadableStream<Uint8Array> | null, slug: string): void {
  if (!stream) return;
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let overwriteNext = false;
  (async () => {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      while (true) {
        const nl = buf.indexOf("\n");
        const cr = buf.indexOf("\r");
        if (nl === -1 && cr === -1) break;
        if (cr !== -1 && (nl === -1 || cr < nl)) {
          const part = buf.slice(0, cr);
          buf = buf.slice(buf[cr + 1] === "\n" ? cr + 2 : cr + 1);
          const isCRLF = nl === cr + 1;
          if (part) {
            appendLog(slug, part, overwriteNext);
            if (activeJob?.slug === slug && activeJob.kind === "regen-scene") {
              const stepMatch = part.match(/(\d+)\s*\/\s*(\d+)/);
              if (stepMatch && !part.includes("tensors")) {
                const cur = Number(stepMatch[1]);
                const tot = Number(stepMatch[2]);
                if (tot > 0 && cur <= tot) {
                  activeJob.progressPct = Math.min(95, Math.round(15 + (cur / tot) * 80));
                }
              }
            }
          }
          overwriteNext = !isCRLF;
        } else {
          const part = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (part) appendLog(slug, part, overwriteNext);
          overwriteNext = false;
        }
      }
    }
    if (buf) appendLog(slug, buf, overwriteNext);
  })().catch(() => {});
}

function resolveSceneImageSize(
  resolution: string | undefined,
  motion: string | undefined,
  fallbackW: number,
  fallbackH: number,
): { width: number; height: number } {
  const m = (resolution ?? "").match(/^(\d+)x(\d+)$/);
  if (!m) return { width: fallbackW, height: fallbackH };
  const vidW = Number(m[1]);
  const vidH = Number(m[2]);
  const isPan = motion === "pan_left" || motion === "pan_right";
  if (vidH > vidW) return isPan ? { width: 448, height: 640 } : { width: 384, height: 640 };
  if (vidW > vidH) return isPan ? { width: 704, height: 384 } : { width: 640, height: 384 };
  return { width: fallbackW, height: fallbackH };
}

function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/['’]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "new-story"
  );
}

function nextStoryNumber(): string {
  const existing = readdirSync(STORIES_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => Number((e.name.match(/^(\d+)-/) ?? [])[1] ?? 0));
  const max = existing.length ? Math.max(...existing) : 0;
  return String(max + 1).padStart(3, "0");
}

function createStoryScaffold(opts: {
  slug: string;
  title: string;
  resolution: string;
  theme: string;
  fps: number;
  idea?: string;
  characterId?: string;
  characterGroup?: string;
}): string {
  const dir = join(STORIES_DIR, opts.slug);
  mkdirSync(join(dir, "scenes", "candidates"), { recursive: true });
  mkdirSync(join(dir, "audio"), { recursive: true });
  mkdirSync(join(dir, "out"), { recursive: true });

  const allCast = loadCastMap();
  const chosenChar = opts.characterId ? allCast[opts.characterId.toLowerCase()] : undefined;
  const effectiveGroup = chosenChar?.group ?? opts.characterGroup;
  const selected = selectCastForStory(allCast, opts.idea ?? opts.title, opts.theme, { group: effectiveGroup, maxCount: 6 });
  const storyCast = chosenChar
    ? { [chosenChar.id]: chosenChar }
    : Object.fromEntries(selected.members.map((m) => [m.id, m]));
  const isScenicGroup = (chosenChar?.framing ?? selected.members[0]?.framing) === "scenic_object";
  const isPortraitGroup = (chosenChar?.framing ?? selected.members[0]?.framing) === "storybook_portrait";
  const styleDesc = isPortraitGroup
    ? "Storybook friends illustration (2 boys, 2 girls — multi-character scenes allowed)"
    : isScenicGroup
      ? "Storybook scenic object (no hoodies, natural lighting)"
      : "Face-hidden animal storybook (back view, top-down overhead, side profile with hoodie, over-the-shoulder)";

  writeFileSync(
    join(dir, "brief.md"),
    `# ${opts.title}\n\n- Format: ${opts.resolution}\n- Theme: ${opts.theme}\n- Character group: ${effectiveGroup ?? selected.group}\n- Visual Style: ${styleDesc}\n- Story idea: ${opts.idea ?? ""}\n`,
  );
  writeFileSync(join(dir, "cast.json"), JSON.stringify({ characters: storyCast }, null, 2) + "\n");

  const lead = chosenChar?.id ?? selected.members[0]?.id ?? Object.keys(allCast)[0];
  const defaults = loadPromptDefaults();
  writeFileSync(
    join(dir, "storyboard.json"),
    JSON.stringify(
      {
        title: opts.title,
        resolution: opts.resolution,
        fps: opts.fps,
        theme: opts.theme,
        attributes: {
          art_style: defaults.attributes.art_style,
          palette: defaults.attributes.palette,
          setting: defaults.attributes.setting,
          outfit: chosenChar?.visual_lock ?? selected.members[0]?.visual_lock ?? defaults.attributes.outfit,
        },
        scenes: [
          {
            id: 1,
            speaker: defaults.starterScene.speaker,
            ...(lead ? { characters: [lead] } : {}),
            view: isScenicGroup || isPortraitGroup ? "scenic" : defaults.starterScene.view,
            narration: defaults.starterScene.narration,
            visual_prompt: defaults.starterScene.visual_prompt,
            motion: defaults.starterScene.motion,
            duration_sec: defaults.starterScene.duration_sec,
          },
        ],
      },
      null,
      2,
    ) + "\n",
  );
  return dir;
}

function launchRenderJob(slug: string, body: {
  candidates?: number;
  candidatesOnly?: boolean;
  regenImages?: boolean;
  mergeOnly?: boolean;
  theme?: string;
  group?: string;
  prompt?: string;
  resolution?: string;
  scenes?: number;
}): number {
  const args = ["bun", "run", "render.ts", "--project", join("stories", slug)];
  if (body.mergeOnly) args.push("--merge-only");
  if (body.prompt && body.prompt.trim()) args.push("--prompt", body.prompt.trim());
  if (body.resolution) args.push("--resolution", body.resolution);
  if (body.scenes && Number.isFinite(body.scenes)) args.push("--scenes", String(Math.max(10, Math.min(30, Math.round(body.scenes)))));
  if (body.candidates && body.candidates >= 1) args.push("--candidates", String(Math.min(4, Math.max(1, body.candidates))));
  if (body.candidatesOnly) args.push("--candidates-only");
  if (body.regenImages) args.push("--regen-images");
  if (body.theme) args.push("--theme", body.theme);
  if (body.group && ["animals", "weather", "fruits", "friends"].includes(body.group)) args.push("--group", body.group);

  const pauseFile = join(STORIES_DIR, slug, ".pause");
  if (existsSync(pauseFile)) rmSync(pauseFile, { force: true });

  storyLogs.set(slug, [`$ ${args.join(" ")}`]);
  const proc = Bun.spawn(args, { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  activeJob = {
    slug,
    kind: "render",
    pid: proc.pid,
    status: "running",
    stage: "preflight",
    pauseRequested: false,
    progressPct: 0,
    message: "Launching render.ts...",
    startedAtMs: Date.now(),
    proc,
    child: null,
  };
  pipeLines(proc.stdout, slug);
  pipeLines(proc.stderr, slug);
  proc.exited.then((code) => {
    if (!activeJob || activeJob.pid !== proc.pid) return;
    const st = readJson<{ status?: string; stage?: string; progressPct?: number; message?: string }>(
      join(STORIES_DIR, slug, "state.json"),
    );
    if (activeJob.status === "running") {
      if (code === 0 && st?.status === "paused") {
        activeJob.status = "paused";
        activeJob.stage = "paused";
        activeJob.pauseRequested = false;
        activeJob.progressPct = typeof st.progressPct === "number" ? st.progressPct : activeJob.progressPct;
        activeJob.message = st.message ?? "Paused — click Continue to resume";
      } else {
        activeJob.status = code === 0 ? "done" : "error";
        activeJob.pauseRequested = false;
        activeJob.progressPct = code === 0 ? 100 : activeJob.progressPct;
        activeJob.message = code === 0 ? "Finished" : `Exited with code ${code}`;
      }
    }
    activeJob.child = null;
    activeJob.proc = undefined;
    appendLog(slug, `[UI] Process exited with code ${code}`);
  });
  return proc.pid;
}

function restorePausedJob(): void {
  if (activeJob || !existsSync(STORIES_DIR)) return;
  const candidates: Array<{
    slug: string;
    updatedMs: number;
    st: { status?: string; stage?: string; progressPct?: number; message?: string; startedAt?: string; updatedAt?: string };
  }> = [];
  for (const entry of readdirSync(STORIES_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory() || !SLUG_RE.test(entry.name)) continue;
    const statePath = join(STORIES_DIR, entry.name, "state.json");
    const st = readJson<{ status?: string; stage?: string; progressPct?: number; message?: string; startedAt?: string; updatedAt?: string }>(statePath);
    if (!st || (st.status !== "paused" && st.status !== "running")) continue;
    const parsed = st.updatedAt ? Date.parse(st.updatedAt) : NaN;
    const updatedMs = Number.isFinite(parsed) ? parsed : statSync(statePath).mtimeMs;
    candidates.push({ slug: entry.name, updatedMs, st });
  }
  candidates.sort((a, b) => b.updatedMs - a.updatedMs);
  const latest = candidates[0];
  if (!latest) return;
  const { slug, st } = latest;
  const interrupted = st.status === "running";
  activeJob = {
    slug,
    kind: "render",
    pid: 0,
    status: "paused",
    stage: st.stage ?? "paused",
    pauseRequested: false,
    progressPct: typeof st.progressPct === "number" ? st.progressPct : 0,
    message: interrupted
      ? `Interrupted (${st.message ?? st.stage ?? "mid-render"}) — click Continue to resume`
      : (st.message ?? "Paused — click Continue to resume"),
    startedAtMs: st.startedAt ? Date.parse(st.startedAt) || Date.now() : Date.now(),
    child: null,
  };
}

mkdirSync(STORIES_DIR, { recursive: true });
mkdirSync(join(ROOT, "characters"), { recursive: true });
restorePausedJob();

const server = Bun.serve({
  hostname: HOST,
  port: PORT,
  idleTimeout: 120,
  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname;

    // Dashboard UI
    if (req.method === "GET" && (path === "/" || path === "/index.html")) {
      return new Response(Bun.file(UI_PATH), {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" },
      });
    }

    // Logo & favicon
    if ((req.method === "GET" || req.method === "HEAD") && (path === "/assets/logo.png" || path === "/favicon.ico" || path === "/favicon.png")) {
      const logoPath = join(ROOT, "assets", "logo.png");
      if (existsSync(logoPath)) {
        return new Response(Bun.file(logoPath), {
          headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" },
        });
      }
      return new Response("Not found", { status: 404 });
    }

    // Live SSE stream (resources + job status + logs)
    if (req.method === "GET" && path === "/api/stream") {
      const encoder = new TextEncoder();
      let timer: ReturnType<typeof setInterval> | null = null;
      const stream = new ReadableStream({
        start(controller) {
          const push = () => {
            try {
              const job = syncJobState();
              const logs = job ? storyLogs.get(job.slug) ?? [] : undefined;
              const payload = JSON.stringify({ metrics: collectMetrics(), job, logs });
              controller.enqueue(encoder.encode(`data: ${payload}\n\n`));
            } catch {
              // ignore closed stream
            }
          };
          push();
          timer = setInterval(push, 1500);
        },
        cancel() {
          if (timer) clearInterval(timer);
        },
      });
      return new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        },
      });
    }

    // Snapshot metrics API
    if (req.method === "GET" && path === "/api/metrics") {
      return Response.json({ metrics: collectMetrics(), job: syncJobState() });
    }

    // Reusable animated animal characters API
    if (req.method === "GET" && path === "/api/characters") {
      return Response.json({ characters: Object.values(loadCastMap()) });
    }

    // Project resources explorer API (voices, samples, BGM, SFX, themes, prompts, models)
    if (req.method === "GET" && path === "/api/resources") {
      const cfg = readJson<{
        bins?: { piper?: string };
        tts?: { defaultVoice?: string; voices?: Record<string, { model: string; lengthScale: number; pitch?: number }> };
        themes?: Record<string, { bgm?: string; bgmVolume?: number; saturation?: number; contrast?: number; brightness?: number }>;
        video?: Record<string, unknown>;
      }>(CONFIG_PATH) ?? {};

      const voices = Object.entries(cfg.tts?.voices ?? {}).map(([name, v]) => {
        const modelAbs = resolve(ROOT, v.model);
        const exists = existsSync(modelAbs);
        return {
          name,
          isDefault: name === cfg.tts?.defaultVoice,
          model: v.model,
          modelFile: basename(v.model),
          exists,
          sizeBytes: exists ? statSync(modelAbs).size : 0,
          lengthScale: v.lengthScale,
          pitch: v.pitch ?? 1.0,
          effectivePitch: Number(Math.max(0.88, Math.min(1.18, v.pitch ?? 1.0)).toFixed(2)),
        };
      });

      const sampleMap = new Map<string, { name: string; sizeBytes: number; mtimeMs: number; url: string }>();
      for (const s of listAudioDir(SDCARD_VOICE_SAMPLES_DIR, "/api/resources/file/sample")) sampleMap.set(s.name, s);
      for (const s of listAudioDir(LOCAL_VOICE_SAMPLES_DIR, "/api/resources/file/sample")) sampleMap.set(s.name, s);
      const samples = Array.from(sampleMap.values()).sort((a, b) => a.name.localeCompare(b.name));

      const bgm = listAudioDir(join(ROOT, "assets", "bgm"), "/api/resources/file/bgm");
      const sfx = listAudioDir(join(ROOT, "assets", "sfx"), "/api/resources/file/sfx");

      const themes = Object.entries(cfg.themes ?? {}).map(([name, t]) => ({
        name,
        bgm: t.bgm ? basename(t.bgm) : null,
        bgmUrl: t.bgm ? `/api/resources/file/bgm/${encodeURIComponent(basename(t.bgm))}` : null,
        bgmVolume: t.bgmVolume ?? null,
        saturation: t.saturation ?? null,
        contrast: t.contrast ?? null,
        brightness: t.brightness ?? 0,
      }));

      const promptRelPaths = [
        "prompts/image/style.txt",
        "prompts/image/defaults.json",
        "prompts/image/views.json",
        "prompts/storyboard.txt",
      ];
      const prompts = promptRelPaths
        .filter((rel) => existsSync(join(ROOT, rel)))
        .map((rel) => {
          const content = readFileSync(join(ROOT, rel), "utf-8");
          return { path: rel, sizeBytes: Buffer.byteLength(content, "utf-8"), content };
        });

      const models = {
        tts: listModelDir(join(ROOT, "models", "tts")),
        llm: listModelDir(join(ROOT, "models", "llm")),
        img: listModelDir(join(ROOT, "models", "img")),
      };

      return Response.json({
        voices,
        samples,
        bgm,
        sfx,
        themes,
        prompts,
        models,
        videoConfig: cfg.video ?? {},
      });
    }

    if ((req.method === "GET" || req.method === "HEAD") && path.startsWith("/api/resources/file/")) {
      const m = path.match(/^\/api\/resources\/file\/(bgm|sfx|sample)\/([^/]+)$/);
      if (!m) return new Response("Not found", { status: 404 });
      const kind = m[1]!;
      const fileName = decodeURIComponent(m[2]!);
      if (fileName.includes("/") || fileName.includes("\\") || fileName.includes("..") || !/\.(wav|mp3|ogg|m4a)$/i.test(fileName)) {
        return new Response("Invalid file", { status: 400 });
      }
      let target = "";
      if (kind === "bgm") {
        target = resolve(ROOT, "assets", "bgm", fileName);
      } else if (kind === "sfx") {
        target = resolve(ROOT, "assets", "sfx", fileName);
      } else {
        const localCandidate = resolve(LOCAL_VOICE_SAMPLES_DIR, fileName);
        const sdCandidate = resolve(SDCARD_VOICE_SAMPLES_DIR, fileName);
        target = existsSync(localCandidate) ? localCandidate : sdCandidate;
      }
      if (!existsSync(target) || !statSync(target).isFile()) {
        return new Response("Not found", { status: 404 });
      }
      return serveFileWithRange(req, target, new URL(req.url).searchParams.get("download") === "1");
    }

    if (req.method === "POST" && path === "/api/resources/preview-voice") {
      if (activeJob?.status === "running" && activeJob.kind === "render") {
        return Response.json({ error: "Cannot preview voice while a render job is running (sequential inference)." }, { status: 409 });
      }
      if (voicePreviewBusy) {
        return Response.json({ error: "Another voice preview is generating, please wait a second." }, { status: 409 });
      }
      const body = (await req.json().catch(() => ({}))) as { voice?: string; text?: string };
      const voiceName = String(body.voice ?? "").trim();
      const cfg = readJson<{
        bins?: { piper?: string };
        tts?: { voices?: Record<string, { model: string; lengthScale: number; pitch?: number }> };
      }>(CONFIG_PATH);
      const voiceCfg = cfg?.tts?.voices?.[voiceName];
      if (!voiceCfg) {
        return Response.json({ error: `Unknown voice preset: ${voiceName}` }, { status: 404 });
      }
      const modelAbs = resolve(ROOT, voiceCfg.model);
      const piperBin = resolve(ROOT, cfg?.bins?.piper ?? "./bin/piper/piper");
      if (!existsSync(modelAbs) || !existsSync(piperBin)) {
        return Response.json({ error: `Voice model or piper binary missing for ${voiceName}` }, { status: 404 });
      }
      const sampleText = (typeof body.text === "string" && body.text.trim()
        ? body.text.trim().slice(0, 220)
        : "Once upon a cozy evening, tiny snowflakes twinkled softly over the sleepy village hill.");

      voicePreviewBusy = true;
      try {
        mkdirSync(LOCAL_VOICE_SAMPLES_DIR, { recursive: true });
        const safeName = voiceName.replace(/[^a-z0-9_-]/gi, "_");
        const rawWav = join(LOCAL_VOICE_SAMPLES_DIR, `_raw_${safeName}.wav`);
        const outFile = `preview_${safeName}.wav`;
        const outWav = join(LOCAL_VOICE_SAMPLES_DIR, outFile);

        const piper = Bun.spawnSync(
          [piperBin, "--model", modelAbs, "--length_scale", String(voiceCfg.lengthScale), "--output_file", rawWav],
          { cwd: ROOT, stdin: new TextEncoder().encode(sampleText + "\n") },
        );
        if (piper.exitCode !== 0) {
          return Response.json({ error: `piper failed: ${piper.stderr.toString().slice(0, 200)}` }, { status: 500 });
        }

        const pitch = Math.max(0.88, Math.min(1.18, voiceCfg.pitch ?? 1.0));
        const needsPitch = Math.abs(pitch - 1.0) > 0.01;
        const formant = pitch > 1.0 ? "shifted" : "preserved";
        const filter = needsPitch
          ? `volume=0.88,rubberband=pitch=${pitch.toFixed(3)}:formant=${formant},highpass=f=85,treble=g=2.5:f=3200,alimiter=limit=0.92,aresample=44100`
          : `volume=0.88,highpass=f=85,treble=g=2.5:f=3200,alimiter=limit=0.92,aresample=44100`;

        const ff = Bun.spawnSync(["ffmpeg", "-y", "-i", rawWav, "-af", filter, "-ac", "1", outWav], { cwd: ROOT });
        if (existsSync(rawWav)) rmSync(rawWav, { force: true });
        if (ff.exitCode !== 0) {
          return Response.json({ error: `ffmpeg polish failed: ${ff.stderr.toString().slice(0, 200)}` }, { status: 500 });
        }
        return Response.json({
          ok: true,
          voice: voiceName,
          url: `/api/resources/file/sample/${encodeURIComponent(outFile)}?v=${Date.now()}`,
          lengthScale: voiceCfg.lengthScale,
          pitch,
        });
      } finally {
        voicePreviewBusy = false;
      }
    }

    // Remote SD workers API (list + live health probe)
    if (req.method === "GET" && path === "/api/workers") {
      const cfg = readJson<{ image?: { workers?: SdWorkerConfig[]; useLocalFallback?: boolean } }>(CONFIG_PATH) ?? {};
      const workers = Array.isArray(cfg.image?.workers) ? cfg.image!.workers : [];
      const useLocalFallback = cfg.image?.useLocalFallback !== false;
      const shouldProbe = url.searchParams.get("probe") !== "0";
      const statuses = shouldProbe && workers.length > 0 ? await probeAllWorkers(workers, 2500) : [];
      return Response.json({
        workers,
        useLocalFallback,
        statuses,
      });
    }

    if (req.method === "POST" && path === "/api/workers/probe") {
      const body = (await req.json().catch(() => ({}))) as { url?: string; name?: string };
      if (body.url?.trim()) {
        const st = await probeWorker({ id: "probe", name: body.name?.trim() || "Worker", url: body.url.trim(), enabled: true }, 2500);
        return Response.json({ status: st });
      }
      const cfg = readJson<{ image?: { workers?: SdWorkerConfig[] } }>(CONFIG_PATH) ?? {};
      const workers = Array.isArray(cfg.image?.workers) ? cfg.image!.workers : [];
      const statuses = await probeAllWorkers(workers, 2500);
      return Response.json({ statuses });
    }

    if (req.method === "POST" && path === "/api/workers") {
      const body = (await req.json().catch(() => ({}))) as {
        workers?: Array<Partial<SdWorkerConfig>>;
        useLocalFallback?: boolean;
      };
      if (!Array.isArray(body.workers)) {
        return Response.json({ error: "workers array is required" }, { status: 400 });
      }
      const existingCfg = readJson<{ image?: { workers?: SdWorkerConfig[] } }>(CONFIG_PATH) ?? {};
      const existingById = new Map((existingCfg.image?.workers ?? []).map((w) => [w.id, w]));
      const cleaned: SdWorkerConfig[] = [];
      const seenIds = new Set<string>();
      for (let i = 0; i < body.workers.length; i++) {
        const raw = body.workers[i]!;
        let normUrl: string;
        try {
          normUrl = normalizeWorkerUrl(String(raw.url ?? ""));
        } catch (err) {
          return Response.json({ error: `Invalid URL at row ${i + 1}: ${err instanceof Error ? err.message : String(err)}` }, { status: 400 });
        }
        if (!normUrl) continue;
        const name = String(raw.name ?? "").trim() || `Worker ${i + 1}`;
        let id = String(raw.id ?? "").trim().toLowerCase().replace(/[^a-z0-9-_]+/g, "-") || name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || `worker-${i + 1}`;
        const prev = existingById.get(id);
        while (seenIds.has(id)) id = `${id}-${i + 1}`;
        seenIds.add(id);
        cleaned.push({
          ...(prev ?? {}),
          ...raw,
          id,
          name,
          url: normUrl,
          enabled: raw.enabled !== false,
        });
      }

      const cfg = readJson<Record<string, unknown>>(CONFIG_PATH) ?? {};
      const imageCfg = (cfg.image && typeof cfg.image === "object" ? cfg.image : {}) as Record<string, unknown>;
      imageCfg.workers = cleaned;
      if (typeof body.useLocalFallback === "boolean") {
        imageCfg.useLocalFallback = body.useLocalFallback;
      }
      cfg.image = imageCfg;
      writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n");

      const statuses = cleaned.length > 0 ? await probeAllWorkers(cleaned, 2500) : [];
      return Response.json({
        ok: true,
        workers: cleaned,
        useLocalFallback: imageCfg.useLocalFallback !== false,
        statuses,
      });
    }

    if (req.method === "POST" && path === "/api/characters") {
      const body = (await req.json().catch(() => ({}))) as Partial<CastMember>;
      const id = slugify(body.id || body.name || "").replace(/-/g, "_");
      const name = (body.name ?? "").trim();
      if (!id || !name || !body.visual_lock?.trim()) {
        return Response.json({ error: "Name and visual_lock are required" }, { status: 400 });
      }
      const existing = readJson<{ characters?: Record<string, CastMember> }>(DEFAULT_CAST_PATH) ?? { characters: {} };
      const characters = existing.characters ?? {};
      characters[id] = {
        id,
        name,
        species: body.species?.trim() || "woodland animal",
        visual_lock: body.visual_lock.trim(),
        negative_prompt: body.negative_prompt?.trim() || loadViewPrompts().faceHiddenNegative,
        seed_base: Number.isInteger(body.seed_base) ? Number(body.seed_base) : 7600 + Object.keys(characters).length * 100,
        tone: body.tone?.trim() || "warm, cozy, friendly",
        catchphrase: body.catchphrase?.trim() || "",
        voice: {
          speaker: body.voice?.speaker || "boy_2",
          lengthScale: body.voice?.lengthScale ?? 1.0,
          pitch: body.voice?.pitch ?? 1.15,
        },
      };
      writeFileSync(DEFAULT_CAST_PATH, JSON.stringify({ characters }, null, 2) + "\n");
      return Response.json({ ok: true, character: characters[id] }, { status: 201 });
    }

    // List stories
    if (req.method === "GET" && path === "/api/stories") {
      const cfg = readJson<{ themes?: Record<string, unknown> }>(CONFIG_PATH);
      const slugs = readdirSync(STORIES_DIR, { withFileTypes: true })
        .filter((e) => e.isDirectory() && SLUG_RE.test(e.name))
        .map((e) => e.name)
        .sort()
        .reverse();
      return Response.json({
        stories: slugs.map(summarizeStory),
        themes: Object.keys(cfg?.themes ?? { forest: {} }),
        characters: Object.values(loadCastMap()),
        job: syncJobState(),
      });
    }

    // One-click Auto-Create & Start Making Video
    if (req.method === "POST" && path === "/api/stories/auto") {
      if (activeJob?.status === "running") {
        return Response.json({ error: `Already running ${activeJob.slug}` }, { status: 409 });
      }
      const body = (await req.json().catch(() => ({}))) as {
        prompt?: string;
        resolution?: string;
        theme?: string;
        scenes?: number;
        characterId?: string;
        characterGroup?: string;
        candidates?: number;
      };
      const allCast = Object.values(loadCastMap());
      const castMap = loadCastMap();
      const explicitChar = body.characterId
        ? allCast.find((c) => c.id.toLowerCase() === body.characterId!.toLowerCase())
        : undefined;
      const reqGroup =
        body.characterGroup && ["animals", "weather", "fruits", "friends"].includes(body.characterGroup)
          ? body.characterGroup
          : explicitChar?.group;
      const allSeeds = loadAutoStorySeeds();
      const matchingSeeds = reqGroup ? allSeeds.filter((s) => (s.group ?? "animals") === reqGroup) : allSeeds;
      const seedPool = matchingSeeds.length > 0 ? matchingSeeds : allSeeds;
      const seed = seedPool[Math.floor(Math.random() * seedPool.length)] ?? {
        title: "A Cozy Forest Walk",
        theme: "peaceful",
        group: "animals" as CharacterGroup,
        idea: "Follows {name} along a quiet sunlit forest trail.",
      };
      const hasCustomPrompt = Boolean(body.prompt?.trim());
      const selected = selectCastForStory(castMap, hasCustomPrompt ? body.prompt!.trim() : seed.idea, (body.theme ?? seed.theme).trim(), {
        group: reqGroup ?? (hasCustomPrompt ? undefined : seed.group),
      });
      const pickedChar = explicitChar ?? selected.members[0] ?? allCast[Math.floor(Math.random() * allCast.length)];
      const charName = pickedChar ? `${pickedChar.name} the ${pickedChar.species ?? "storybook friend"}` : "the main storybook friend";
      const idea = body.prompt?.trim() || seed.idea.replace("{name}", charName);
      const title = body.prompt?.trim()
        ? body.prompt.trim().split(/[.!?]/)[0]!.slice(0, 48).trim() || seed.title
        : seed.title;
      const slug = `${nextStoryNumber()}-${slugify(title)}`;
      const resolution = body.resolution === "1920x1080" ? "1920x1080" : "1080x1920";
      const theme = (body.theme ?? seed.theme).trim() || "peaceful";
      const scenes = Number(body.scenes) >= 10 ? Math.min(30, Math.round(Number(body.scenes))) : 16;
      const candidates = Number(body.candidates) >= 1 ? Math.min(4, Number(body.candidates)) : 1;

      createStoryScaffold({
        slug,
        title,
        resolution,
        theme,
        fps: 30,
        idea,
        characterId: pickedChar?.id,
        characterGroup: reqGroup ?? selected.group,
      });

      const pid = launchRenderJob(slug, {
        prompt: idea,
        resolution,
        theme,
        group: reqGroup ?? selected.group,
        scenes,
        candidates,
      });

      return Response.json({ ok: true, slug, title, character: pickedChar?.id ?? null, pid }, { status: 201 });
    }

    // Create new story manually
    if (req.method === "POST" && path === "/api/stories") {
      const body = (await req.json()) as {
        slug?: string;
        title?: string;
        resolution?: string;
        theme?: string;
        fps?: number;
        characterId?: string;
        characterGroup?: string;
        idea?: string;
      };
      const slug = (body.slug ?? "").trim().toLowerCase();
      if (!SLUG_RE.test(slug)) {
        return Response.json({ error: "Invalid slug (use lowercase letters, digits, - or _)" }, { status: 400 });
      }
      if (existsSync(join(STORIES_DIR, slug))) {
        return Response.json({ error: "Story already exists" }, { status: 409 });
      }
      const title = (body.title ?? slug).trim() || slug;
      const resolution = body.resolution === "1920x1080" ? "1920x1080" : "1080x1920";
      const theme = (body.theme ?? "forest").trim();
      const fps = Number(body.fps) > 0 ? Number(body.fps) : 30;
      createStoryScaffold({
        slug,
        title,
        resolution,
        theme,
        fps,
        idea: body.idea?.trim(),
        characterId: body.characterId?.trim() || undefined,
        characterGroup: body.characterGroup?.trim() || undefined,
      });
      return Response.json({ slug }, { status: 201 });
    }

    // Gracefully pause active render job after the current item finishes
    if (req.method === "POST" && path === "/api/jobs/pause") {
      if (!activeJob || activeJob.status !== "running") {
        return Response.json({ ok: false, error: "No running job" }, { status: 404 });
      }
      if (activeJob.kind !== "render") {
        return Response.json({ ok: false, error: "Single-scene re-render cannot be paused mid-image" }, { status: 409 });
      }
      const pauseFile = join(STORIES_DIR, activeJob.slug, ".pause");
      writeFileSync(pauseFile, `${new Date().toISOString()}\n`);
      activeJob.pauseRequested = true;
      appendLog(activeJob.slug, "[UI] Pause requested — will pause automatically after the current step finishes.");
      return Response.json({ ok: true, slug: activeJob.slug, pausing: true });
    }

    // Cancel a pending pause request while the current step is still running
    if (req.method === "POST" && path === "/api/jobs/cancel-pause") {
      if (!activeJob || activeJob.status !== "running") {
        return Response.json({ ok: false, error: "No running job" }, { status: 404 });
      }
      const pauseFile = join(STORIES_DIR, activeJob.slug, ".pause");
      if (existsSync(pauseFile)) rmSync(pauseFile, { force: true });
      activeJob.pauseRequested = false;
      appendLog(activeJob.slug, "[UI] Pause cancelled — will keep going.");
      return Response.json({ ok: true, slug: activeJob.slug, pausing: false });
    }

    // Stop active render job (and any running inference child or remote regen-scene)
    if (req.method === "POST" && path === "/api/jobs/stop") {
      if (!activeJob || activeJob.status !== "running" || (!activeJob.proc && !activeJob.abort)) {
        return Response.json({ ok: false, error: "No running job" }, { status: 404 });
      }
      appendLog(activeJob.slug, "[UI] Stopping job...");
      if (activeJob.abort) {
        activeJob.abort.abort();
      }
      if (activeJob.proc) {
        const child = getActiveChild(activeJob.pid);
        if (child?.pid) {
          try { process.kill(child.pid, "SIGTERM"); } catch {}
        }
        activeJob.proc.kill();
      }
      activeJob.status = "stopped";
      activeJob.stage = "stopped";
      activeJob.message = "Stopped by user";
      return Response.json({ ok: true });
    }

    // Story-specific routes
    const match = path.match(/^\/api\/stories\/([^/]+)(?:\/(.*))?$/);
    if (match) {
      const slug = decodeURIComponent(match[1]!);
      const sub = match[2] ?? "";
      if (!SLUG_RE.test(slug) || !existsSync(join(STORIES_DIR, slug))) {
        return Response.json({ error: "Story not found" }, { status: 404 });
      }

      if (req.method === "GET" && sub === "") {
        return Response.json(detailStory(slug));
      }

      if (req.method === "DELETE" && sub === "") {
        if (activeJob?.status === "running" && activeJob.slug === slug) {
          return Response.json({ error: "Cannot delete while this story is rendering" }, { status: 409 });
        }
        const dir = resolve(STORIES_DIR, slug);
        if (!dir.startsWith(resolve(STORIES_DIR) + "/")) {
          return Response.json({ error: "Invalid story path" }, { status: 400 });
        }
        rmSync(dir, { recursive: true, force: true });
        storyLogs.delete(slug);
        if (activeJob?.slug === slug) activeJob = null;
        return Response.json({ ok: true, deleted: slug });
      }

      if ((req.method === "GET" || req.method === "HEAD") && sub.startsWith("file/")) {
        return serveStoryFile(req, slug, decodeURIComponent(sub.slice(5)));
      }

      if (req.method === "POST" && sub === "render") {
        if (activeJob?.status === "running") {
          return Response.json({ error: `Already running ${activeJob.slug}` }, { status: 409 });
        }
        const body = (await req.json().catch(() => ({}))) as {
          candidates?: number;
          candidatesOnly?: boolean;
          regenImages?: boolean;
          mergeOnly?: boolean;
          theme?: string;
          group?: string;
          prompt?: string;
          resolution?: string;
          scenes?: number;
        };
        const pid = launchRenderJob(slug, body);
        return Response.json({ ok: true, pid });
      }

      if (req.method === "POST" && sub === "resume") {
        if (activeJob?.status === "running") {
          return Response.json({ error: `Already running ${activeJob.slug}` }, { status: 409 });
        }
        const pid = launchRenderJob(slug, {});
        appendLog(slug, "[UI] Resuming from last completed step...");
        return Response.json({ ok: true, slug, pid }, { status: 202 });
      }

      if (req.method === "PUT" && sub === "attributes") {
        const body = (await req.json().catch(() => ({}))) as {
          art_style?: string;
          palette?: string;
          setting?: string;
          outfit?: string;
        };
        const sbPath = join(STORIES_DIR, slug, "storyboard.json");
        const sb = readJson<Record<string, unknown>>(sbPath);
        if (!sb) return Response.json({ error: "storyboard.json missing" }, { status: 404 });
        const clean = (v?: string) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
        const attrs: Record<string, string> = {};
        if (clean(body.art_style)) attrs.art_style = clean(body.art_style)!;
        if (clean(body.palette)) attrs.palette = clean(body.palette)!;
        if (clean(body.setting)) attrs.setting = clean(body.setting)!;
        if (clean(body.outfit)) attrs.outfit = clean(body.outfit)!;
        sb.attributes = attrs;
        writeFileSync(sbPath, JSON.stringify(sb, null, 2) + "\n");
        return Response.json({ ok: true, attributes: attrs });
      }

      if (req.method === "POST" && sub === "regen-scene") {
        if (activeJob?.status === "running") {
          return Response.json({ error: `Already running ${activeJob.slug}` }, { status: 409 });
        }
        const body = (await req.json().catch(() => ({}))) as {
          sceneId?: number;
          seed?: number;
          prompt?: string;
          view?: CameraView;
        };
        const sceneId = Number(body.sceneId);
        if (!Number.isInteger(sceneId) || sceneId < 1) {
          return Response.json({ error: "Invalid sceneId" }, { status: 400 });
        }
        const dir = join(STORIES_DIR, slug);
        const sbPath = join(dir, "storyboard.json");
        const sb = readJson<{
          resolution?: string;
          attributes?: {
            art_style?: string;
            palette?: string;
            setting?: string;
            outfit?: string;
          };
          scenes?: Array<{
            id: number;
            motion?: string;
            visual_prompt: string;
            characters?: string[];
            view?: CameraView;
            seed?: number;
          }>;
        }>(sbPath);
        const scene = sb?.scenes?.find((s) => s.id === sceneId);
        if (!scene) {
          return Response.json({ error: `Scene ${sceneId} not found` }, { status: 404 });
        }

        const cfg = readJson<{
          image: {
            stylePrefix?: string;
            negativePrompt?: string;
            samplingMethod?: string;
            scheduler?: string;
            width: number;
            height: number;
            steps: number;
            cfgScale: number;
            workers?: SdWorkerConfig[];
          };
        }>(CONFIG_PATH);
        const enabledWorkers = (cfg?.image.workers ?? []).filter((w) => w.enabled && w.url?.trim());
        if (!cfg || enabledWorkers.length === 0) {
          return Response.json({ error: "No remote SD worker configured. Add one in Workers modal." }, { status: 400 });
        }
        const statuses = await probeAllWorkers(enabledWorkers, 2500);
        const online = statuses.find((s) => s.online);
        if (!online) {
          return Response.json({ error: "All remote SD workers are offline. Start sd-server.exe on your laptop." }, { status: 503 });
        }
        const worker = enabledWorkers.find((w) => w.id === online.id) ?? enabledWorkers[0]!;

        if (typeof body.prompt === "string" && body.prompt.trim()) {
          scene.visual_prompt = body.prompt.trim();
        }
        if (body.view && ["back", "top", "side_hoodie", "over_shoulder", "scenic"].includes(body.view)) {
          scene.view = body.view;
        }
        const newSeed =
          Number.isInteger(body.seed) && Number(body.seed) >= 0
            ? Number(body.seed)
            : Math.floor(Math.random() * 900000) + 10000;
        scene.seed = newSeed;
        writeFileSync(sbPath, JSON.stringify(sb, null, 2) + "\n");

        const castMap = loadCastMap(join(dir, "cast.json"));
        const charKeys = scene.characters ?? [];
        const members = charKeys.map((k) => castMap[k.toLowerCase()]).filter((m): m is CastMember => Boolean(m));
        const attrs = sb.attributes;
        const imgPrompts = loadImagePrompts(cfg.image.stylePrefix ?? "", cfg.image.negativePrompt ?? "");
        const promptParts: string[] = [];
        const artStyle = attrs?.art_style?.trim() || imgPrompts.stylePrefix;
        if (artStyle) promptParts.push(artStyle);
        const sceneVisual = formatVisualPromptForSd(scene.visual_prompt);
        if (sceneVisual) promptParts.push(sceneVisual);
        if (members.length > 0 && members[0]?.visual_lock?.trim()) {
          promptParts.push(members[0].visual_lock.trim());
        }
        const narrText = (scene as { narration?: string }).narration ?? "";
        const narrCue = narrText ? buildNarrationVisualContext(narrText, promptParts.join(" ")) : "";
        if (narrCue) promptParts.push(narrCue);
        if (attrs?.palette?.trim()) promptParts.push(attrs.palette.replace(/_/g, " ").trim());

        const tag = String(sceneId).padStart(2, "0");
        const scenesDir = join(dir, "scenes");
        mkdirSync(scenesDir, { recursive: true });
        const outImg = join(scenesDir, `scene_${tag}.png`);
        const staleClip = join(scenesDir, `clip_${tag}.mp4`);

        const isPan = scene.motion === "pan_left" || scene.motion === "pan_right";
        const [rw = 1080, rh = 1920] = (sb?.resolution ?? "1080x1920").split("x").map(Number);
        const isPortrait = rh > rw;
        const imgW = isPortrait ? (isPan ? (worker.portraitPanWidth ?? 576) : (worker.portraitWidth ?? 512)) : (isPan ? (worker.landscapePanWidth ?? 960) : (worker.landscapeWidth ?? 896));
        const imgH = isPortrait ? (worker.portraitHeight ?? 896) : (worker.landscapeHeight ?? 512);

        const abort = new AbortController();
        const startedAtMs = Date.now();
        const estSec = Math.max(15, Math.round(((worker.steps ?? cfg.image.steps) / 4) * (isPortrait && imgW >= 512 ? 32 : 20)));
        const rSteps = worker.steps ?? cfg.image.steps;
        const rCfg = worker.cfgScale ?? cfg.image.cfgScale;
        const rSampler = worker.samplerName ?? cfg.image.samplingMethod;
        const rSched = worker.scheduler ?? cfg.image.scheduler;

        storyLogs.set(slug, [
          `[REMOTE] Offloading scene ${tag} to ${worker.name} (${worker.url})`,
          `[REMOTE] ${imgW}x${imgH}, steps=${rSteps}, cfg=${rCfg}, ${rSampler}/${rSched}, seed=${newSeed}`,
        ]);

        const jobRef: ActiveJob = {
          slug,
          kind: "regen-scene",
          pid: 0,
          status: "running",
          stage: "img",
          progressPct: 8,
          message: `Offloading scene ${tag} to ${worker.name} (0s / ~${estSec}s)...`,
          startedAtMs,
          etaSec: estSec,
          workerName: worker.name,
          abort,
          child: null,
        };
        activeJob = jobRef;

        let polling = false;
        const tick = setInterval(async () => {
          if (activeJob !== jobRef || jobRef.status !== "running") {
            clearInterval(tick);
            return;
          }
          const elapsed = Math.max(1, Math.round((Date.now() - startedAtMs) / 1000));
          if (polling) return;
          polling = true;
          try {
            const prog = await getWorkerProgress(worker.url, 1500);
            if (activeJob !== jobRef || jobRef.status !== "running") return;
            if (prog && prog.samplingSteps > 0) {
              const pct = Math.max(5, Math.min(95, Math.round(prog.progress * 100)));
              jobRef.progressPct = pct;
              const stepEta = prog.progress > 0.05 && prog.progress < 1
                ? Math.max(1, Math.round((elapsed / prog.progress) - elapsed))
                : undefined;
              jobRef.etaSec = prog.etaRelativeSec > 0 ? Math.round(prog.etaRelativeSec) : stepEta;
              jobRef.message = `${worker.name} · scene ${tag} · step ${prog.samplingStep}/${prog.samplingSteps} (${elapsed}s)`;
            } else {
              jobRef.message = `${worker.name} · scene ${tag} · starting/loading (${elapsed}s)...`;
            }
          } finally {
            polling = false;
          }
        }, 1500);

        (async () => {
          try {
            const png = await generateRemoteImage(
              worker.url,
              {
                prompt: promptParts.join(", "),
                negativePrompt: "",
                width: imgW,
                height: imgH,
                steps: rSteps,
                cfgScale: rCfg,
                seed: newSeed,
                samplerName: rSampler,
                scheduler: rSched,
              },
              15 * 60 * 1000,
              abort.signal,
            );
            clearInterval(tick);
            if (abort.signal.aborted) return;
            writeFileSync(outImg, png);
            if (existsSync(staleClip)) rmSync(staleClip, { force: true });
            const sec = ((Date.now() - startedAtMs) / 1000).toFixed(1);
            appendLog(slug, `[REMOTE] ${worker.name} finished scene ${tag} in ${sec}s (${Math.round(png.byteLength / 1024)} KB)`);
            if (activeJob === jobRef) {
              jobRef.status = "done";
              jobRef.stage = "done";
              jobRef.progressPct = 100;
              jobRef.etaSec = 0;
              jobRef.message = `Scene ${tag} updated via ${worker.name} (${sec}s)`;
            }
          } catch (err) {
            clearInterval(tick);
            const msg = err instanceof Error ? err.message : String(err);
            if (abort.signal.aborted) {
              appendLog(slug, `[REMOTE] Scene ${tag} cancelled.`);
              if (activeJob === jobRef) {
                jobRef.status = "stopped";
                jobRef.stage = "stopped";
                jobRef.message = `Scene ${tag} cancelled`;
              }
            } else {
              appendLog(slug, `[REMOTE] Failed scene ${tag}: ${msg}`);
              if (activeJob === jobRef) {
                jobRef.status = "error";
                jobRef.stage = "error";
                jobRef.message = `Scene ${tag} failed: ${msg}`;
              }
            }
          }
        })();

        return Response.json(
          { ok: true, slug, sceneId, seed: newSeed, worker: worker.name, estSec, queued: true },
          { status: 202 },
        );
      }

      if (req.method === "POST" && sub === "export") {
        const res = Bun.spawnSync(["bun", "run", "export.ts", "--project", join("stories", slug)], { cwd: ROOT });
        const out = res.stdout.toString() + res.stderr.toString();
        if (res.exitCode !== 0) return Response.json({ error: out.trim() || "Export failed" }, { status: 500 });
        appendLog(slug, out.trim());
        return Response.json({ ok: true, output: out.trim() });
      }

      if (req.method === "POST" && sub === "pick") {
        const body = (await req.json()) as { sceneId?: number; candidate?: number };
        const sceneId = Number(body.sceneId);
        const candidate = Number(body.candidate);
        if (!Number.isInteger(sceneId) || !Number.isInteger(candidate) || candidate < 1) {
          return Response.json({ error: "Invalid sceneId/candidate" }, { status: 400 });
        }
        const tag = String(sceneId).padStart(2, "0");
        const dir = join(STORIES_DIR, slug);
        const src = join(dir, "scenes", "candidates", `scene_${tag}_c${candidate}.png`);
        const dest = join(dir, "scenes", `scene_${tag}.png`);
        const staleClip = join(dir, "scenes", `clip_${tag}.mp4`);
        if (!existsSync(src)) {
          return Response.json({ error: "Candidate image missing" }, { status: 404 });
        }
        copyFileSync(src, dest);
        if (existsSync(staleClip)) {
          try { Bun.file(staleClip).delete(); } catch {}
        }
        const sbPath = join(dir, "storyboard.json");
        const sb = readJson<{ scenes?: Array<{ id: number; candidate?: number }> }>(sbPath);
        if (sb?.scenes) {
          const target = sb.scenes.find((s) => s.id === sceneId);
          if (target) target.candidate = candidate;
          writeFileSync(sbPath, JSON.stringify(sb, null, 2) + "\n");
        }
        return Response.json({ ok: true });
      }
    }

    return new Response("Not found", { status: 404 });
  },
});

console.log(`pocket-montage UI running at http://${HOST}:${server.port}`);
console.log(`  local: http://127.0.0.1:${server.port}`);
