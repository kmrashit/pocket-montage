import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { basename, join } from "path";
import {
  buildNarrationVisualContext,
  buildStoryboardPrompt,
  formatVisualPromptForSd,
  loadImagePrompts,
  selectCastForStory,
  type CameraView,
  type CharacterFraming,
  type CharacterGroup,
} from "./prompts.ts";
import { sendBundleToTelegram } from "./telegram.ts";
import { generateRemoteImage, getWorkerProgress, probeAllWorkers, type SdWorkerConfig } from "./workers.ts";

type Motion = "zoom_in" | "zoom_out" | "pan_left" | "pan_right";
const DEFAULT_CAST_PATH = "./characters/cast.json";

interface VoiceConfig {
  model: string;
  lengthScale: number;
  pitch?: number;
}

interface ThemeConfig {
  bgm: string;
  bgmVolume?: number;
  saturation?: number;
  contrast?: number;
  brightness?: number;
}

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
  voice?: {
    speaker?: string;
    model?: string;
    lengthScale?: number;
    pitch?: number;
  };
}

interface CastFile {
  characters: Record<string, CastMember>;
}

interface Scene {
  id: number;
  speaker?: string;
  characters?: string[];
  view?: CameraView;
  narration: string;
  visual_prompt: string;
  seed?: number;
  candidate?: number;
  sfx?: string;
  motion: Motion;
  duration_sec: number;
}

interface StoryAttributes {
  art_style?: string;
  palette?: string;
  setting?: string;
  outfit?: string;
}

interface Storyboard {
  title: string;
  resolution: string;
  fps: number;
  theme?: string;
  bgm?: string;
  attributes?: StoryAttributes;
  scenes: Scene[];
}

interface ProjectPaths {
  root: string | null;
  storyboard: string;
  scenesDir: string;
  candidatesDir: string;
  audioDir: string;
  outDir: string;
  castPath: string | null;
  statePath: string | null;
  pausePath: string | null;
}

interface RenderState {
  status: "idle" | "running" | "paused" | "done" | "error";
  stage: "preflight" | "plan" | "tts" | "img" | "vfx" | "mux" | "paused" | "done" | "error";
  pauseRequested?: boolean;
  currentScene: number | null;
  completedScenes: number[];
  totalScenes: number;
  progressPct: number;
  elapsedSec?: number;
  etaSec?: number;
  message: string;
  outputFile?: string;
  startedAt: string;
  updatedAt: string;
  error?: string;
}

interface Config {
  paths: {
    storyboard: string;
    storyboardSchema: string;
    scenesDir: string;
    candidatesDir: string;
    audioDir: string;
    outDir: string;
  };
  bins: {
    llama: string;
    sd: string;
    piper: string;
  };
  llm: {
    model: string;
    loadMode: "auto" | "none" | "mmap" | "mlock" | "mmap+mlock" | "dio";
    fit: "on" | "off";
    ctxSize: number;
    threads: number;
    maxTokens: number;
    singleTurn: boolean;
    reasoning: "on" | "off" | "auto";
  };
  tts: {
    defaultVoice: string;
    voices: Record<string, VoiceConfig>;
  };
  image: {
    model: string;
    taesd: string;
    samplingMethod?: string;
    scheduler?: string;
    stylePrefix?: string;
    negativePrompt?: string;
    width: number;
    height: number;
    steps: number;
    cfgScale: number;
    threads: number;
    cpuAffinity?: string;
    mmap?: boolean;
    seedBase: number;
    candidates: number;
    useLocalFallback?: boolean;
    workers?: SdWorkerConfig[];
  };
  video: {
    defaultResolution?: string;
    preset: string;
    crf: number;
    zoomPreScale: number;
    saturation: number;
    contrast: number;
    brightness: number;
    bgmVolume: number;
    sfxVolume?: number;
    bgmFadeSec: number;
    sceneFadeSec?: number;
    narrationPadSec: number;
    loudnorm: boolean;
    burnCaptions?: boolean;
    generateMetadata?: boolean;
  };
  themes: Record<string, ThemeConfig>;
  runtime: {
    warnAvailRamMB: number;
    dropCaches?: boolean;
  };
}

const CONFIG_PATH = process.env.PM_CONFIG ?? "./config.json";

function loadConfig(): Config {
  const cfg = JSON.parse(readFileSync(CONFIG_PATH, "utf-8")) as Config;
  if (process.env.LLM_MODEL) cfg.llm.model = process.env.LLM_MODEL;
  if (process.env.SD_MODEL) cfg.image.model = process.env.SD_MODEL;
  if (process.env.PIPER_MODEL && cfg.tts.voices[cfg.tts.defaultVoice]) {
    cfg.tts.voices[cfg.tts.defaultVoice]!.model = process.env.PIPER_MODEL;
  }
  return cfg;
}

function getFlagValue(flag: string): string | null {
  const idx = Bun.argv.indexOf(flag);
  return idx !== -1 && Bun.argv[idx + 1] ? Bun.argv[idx + 1]! : null;
}

function resolveProjectPaths(cfg: Config, projectDir: string | null): ProjectPaths {
  if (!projectDir) {
    return {
      root: null,
      storyboard: cfg.paths.storyboard,
      scenesDir: cfg.paths.scenesDir,
      candidatesDir: cfg.paths.candidatesDir,
      audioDir: cfg.paths.audioDir,
      outDir: cfg.paths.outDir,
      castPath: null,
      statePath: null,
      pausePath: null,
    };
  }
  return {
    root: projectDir,
    storyboard: join(projectDir, "storyboard.json"),
    scenesDir: join(projectDir, "scenes"),
    candidatesDir: join(projectDir, "scenes", "candidates"),
    audioDir: join(projectDir, "audio"),
    outDir: join(projectDir, "out"),
    castPath: join(projectDir, "cast.json"),
    statePath: join(projectDir, "state.json"),
    pausePath: join(projectDir, ".pause"),
  };
}

function loadCast(castPath: string | null): Record<string, CastMember> {
  const readCastFile = (p: string | null): Record<string, CastMember> => {
    if (!p || !existsSync(p)) return {};
    try {
      const parsed = JSON.parse(readFileSync(p, "utf-8")) as CastFile | Record<string, CastMember>;
      if ("characters" in parsed && parsed.characters && typeof parsed.characters === "object") {
        return parsed.characters as Record<string, CastMember>;
      }
      return parsed as Record<string, CastMember>;
    } catch {
      return {};
    }
  };
  const storyCast = readCastFile(castPath);
  // Prefer the story's own cast.json exclusively when populated so dynamic Gemini casts
  // never collide with or inherit unrelated defaults from characters/cast.json.
  if (Object.keys(storyCast).length > 0) return storyCast;
  return readCastFile(DEFAULT_CAST_PATH);
}

function writeState(statePath: string | null, state: RenderState): void {
  if (!statePath) return;
  try {
    state.updatedAt = new Date().toISOString();
    writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n");
  } catch {
    // Non-fatal state write error
  }
}

function isPauseRequested(pausePath: string | null): boolean {
  return Boolean(pausePath && existsSync(pausePath));
}

function clearPauseFlag(pausePath: string | null): void {
  if (!pausePath || !existsSync(pausePath)) return;
  try {
    rmSync(pausePath, { force: true });
  } catch {
    // Non-fatal
  }
}

function pauseAndExit(paths: ProjectPaths, state: RenderState, message: string): void {
  clearPauseFlag(paths.pausePath);
  state.status = "paused";
  state.stage = "paused";
  state.pauseRequested = false;
  state.currentScene = null;
  state.message = message;
  writeState(paths.statePath, state);
  console.log(`\n[PAUSE] ${message}`);
}

function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/['’]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "video"
  );
}

function extractJsonObject(raw: string): string {
  const start = raw.indexOf("{");
  if (start === -1) throw new Error("No JSON object found in LLM output");
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return raw.slice(start, i + 1);
    }
  }
  throw new Error("Unterminated JSON object in LLM output");
}

function padId(id: number): string {
  return String(id).padStart(2, "0");
}

function parseResolution(res: string): { width: number; height: number } {
  const match = res.match(/^(\d+)x(\d+)$/);
  if (!match) {
    throw new Error(`Invalid resolution "${res}", expected WIDTHxHEIGHT (e.g. 1080x1920)`);
  }
  return { width: Number(match[1]), height: Number(match[2]) };
}

function hasBinary(cmd: string): boolean {
  return Bun.which(cmd) !== null;
}

function getAvailableMemMB(): number | null {
  try {
    const meminfo = readFileSync("/proc/meminfo", "utf-8");
    const match = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB/m);
    return match ? Math.round(Number(match[1]) / 1024) : null;
  } catch {
    return null;
  }
}

async function runCmd(cmd: string[], stdinText?: string): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const proc = Bun.spawn(cmd, {
    stdin: stdinText !== undefined ? "pipe" : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  if (stdinText !== undefined && proc.stdin) {
    proc.stdin.write(stdinText);
    proc.stdin.end();
  }

  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return { ok: code === 0, stdout, stderr };
}

async function getMediaDurationSec(filePath: string): Promise<number | null> {
  if (!hasBinary("ffprobe") || !existsSync(filePath)) return null;
  const res = await runCmd([
    "ffprobe",
    "-v",
    "error",
    "-show_entries",
    "format=duration",
    "-of",
    "default=noprint_wrappers=1:nokey=1",
    filePath,
  ]);
  const parsed = Number.parseFloat(res.stdout.trim());
  return res.ok && Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

async function getStreamDurationSec(filePath: string, stream: "v:0" | "a:0"): Promise<number | null> {
  if (!hasBinary("ffprobe") || !existsSync(filePath)) return null;
  const res = await runCmd([
    "ffprobe",
    "-v",
    "error",
    "-select_streams",
    stream,
    "-show_entries",
    "stream=duration",
    "-of",
    "default=noprint_wrappers=1:nokey=1",
    filePath,
  ]);
  const parsed = Number.parseFloat(res.stdout.trim());
  if (res.ok && Number.isFinite(parsed) && parsed > 0) return parsed;
  return stream === "v:0" ? getMediaDurationSec(filePath) : null;
}

/**
 * Normalizes interjections and elongated spellings so Piper's espeak-ng phonemizer
 * speaks them naturally instead of spelling letters (e.g. "hmmmm" -> "h m m m").
 * Original narration text is preserved unchanged for .srt captions and metadata.
 */
function normalizeTtsText(raw: string): string {
  return raw
    .replace(/\bmm[- ]?h+m+\b/gi, "uh huh")
    .replace(/\bh+m{3,}\b/gi, "hum")
    .replace(/\bhh+m{2,}\b/gi, "hmm")
    .replace(/\bm{2,}\b/gi, "hmm")
    .replace(/\bsh{2,}\b/gi, "hush")
    .replace(/\ba+w{2,}\b/gi, (m) => (m[0] === m[0]?.toUpperCase() ? "Aw" : "aw"))
    .replace(/\bbr{2,}\b/gi, (m) => (m[0] === m[0]?.toUpperCase() ? "Burr" : "burr"))
    .replace(/\bbz{2,}\b/gi, "buzz")
    .replace(/\s*\bz{3,}\b/gi, "")
    .replace(/\bya+y{2,}\b/gi, (m) => (m[0] === m[0]?.toUpperCase() ? "Yay" : "yay"))
    .replace(/\bo+h{2,}\b/gi, (m) => (m[0] === m[0]?.toUpperCase() ? "Oh" : "oh"))
    .replace(/\bwh+o+a{2,}\b/gi, (m) => (m[0] === m[0]?.toUpperCase() ? "Whoa" : "whoa"))
    .replace(/\s*—\s*/g, ", ")
    .replace(/([!?]){2,}/g, "$1")
    .replace(/\s+([.,!?])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function buildExactAudioFilter(durationSec: number, sampleRate = 44100): string {
  const exactSamples = Math.max(1, Math.round(durationSec * sampleRate));
  return `aresample=${sampleRate},aformat=sample_fmts=fltp:channel_layouts=stereo,apad=whole_len=${exactSamples},atrim=end_sample=${exactSamples},asetpts=PTS-STARTPTS`;
}

function resolveVoice(
  cfg: Config,
  speaker: string | undefined,
  cast: Record<string, CastMember>,
): { name: string; voice: VoiceConfig } {
  const requested = speaker?.trim().toLowerCase();
  const castVoice = requested ? cast[requested]?.voice : undefined;
  if (castVoice?.model && existsSync(castVoice.model)) {
    return {
      name: requested!,
      voice: {
        model: castVoice.model,
        lengthScale: castVoice.lengthScale ?? 1.0,
        pitch: castVoice.pitch ?? 1.0,
      },
    };
  }
  const voiceKey = (castVoice?.speaker ?? requested)?.toLowerCase();
  if (voiceKey && cfg.tts.voices[voiceKey] && existsSync(cfg.tts.voices[voiceKey]!.model)) {
    const base = cfg.tts.voices[voiceKey]!;
    return {
      name: voiceKey,
      voice: {
        model: base.model,
        lengthScale: castVoice?.lengthScale ?? base.lengthScale,
        pitch: castVoice?.pitch ?? base.pitch ?? 1.0,
      },
    };
  }
  if (voiceKey && cfg.tts.voices[voiceKey]) {
    console.warn(
      `[WARN] Voice "${voiceKey}" model missing (${cfg.tts.voices[voiceKey]!.model}); falling back to "${cfg.tts.defaultVoice}".`,
    );
  }
  const fallback = cfg.tts.voices[cfg.tts.defaultVoice];
  if (!fallback) {
    throw new Error(`Default voice "${cfg.tts.defaultVoice}" not defined in config.json`);
  }
  return { name: cfg.tts.defaultVoice, voice: fallback };
}

function hashSeed(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % 800000;
}

function buildImagePrompt(
  cfg: Config,
  scene: Scene,
  cast: Record<string, CastMember>,
  attributes?: StoryAttributes,
  storyTitle?: string,
): { prompt: string; negative: string; seedBase: number } {
  const imgPrompts = loadImagePrompts(cfg.image.stylePrefix ?? "", cfg.image.negativePrompt ?? "");
  const parts: string[] = [];
  const rawStyle = attributes?.art_style?.trim() || "";
  const artStyle = rawStyle && /\b(2d|gouache|storybook illustration|children's book|watercolor)\b/i.test(rawStyle)
    ? rawStyle
    : imgPrompts.stylePrefix || rawStyle;
  if (artStyle) parts.push(artStyle);
  parts.push("single continuous scene");

  const negParts: string[] = [];
  if (imgPrompts.negativePrompt) negParts.push(imgPrompts.negativePrompt);

  // Put the scene's literal visual_prompt right after artStyle so the tale's actual subject
  // and action always get top priority inside SD 1.5's ~77-token CLIP window.
  const sceneVisual = formatVisualPromptForSd(scene.visual_prompt);
  if (sceneVisual) parts.push(sceneVisual);
  const sceneLower = sceneVisual.toLowerCase();
  const hasExplicitView =
    /\b(from behind|back view|rear view|bird'?s?-?eye|top[- ]?down|overhead|side profile|side view|over[- ]?the[- ]?shoulder|over[- ]?shoulder)\b/i.test(
      sceneVisual,
    );

  const storySalt = storyTitle ? hashSeed(storyTitle) : 0;
  let seedBase = cfg.image.seedBase + storySalt + scene.id * 977;
  const charKeys = scene.characters ?? [];
  const members = charKeys.map((k) => cast[k.toLowerCase()]).filter((m): m is CastMember => Boolean(m));
  if (members.length > 0) {
    const primary = members[0]!;
    const isMulti = members.length > 1;
    const isFaceHidden = primary.framing === "face_hidden" || (!primary.framing && primary.group === "animals");

    if (!isMulti && isFaceHidden && scene.view !== "scenic" && !hasExplicitView) {
      const cycle = imgPrompts.views.autoViewCycle;
      const viewKey: Exclude<CameraView, "scenic"> =
        scene.view && scene.view !== "scenic"
          ? scene.view
          : cycle[(Math.max(1, scene.id) - 1) % cycle.length]!;
      parts.push(imgPrompts.views.views[viewKey]);
    }

    const pushMissingLock = (lockRaw: string) => {
      const lockChunks = lockRaw
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean);
      for (const chunk of lockChunks) {
        const words = chunk.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
        const alreadyCovered = words.length > 0 && words.every((w) => sceneLower.includes(w));
        if (!alreadyCovered) parts.push(chunk);
      }
    };

    if (isMulti) {
      for (const m of members) {
        if (m.visual_lock?.trim()) pushMissingLock(m.visual_lock.trim());
        if (m.negative_prompt) negParts.push(m.negative_prompt);
      }
    } else if (primary.visual_lock?.trim() && !(isFaceHidden && scene.view === "scenic")) {
      pushMissingLock(primary.visual_lock.trim());
    } else if (isFaceHidden && scene.view !== "scenic" && attributes?.outfit?.trim()) {
      pushMissingLock(attributes.outfit.trim());
    }

    if (!isMulti && primary.negative_prompt) negParts.push(primary.negative_prompt);
    if (!isMulti && isFaceHidden && scene.view !== "scenic" && imgPrompts.views.faceHiddenNegative) {
      negParts.push(imgPrompts.views.faceHiddenNegative);
    }
    if (typeof primary.seed_base === "number") seedBase = primary.seed_base + scene.id * 10;
  }

  // Append missing concrete nouns/props from narration so spoken items (e.g. "table")
  // always appear visually without triggering speech bubbles or punctuation noise.
  const narrCue = scene.narration ? buildNarrationVisualContext(scene.narration, parts.join(" ")) : "";
  if (narrCue) parts.push(narrCue);

  // Keep prompt focused while leaving room for SDXL-Lightning's dual CLIP encoders.
  const chunks = parts
    .filter(Boolean)
    .flatMap((p) => p.split(",").map((s) => s.trim()).filter(Boolean));
  const kept: string[] = [];
  const seenExact = new Set<string>();
  let wordCount = 0;
  const maxWords = 80;
  for (const chunk of chunks) {
    const key = chunk.toLowerCase();
    if (chunk.includes(" ") && seenExact.has(key)) continue;
    const wc = chunk.split(/\s+/).length;
    if (kept.length >= 2 && wordCount + wc > maxWords) continue;
    kept.push(chunk);
    seenExact.add(key);
    wordCount += wc;
  }
  if (attributes?.palette?.trim()) {
    const pal = attributes.palette.replace(/_/g, " ").trim();
    if (wordCount + pal.split(/\s+/).length <= maxWords + 6) {
      kept.push(pal);
    }
  }

  return {
    prompt: kept.join(", "),
    negative: Array.from(new Set(negParts.flatMap((n) => n.split(",").map((s) => s.trim()).filter(Boolean)))).join(", "),
    seedBase: scene.seed ?? seedBase,
  };
}

function formatSrtTime(sec: number): string {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const rem = ms % 1000;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(rem).padStart(3, "0")}`;
}

function formatChapterTime(sec: number): string {
  const total = Math.max(0, Math.floor(sec));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function buildVideoFilter(
  motion: Motion,
  width: number,
  height: number,
  fps: number,
  frames: number,
  preScale: number,
  saturation: number,
  contrast: number,
  brightness: number,
  durationSec: number,
  sceneFadeSec: number,
): string {
  const preW = Math.round(width * preScale);
  const preH = Math.round(height * preScale);
  const base = `scale=${preW}:${preH}:force_original_aspect_ratio=increase,crop=${preW}:${preH}`;

  const zExpr =
    motion === "zoom_out"
      ? "if(eq(on,1),1.15,max(1.0,zoom-0.0015))"
      : motion === "zoom_in"
        ? "min(zoom+0.0015,1.15)"
        : "1.12";

  const xExpr =
    motion === "pan_left"
      ? `(iw-iw/zoom)*(1-on/${Math.max(frames, 1)})`
      : motion === "pan_right"
        ? `(iw-iw/zoom)*(on/${Math.max(frames, 1)})`
        : "iw/2-(iw/zoom/2)";

  const yExpr = "ih/2-(ih/zoom/2)";
  const grade = `eq=saturation=${saturation.toFixed(2)}:contrast=${contrast.toFixed(2)}:brightness=${brightness.toFixed(2)}`;
  const fade =
    sceneFadeSec > 0 && durationSec > sceneFadeSec * 2.5
      ? `,fade=t=in:st=0:d=${sceneFadeSec.toFixed(2)},fade=t=out:st=${(durationSec - sceneFadeSec).toFixed(2)}:d=${sceneFadeSec.toFixed(2)}`
      : "";

  return `${base},zoompan=z='${zExpr}':x='${xExpr}':y='${yExpr}':d=${frames}:s=${width}x${height}:fps=${fps},${grade}${fade}`;
}

function runPreflight(cfg: Config, paths: ProjectPaths): void {
  const availMB = getAvailableMemMB();
  const voiceStatus = Object.entries(cfg.tts.voices)
    .map(([name, v]) => `${name}=${existsSync(v.model) ? "OK" : "MISSING"}`)
    .join(", ");
  const themeStatus = Object.entries(cfg.themes)
    .map(([name, t]) => `${name}=${existsSync(t.bgm) ? "OK" : "MISSING"}`)
    .join(", ");

  console.log("=== pocket-montage preflight check ===");
  console.log(`Config:    ${CONFIG_PATH}`);
  if (paths.root) console.log(`Project:   ${paths.root}`);
  console.log(`Runtime:   Bun ${Bun.version} (${process.arch}/${process.platform})`);
  console.log(`RAM avail: ${availMB !== null ? `${availMB} MiB` : "unknown"}`);
  console.log(`ffmpeg:    ${hasBinary("ffmpeg") ? "OK" : "MISSING"}`);
  console.log(`ffprobe:   ${hasBinary("ffprobe") ? "OK" : "MISSING"}`);
  console.log(`llama-cli: ${existsSync(cfg.bins.llama) ? "OK" : "MISSING"} (model: ${existsSync(cfg.llm.model) ? "OK" : "MISSING"})`);
  const workers = (cfg.image.workers ?? []).filter((w) => w.enabled);
  console.log(`sd workers:${workers.length > 0 ? " " + workers.map((w) => `${w.name}=${w.url}`).join(", ") : " NONE (configure in UI -> Workers or config.json)"}`);
  console.log(`piper:     ${existsSync(cfg.bins.piper) ? "OK" : "MISSING"}`);
  console.log(`voices:    ${voiceStatus}`);
  console.log(`themes:    ${themeStatus}`);
  console.log(`storyboard:${existsSync(paths.storyboard) ? " OK" : " MISSING"}`);
  console.log(
    `Tuning:    llm -t ${cfg.llm.threads} -c ${cfg.llm.ctxSize} -lm ${cfg.llm.loadMode} -fit ${cfg.llm.fit} | img=remote-offload-only (${workers.length} enabled) | x264 ${cfg.video.preset} crf=${cfg.video.crf} sat=${cfg.video.saturation}`,
  );

  if (availMB !== null && availMB < cfg.runtime.warnAvailRamMB) {
    console.warn(
      `\n[WARN] Only ${availMB} MiB available RAM (< ${cfg.runtime.warnAvailRamMB} MiB threshold). Close background apps before local inference.`,
    );
  }
}

function validateStoryboard(raw: unknown): Storyboard {
  if (!raw || typeof raw !== "object") throw new Error("Storyboard must be a JSON object");
  const sb = raw as Partial<Storyboard>;
  if (!sb.title || typeof sb.title !== "string") throw new Error("Missing storyboard title");
  if (!sb.resolution || typeof sb.resolution !== "string") throw new Error("Missing storyboard resolution");
  parseResolution(sb.resolution);
  if (typeof sb.fps !== "number" || sb.fps <= 0) throw new Error("Invalid storyboard fps");
  if (!Array.isArray(sb.scenes) || sb.scenes.length === 0) throw new Error("Storyboard needs at least 1 scene");
  for (const s of sb.scenes) {
    if (typeof s.id !== "number") throw new Error("Each scene requires a numeric id");
    if (typeof s.narration !== "string") throw new Error(`Scene ${s.id}: missing narration`);
    if (typeof s.visual_prompt !== "string") throw new Error(`Scene ${s.id}: missing visual_prompt`);
    if (!["zoom_in", "zoom_out", "pan_left", "pan_right"].includes(s.motion)) {
      throw new Error(`Scene ${s.id}: unsupported motion "${s.motion}"`);
    }
    if (typeof s.duration_sec !== "number" || s.duration_sec <= 0) {
      throw new Error(`Scene ${s.id}: invalid duration_sec`);
    }
    if (s.view && !["back", "top", "side_hoodie", "over_shoulder", "scenic"].includes(s.view)) {
      throw new Error(`Scene ${s.id}: unsupported view "${s.view}"`);
    }
  }
  return sb as Storyboard;
}

async function generateStoryboard(
  cfg: Config,
  paths: ProjectPaths,
  storyPrompt: string,
  opts?: { resolution?: string; theme?: string; targetScenes?: number; group?: string },
): Promise<void> {
  if (!existsSync(cfg.bins.llama)) throw new Error(`Missing ${cfg.bins.llama}`);
  if (!existsSync(cfg.llm.model)) throw new Error(`Missing LLM model ${cfg.llm.model}`);
  if (!existsSync(cfg.paths.storyboardSchema)) throw new Error(`Missing schema ${cfg.paths.storyboardSchema}`);

  const resolution = opts?.resolution ?? cfg.video.defaultResolution ?? "1080x1920";
  const theme = opts?.theme ?? "forest";
  const targetScenes = opts?.targetScenes ?? 16;
  const cast = loadCast(paths.castPath);
  const selected = selectCastForStory(cast, storyPrompt, theme, { group: opts?.group });
  console.log(`[CAST] Selected group="${selected.group}" (${selected.members.map((c) => c.id).join(", ") || "none"})`);
  const castSummary = selected.members
    .map((c) => {
      const mode = c.framing === "storybook_portrait" ? "scenic (full storybook look; may pair 1-4 friends)" : c.framing === "scenic_object" ? "scenic" : "back/top/side_hoodie/over_shoulder";
      return `${c.id} (${c.name}, ${c.species ?? c.group ?? "character"}, view=${mode}: ${c.visual_lock ?? c.tone ?? "storybook character"})`;
    })
    .join("; ");

  const { width: resW, height: resH } = parseResolution(resolution);
  const fullPrompt = buildStoryboardPrompt({
    resolution,
    theme,
    targetScenes,
    isShort: resH > resW,
    castSummary,
    storyPrompt,
  });

  const args = [
    cfg.bins.llama,
    "-m",
    cfg.llm.model,
    "-lm",
    cfg.llm.loadMode,
    "-fit",
    cfg.llm.fit,
    "-c",
    String(cfg.llm.ctxSize),
    "-t",
    String(cfg.llm.threads),
    "-n",
    String(cfg.llm.maxTokens),
    "-rea",
    cfg.llm.reasoning,
    "-jf",
    cfg.paths.storyboardSchema,
    "-p",
    fullPrompt,
  ];
  if (cfg.llm.singleTurn) args.push("-st");

  console.log(`\n[LLM] Generating ${paths.storyboard}...`);
  const res = await runCmd(args);
  if (!res.ok) throw new Error(`llama-cli failed: ${res.stderr}`);

  const jsonText = extractJsonObject(res.stdout);
  const parsed = validateStoryboard(JSON.parse(jsonText));
  await Bun.write(paths.storyboard, JSON.stringify(parsed, null, 2) + "\n");
  console.log(`[LLM] Saved storyboard "${parsed.title}" (${parsed.scenes.length} scenes)`);
}

function resolveSceneImageSize(
  cfg: Config,
  resolution: string,
  motion: Motion,
  worker?: SdWorkerConfig,
): { width: number; height: number } {
  const { width: vidW, height: vidH } = parseResolution(resolution);
  const isPan = motion === "pan_left" || motion === "pan_right";
  if (vidH > vidW) {
    const w = worker?.portraitWidth ?? 384;
    const h = worker?.portraitHeight ?? 640;
    const panW = worker?.portraitPanWidth ?? 448;
    return isPan ? { width: panW, height: h } : { width: w, height: h };
  }
  if (vidW > vidH) {
    const w = worker?.landscapeWidth ?? 640;
    const h = worker?.landscapeHeight ?? 384;
    const panW = worker?.landscapePanWidth ?? 704;
    return isPan ? { width: panW, height: h } : { width: w, height: h };
  }
  return { width: cfg.image.width, height: cfg.image.height };
}

function tryDropCaches(): void {
  try {
    Bun.spawnSync(["sync"]);
    writeFileSync("/proc/sys/vm/drop_caches", "3\n");
    console.log("[MEM] Dropped Linux page caches before inference.");
  } catch {
    // Non-root or restricted sysctl — ignore cleanly
  }
}

// Image generation is strictly offloaded to remote SD worker hosts (see workers.ts / config.json image.workers).

async function main(): Promise<void> {
  const cfg = loadConfig();
  const projectDir = getFlagValue("--project");
  const paths = resolveProjectPaths(cfg, projectDir);

  if (Bun.argv.includes("--check")) {
    runPreflight(cfg, paths);
    return;
  }

  runPreflight(cfg, paths);

  clearPauseFlag(paths.pausePath);

  let prevElapsedSec = 0;
  let runStartMs = Date.now();
  if (paths.statePath && existsSync(paths.statePath)) {
    try {
      const prev = JSON.parse(readFileSync(paths.statePath, "utf-8")) as Partial<RenderState>;
      const isResume = !Bun.argv.includes("--regen-images") && !getFlagValue("--prompt");
      if (isResume && (prev.status === "paused" || prev.status === "running" || prev.status === "error")) {
        if (typeof prev.elapsedSec === "number" && prev.elapsedSec > 0) {
          prevElapsedSec = prev.elapsedSec;
        } else if (prev.startedAt && prev.updatedAt) {
          const span = (Date.parse(prev.updatedAt) - Date.parse(prev.startedAt)) / 1000;
          if (Number.isFinite(span) && span > 0) prevElapsedSec = span;
        }
      }
    } catch {
      // Ignore corrupt state.json
    }
  }

  const updateElapsed = () => {
    state.elapsedSec = Math.max(0, Math.round(prevElapsedSec + (Date.now() - runStartMs) / 1000));
  };
  const writeTrackedState = () => {
    updateElapsed();
    writeState(paths.statePath, state);
  };

  const nowIso = new Date().toISOString();
  const state: RenderState = {
    status: "running",
    stage: "preflight",
    pauseRequested: false,
    currentScene: null,
    completedScenes: [],
    totalScenes: 0,
    progressPct: 0,
    elapsedSec: Math.round(prevElapsedSec),
    message: "Starting pipeline...",
    startedAt: nowIso,
    updatedAt: nowIso,
  };

  try {
    const promptArg = getFlagValue("--prompt");
    const mergeOnly = Bun.argv.includes("--merge-only");
    const resOverride = getFlagValue("--resolution") ?? undefined;
    const themeFlag = getFlagValue("--theme") ?? undefined;
    const groupFlag = getFlagValue("--group") ?? undefined;
    const scenesFlag = getFlagValue("--scenes");
    const targetScenes = scenesFlag ? Math.max(10, Number.parseInt(scenesFlag, 10)) : undefined;

    if (promptArg && !mergeOnly) {
      state.stage = "plan";
      state.message = "Generating storyboard via llama-cli...";
      writeState(paths.statePath, state);
      await generateStoryboard(cfg, paths, promptArg, {
        resolution: resOverride,
        theme: themeFlag,
        targetScenes,
        group: groupFlag,
      });
      if (Bun.argv.includes("--plan-only")) {
        state.status = "done";
        state.stage = "done";
        state.progressPct = 100;
        state.message = "Storyboard generated";
        writeState(paths.statePath, state);
        return;
      }
      if (isPauseRequested(paths.pausePath)) {
        pauseAndExit(paths, state, "Paused after storyboard generation. Click Continue to resume.");
        return;
      }
    }

    if (!hasBinary("ffmpeg")) {
      throw new Error("ffmpeg is required. Install it with: apt install -y --no-install-recommends ffmpeg");
    }
    if (!existsSync(paths.storyboard)) {
      throw new Error(`Missing ${paths.storyboard}`);
    }

    mkdirSync(paths.scenesDir, { recursive: true });
    mkdirSync(paths.candidatesDir, { recursive: true });
    mkdirSync(paths.audioDir, { recursive: true });
    mkdirSync(paths.outDir, { recursive: true });

    const storyboard = validateStoryboard(JSON.parse(readFileSync(paths.storyboard, "utf-8")));
    const cast = loadCast(paths.castPath);
    const { width, height } = parseResolution(storyboard.resolution);

    state.totalScenes = storyboard.scenes.length;
    writeState(paths.statePath, state);

    const candArg = getFlagValue("--candidates");
    const candidateCount = candArg ? Math.max(1, Number.parseInt(candArg, 10)) : Math.max(1, cfg.image.candidates);
    const candidatesOnly = Bun.argv.includes("--candidates-only");
    const forceImages = Bun.argv.includes("--regen-images");
    const rebuildClips = Bun.argv.includes("--rebuild-clips");

    const themeKey = (themeFlag ?? storyboard.theme)?.trim().toLowerCase();
    const theme = themeKey ? cfg.themes[themeKey] : undefined;
    if (themeKey && !theme) {
      console.warn(`[WARN] Unknown theme "${themeKey}" in config.json; using default video/audio settings.`);
    }

    const saturation = theme?.saturation ?? cfg.video.saturation;
    const contrast = theme?.contrast ?? cfg.video.contrast;
    const brightness = theme?.brightness ?? cfg.video.brightness;
    const sceneFadeSec = cfg.video.sceneFadeSec ?? 0.25;
    const bgmPath = storyboard.bgm ?? theme?.bgm;
    const bgmVolume = theme?.bgmVolume ?? cfg.video.bgmVolume;

    const clipPaths: string[] = [];
    const srtEntries: string[] = [];
    const chapters: Array<{ time: string; label: string }> = [];
    let cursorSec = 0;
    const totalScenes = storyboard.scenes.length;

    if (!mergeOnly) {
      // Stage 2: Voiceover (TTS) for ALL scenes first so Piper exits before sd-cli loads
      if (existsSync(cfg.bins.piper)) {
        for (let idx = 0; idx < totalScenes; idx++) {
          const scene = storyboard.scenes[idx]!;
          const tag = padId(scene.id);
          const wavPath = join(paths.audioDir, `scene_${tag}.wav`);
          if (existsSync(wavPath)) continue;

          if (isPauseRequested(paths.pausePath)) {
            pauseAndExit(
              paths,
              state,
              `Paused during voiceover before scene ${tag} (${idx}/${totalScenes} audio ready). Click Continue to resume.`,
            );
            return;
          }

          const { name, voice } = resolveVoice(cfg, scene.speaker, cast);
          if (!existsSync(voice.model)) {
            console.warn(`[SKIP] Scene ${tag}: missing TTS model ${voice.model}`);
            continue;
          }
          const rawPitch = voice.pitch ?? 1.0;
          // Clamp pitch to avoid harsh/whiny rubberband artifacts on extreme legacy values
          const pitch = Math.max(0.88, Math.min(1.18, rawPitch));
          state.currentScene = scene.id;
          state.stage = "tts";
          state.progressPct = Math.round(((idx + 0.5) / totalScenes) * 10);
          state.message = `Synthesizing voice for scene ${tag} (${idx + 1}/${totalScenes}, ${name})...`;
          writeState(paths.statePath, state);
          console.log(`\n[TTS] Synthesizing scene ${tag} (voice=${name}, scale=${voice.lengthScale}, pitch=${pitch.toFixed(2)})...`);
          const rawWav = `${wavPath}.raw.wav`;
          const ttsText = normalizeTtsText(scene.narration);
          const tts = await runCmd(
            [
              cfg.bins.piper,
              "--model",
              voice.model,
              "--length_scale",
              String(voice.lengthScale),
              "--output_file",
              rawWav,
            ],
            ttsText,
          );
          if (!tts.ok) throw new Error(`piper failed on scene ${tag}: ${tts.stderr}`);
          // Use rubberband for clean pitch shifting with headroom, gentle brightness,
          // and a limiter so Piper peaks never clip or sound dull/whiny.
          const needsPitch = Math.abs(pitch - 1.0) > 0.01;
          const formant = pitch > 1.0 ? "shifted" : "preserved";
          const ttsFilter = needsPitch
            ? `volume=0.88,rubberband=pitch=${pitch.toFixed(3)}:formant=${formant},highpass=f=85,treble=g=2.5:f=3200,alimiter=limit=0.92`
            : `volume=0.88,highpass=f=85,treble=g=2.5:f=3200,alimiter=limit=0.92`;
          const pf = await runCmd(["ffmpeg", "-y", "-i", rawWav, "-af", ttsFilter, wavPath]);
          try { await Bun.file(rawWav).delete(); } catch {}
          if (!pf.ok) throw new Error(`ffmpeg voice polish failed on scene ${tag}: ${pf.stderr}`);
          if (isPauseRequested(paths.pausePath)) {
            pauseAndExit(
              paths,
              state,
              `Paused after scene ${tag} voiceover (${idx + 1}/${totalScenes} audio ready). Click Continue to resume.`,
            );
            return;
          }
        }
      }

      // Stage 3: Keyframes — remote SD worker offload only (parallel per online host)
      const configuredWorkers = (cfg.image.workers ?? []).filter((w) => w.enabled && w.url?.trim());

      {
        interface ImgJob {
          scene: Scene;
          tag: string;
          candIdx: number | null;
          outPath: string;
          prompt: string;
          negative: string;
          seed: number;
          imgW: number;
          imgH: number;
        }

        const isCandMode = candidateCount > 1 || candidatesOnly;
        const totalImgJobs = Math.max(1, totalScenes * (isCandMode ? candidateCount : 1));
        const pendingJobs: ImgJob[] = [];
        let doneImgJobs = 0;

        for (let idx = 0; idx < totalScenes; idx++) {
          const scene = storyboard.scenes[idx]!;
          const tag = padId(scene.id);
          const imgPath = join(paths.scenesDir, `scene_${tag}.png`);
          const { prompt: styledPrompt, negative, seedBase } = buildImagePrompt(cfg, scene, cast, storyboard.attributes, storyboard.title);
          const { width: imgW, height: imgH } = resolveSceneImageSize(cfg, storyboard.resolution, scene.motion);

          if (isCandMode) {
            for (let c = 1; c <= candidateCount; c++) {
              const candPath = join(paths.candidatesDir, `scene_${tag}_c${c}.png`);
              if (!existsSync(candPath) || forceImages) {
                pendingJobs.push({ scene, tag, candIdx: c, outPath: candPath, prompt: styledPrompt, negative, seed: seedBase + c - 1, imgW, imgH });
              } else {
                doneImgJobs++;
              }
            }
          } else if (!existsSync(imgPath) || forceImages) {
            pendingJobs.push({ scene, tag, candIdx: null, outPath: imgPath, prompt: styledPrompt, negative, seed: seedBase, imgW, imgH });
          } else {
            doneImgJobs++;
          }
        }

        // Helper: encode one scene's Ken Burns clip (strictly sequential on phone via caller)
        const encodeOneClip = async (idx: number): Promise<boolean> => {
          const scene = storyboard.scenes[idx]!;
          const tag = padId(scene.id);
          const imgPath = join(paths.scenesDir, `scene_${tag}.png`);
          const wavPath = join(paths.audioDir, `scene_${tag}.wav`);
          const clipPath = join(paths.scenesDir, `clip_${tag}.mp4`);
          if (!existsSync(imgPath)) {
            console.warn(`[SKIP] Scene ${tag}: no image at ${imgPath}.`);
            return false;
          }

          const narrationDur = await getMediaDurationSec(wavPath);
          const rawDuration = narrationDur ? narrationDur + cfg.video.narrationPadSec : scene.duration_sec;
          const frames = Math.max(1, Math.ceil(rawDuration * storyboard.fps));
          const duration = frames / storyboard.fps;
          const durStr = duration.toFixed(6);

          let isClipFresh =
            existsSync(clipPath) &&
            !forceImages &&
            !rebuildClips &&
            statSync(clipPath).mtimeMs >= statSync(imgPath).mtimeMs &&
            (!existsSync(wavPath) || statSync(clipPath).mtimeMs >= statSync(wavPath).mtimeMs);

          if (isClipFresh) {
            const cachedVidDur = await getStreamDurationSec(clipPath, "v:0");
            const cachedAudDur = await getStreamDurationSec(clipPath, "a:0");
            if (
              cachedVidDur === null ||
              cachedAudDur === null ||
              Math.abs(cachedVidDur - duration) > 0.1 ||
              Math.abs(cachedAudDur - cachedVidDur) > 0.08
            ) {
              console.log(
                `[VFX] Rebuilding clip ${tag} (timing mismatch: expected=${duration.toFixed(2)}s, v=${cachedVidDur?.toFixed(2) ?? "?"}s, a=${cachedAudDur?.toFixed(2) ?? "?"}s)`,
              );
              isClipFresh = false;
            }
          }

          if (isClipFresh) {
            return true;
          }

          const vf = buildVideoFilter(
            scene.motion,
            width,
            height,
            storyboard.fps,
            frames,
            cfg.video.zoomPreScale,
            saturation,
            contrast,
            brightness,
            duration,
            sceneFadeSec,
          );

          console.log(`\n[VFX] Building clip ${tag} (${duration.toFixed(2)}s, ${frames}f, ${scene.motion}, sat=${saturation})...`);

          const ffmpegArgs = ["-y", "-loop", "1", "-i", imgPath];
          const hasWav = existsSync(wavPath);
          const sfxPath = scene.sfx && existsSync(scene.sfx) ? scene.sfx : null;
          if (hasWav) {
            ffmpegArgs.push("-i", wavPath);
          } else {
            ffmpegArgs.push("-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=44100");
          }
          if (sfxPath) {
            ffmpegArgs.push("-i", sfxPath);
          }

          const sfxVol = (cfg.video.sfxVolume ?? 0.55).toFixed(2);
          const exactSamples = Math.max(1, Math.round(duration * 44100));
          const padExpr = buildExactAudioFilter(duration, 44100);

          if (sfxPath) {
            ffmpegArgs.push(
              "-filter_complex",
              `[1:a]${padExpr}[vox];[2:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${sfxVol}[sfx];[vox][sfx]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,atrim=end_sample=${exactSamples},asetpts=PTS-STARTPTS[aout]`,
              "-map",
              "0:v",
              "-map",
              "[aout]",
            );
          } else {
            ffmpegArgs.push("-af", padExpr);
          }

          ffmpegArgs.push(
            "-vf",
            vf,
            "-frames:v",
            String(frames),
            "-t",
            durStr,
            "-r",
            String(storyboard.fps),
            "-fps_mode",
            "cfr",
            "-c:v",
            "libx264",
            "-preset",
            cfg.video.preset,
            "-crf",
            String(cfg.video.crf),
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-ar",
            "44100",
            "-ac",
            "2",
            clipPath,
          );

          const ff = await runCmd(["ffmpeg", ...ffmpegArgs]);
          if (!ff.ok) throw new Error(`ffmpeg failed on scene ${tag}: ${ff.stderr}`);
          return true;
        };

        const overlapVfx = !candidatesOnly && !isCandMode;
        const readyClipQueue: number[] = [];
        const queuedClipSet = new Set<number>();
        let doneClipJobs = 0;
        const completedClipIds = new Set<number>();
        let activeClipTag: string | null = null;
        let imagesFinished = pendingJobs.length === 0;
        let pausedPipeline = false;
        let pauseReason: string | null = null;
        let pipelineError: unknown = null;

        const enqueueClip = (sceneIdx: number) => {
          if (!overlapVfx || queuedClipSet.has(sceneIdx)) return;
          queuedClipSet.add(sceneIdx);
          readyClipQueue.push(sceneIdx);
        };

        if (overlapVfx) {
          for (let idx = 0; idx < totalScenes; idx++) {
            const tag = padId(storyboard.scenes[idx]!.id);
            const imgPath = join(paths.scenesDir, `scene_${tag}.png`);
            if (existsSync(imgPath) && !forceImages) {
              enqueueClip(idx);
            }
          }
        }

        let onlineWorkers: SdWorkerConfig[] = [];
        if (pendingJobs.length > 0) {
          if (configuredWorkers.length === 0) {
            pauseAndExit(
              paths,
              state,
              `Paused — no remote SD workers configured (${pendingJobs.length} image(s) left). Add one in UI -> Workers and click Continue.`,
            );
            return;
          }

          console.log(`\n[WORKERS] Probing ${configuredWorkers.length} remote SD worker(s)...`);
          const statuses = await probeAllWorkers(configuredWorkers, 2500);
          for (const st of statuses) {
            if (st.online) {
              console.log(`[WORKERS] ONLINE  ${st.name} (${st.url}) — model=${st.model ?? "unknown"} (${st.latencyMs}ms)`);
              const orig = configuredWorkers.find((w) => w.id === st.id);
              onlineWorkers.push({ ...(orig ?? { id: st.id, name: st.name, url: st.url, enabled: true }), url: st.url, enabled: true });
            } else {
              console.log(`[WORKERS] OFFLINE ${st.name} (${st.url}) — ${st.error ?? "unreachable"}`);
            }
          }

          if (onlineWorkers.length === 0) {
            pauseAndExit(
              paths,
              state,
              `Paused — remote SD worker(s) offline (${pendingJobs.length} image(s) left). Start sd-server.exe and click Continue.`,
            );
            return;
          }
        }

        let sessionImgDone = 0;
        let sessionImgSec = 0;
        const EST_SEC_PER_IMG = 30;
        const deadWorkers = new Set<string>();
        const activeRemoteInfo = new Map<string, string>();
        const remoteFailedQueue: ImgJob[] = [];

        const updatePipelineState = () => {
          const alive = Math.max(1, onlineWorkers.length - deadWorkers.size);
          const remImgs = Math.max(0, totalImgJobs - doneImgJobs);
          const avg = sessionImgDone > 0 ? sessionImgSec / sessionImgDone : EST_SEC_PER_IMG;
          const imgPct = (doneImgJobs / totalImgJobs) * (overlapVfx ? 55 : 65);
          const clipPct = overlapVfx ? (doneClipJobs / Math.max(1, totalScenes)) * 27 : 0;
          state.stage = doneImgJobs < totalImgJobs ? "img" : "vfx";
          state.progressPct = Math.min(92, Math.round(10 + imgPct + clipPct));
          state.etaSec = Math.round((remImgs * avg) / alive + (overlapVfx ? Math.max(0, (totalScenes - doneClipJobs) * 2) : 0));
          updateElapsed();
          const parts: string[] = [];
          if (activeRemoteInfo.size > 0) parts.push(`img ${doneImgJobs}/${totalImgJobs}: ${Array.from(activeRemoteInfo.values()).join(" · ")}`);
          else if (doneImgJobs < totalImgJobs) parts.push(`img ${doneImgJobs}/${totalImgJobs}`);
          if (overlapVfx) {
            parts.push(activeClipTag ? `clip ${doneClipJobs}/${totalScenes} (encoding #${activeClipTag})` : `clip ${doneClipJobs}/${totalScenes}`);
          }
          state.message = parts.join(" | ") || `Processing (${doneImgJobs}/${totalImgJobs})`;
          writeState(paths.statePath, state);
        };

        const runRemoteLane = async () => {
          if (pendingJobs.length === 0) return;
          const queue = [...pendingJobs];

          const runWorkerLoop = async (worker: SdWorkerConfig) => {
            while (queue.length > 0 && !pipelineError && !pausedPipeline) {
              if (isPauseRequested(paths.pausePath)) {
                pausedPipeline = true;
                return;
              }
              const job = queue.shift()!;
              const sceneIdx = storyboard.scenes.findIndex((s) => s.id === job.scene.id);
              const label = job.candIdx ? `scene ${job.tag} c${job.candIdx}` : `scene ${job.tag}`;
              activeRemoteInfo.set(worker.id, `${worker.name} #${job.tag}`);
              state.currentScene = job.scene.id;
              updatePipelineState();

              const remoteSize = resolveSceneImageSize(cfg, storyboard.resolution, job.scene.motion, worker);
              const rSteps = worker.steps ?? cfg.image.steps;
              const rCfg = worker.cfgScale ?? cfg.image.cfgScale;
              const rSampler = worker.samplerName ?? cfg.image.samplingMethod;
              const rSched = worker.scheduler ?? cfg.image.scheduler;
              console.log(`\n[REMOTE] ${worker.name} (${worker.url}) -> ${label} (${remoteSize.width}x${remoteSize.height}, steps=${rSteps}, cfg=${rCfg}, ${rSampler}/${rSched}, seed=${job.seed})...`);

              const t0 = Date.now();
              let polling = false;
              let jobDone = false;
              const pollTimer = setInterval(async () => {
                if (jobDone || polling || pipelineError) return;
                polling = true;
                try {
                  const prog = await getWorkerProgress(worker.url, 1500);
                  if (!jobDone && prog && prog.samplingSteps > 0) {
                    const secNow = Math.round((Date.now() - t0) / 1000);
                    activeRemoteInfo.set(worker.id, `${worker.name} #${job.tag} step ${prog.samplingStep}/${prog.samplingSteps} (${secNow}s)`);
                    updatePipelineState();
                  }
                } finally {
                  polling = false;
                }
              }, 2000);

              try {
                const png = await generateRemoteImage(worker.url, {
                  prompt: job.prompt,
                  negativePrompt: job.negative,
                  width: remoteSize.width,
                  height: remoteSize.height,
                  steps: rSteps,
                  cfgScale: rCfg,
                  seed: job.seed,
                  samplerName: rSampler,
                  scheduler: rSched,
                });
                jobDone = true;
                clearInterval(pollTimer);
                writeFileSync(job.outPath, png);
                const sec = (Date.now() - t0) / 1000;
                sessionImgSec += sec;
                sessionImgDone++;
                doneImgJobs++;
                console.log(`[REMOTE] ${worker.name} finished ${label} in ${sec.toFixed(1)}s (${Math.round(png.byteLength / 1024)} KB)`);
                activeRemoteInfo.delete(worker.id);
                if (sceneIdx >= 0) enqueueClip(sceneIdx);
                updatePipelineState();
              } catch (err) {
                jobDone = true;
                clearInterval(pollTimer);
                activeRemoteInfo.delete(worker.id);
                const errMsg = err instanceof Error ? err.message : String(err);
                console.warn(`[REMOTE] ${worker.name} failed on ${label}: ${errMsg}`);
                if (isPauseRequested(paths.pausePath)) {
                  pausedPipeline = true;
                  pauseReason = `Paused cleanly after worker disconnected (img ${doneImgJobs}/${totalImgJobs}, clip ${doneClipJobs}/${totalScenes} ready). Click Continue to resume.`;
                  return;
                }
                deadWorkers.add(worker.id);
                const aliveOthers = onlineWorkers.some((w) => !deadWorkers.has(w.id));
                if (aliveOthers) {
                  queue.unshift(job);
                } else {
                  remoteFailedQueue.push(job, ...queue.splice(0));
                  pausedPipeline = true;
                  pauseReason = `Paused — remote SD worker disconnected (${remoteFailedQueue.length} image(s) left). Click Continue when ready.`;
                }
                return;
              }
            }
          };

          try {
            await Promise.all(onlineWorkers.map((w) => runWorkerLoop(w)));
          } finally {
            imagesFinished = true;
          }
        };

        const runClipLane = async () => {
          if (!overlapVfx) return;
          while (!pipelineError) {
            if (readyClipQueue.length === 0) {
              if (imagesFinished || pausedPipeline) break;
              await Bun.sleep(250);
              continue;
            }
            if (isPauseRequested(paths.pausePath)) {
              pausedPipeline = true;
              break;
            }
            readyClipQueue.sort((a, b) => a - b);
            const idx = readyClipQueue.shift()!;
            const tag = padId(storyboard.scenes[idx]!.id);
            activeClipTag = tag;
            updatePipelineState();
            try {
              const encoded = await encodeOneClip(idx);
              if (encoded) {
                doneClipJobs++;
                completedClipIds.add(storyboard.scenes[idx]!.id);
                state.completedScenes = Array.from(completedClipIds).sort((a, b) => a - b);
              }
            } catch (err) {
              pipelineError = err;
              return;
            } finally {
              activeClipTag = null;
              updatePipelineState();
            }
          }
        };

        if (pendingJobs.length > 0 || overlapVfx) {
          await Promise.all([runRemoteLane(), runClipLane()]);
          if (pipelineError) throw pipelineError;
          if (pausedPipeline || isPauseRequested(paths.pausePath)) {
            pauseAndExit(
              paths,
              state,
              pauseReason ?? `Paused cleanly (img ${doneImgJobs}/${totalImgJobs}, clip ${doneClipJobs}/${totalScenes} ready). Click Continue to resume.`,
            );
            return;
          }
        }

        // Copy picked candidates (if in candidate mode)
        if (isCandMode) {
          for (const scene of storyboard.scenes) {
            const tag = padId(scene.id);
            const imgPath = join(paths.scenesDir, `scene_${tag}.png`);
            if (scene.candidate) {
              const chosen = join(paths.candidatesDir, `scene_${tag}_c${scene.candidate}.png`);
              if (existsSync(chosen)) {
                copyFileSync(chosen, imgPath);
                console.log(`[PICK] Scene ${tag} -> candidate ${scene.candidate}`);
              } else {
                console.warn(`[WARN] Scene ${tag}: candidate ${scene.candidate} not found at ${chosen}`);
              }
            } else if (!existsSync(imgPath)) {
              const first = join(paths.candidatesDir, `scene_${tag}_c1.png`);
              if (existsSync(first)) copyFileSync(first, imgPath);
            }
            if (candidatesOnly) {
              state.completedScenes.push(scene.id);
            }
          }
          if (candidatesOnly) {
            state.progressPct = 100;
            writeState(paths.statePath, state);
          }
        }
      }
    }

    if (candidatesOnly) {
      state.status = "done";
      state.stage = "done";
      state.currentScene = null;
      state.progressPct = 100;
      state.message = `Generated candidates in ${paths.candidatesDir}`;
      writeState(paths.statePath, state);
      console.log(`\nCandidate images ready in ${paths.candidatesDir}. Set "candidate": N in storyboard.json, then run "bun run render".`);
      return;
    }

    // Stage 4: Ken Burns VFX + natural color grade + padded narration for ALL scenes
    for (let idx = 0; idx < totalScenes; idx++) {
      const scene = storyboard.scenes[idx]!;
      const tag = padId(scene.id);
      if (isPauseRequested(paths.pausePath)) {
        pauseAndExit(
          paths,
          state,
          `Paused before encoding clip ${tag} (${state.completedScenes.length}/${totalScenes} done). Click Continue to resume.`,
        );
        return;
      }
      const imgPath = join(paths.scenesDir, `scene_${tag}.png`);
      const wavPath = join(paths.audioDir, `scene_${tag}.wav`);
      const clipPath = join(paths.scenesDir, `clip_${tag}.mp4`);

      state.currentScene = scene.id;

      if (mergeOnly) {
        if (existsSync(clipPath)) {
          const clipDur = (await getStreamDurationSec(clipPath, "v:0")) ?? (await getMediaDurationSec(clipPath)) ?? scene.duration_sec;
          clipPaths.push(clipPath);
          chapters.push({ time: formatChapterTime(cursorSec), label: `Scene ${scene.id}` });
          srtEntries.push(`${srtEntries.length + 1}\n${formatSrtTime(cursorSec)} --> ${formatSrtTime(cursorSec + clipDur)}\n${scene.narration}\n`);
          cursorSec += clipDur;
          state.completedScenes.push(scene.id);
        }
        continue;
      }

      if (!existsSync(imgPath)) {
        console.warn(`[SKIP] Scene ${tag}: no image at ${imgPath}.`);
        continue;
      }

      const narrationDur = await getMediaDurationSec(wavPath);
      const rawDuration = narrationDur
        ? narrationDur + cfg.video.narrationPadSec
        : scene.duration_sec;
      const frames = Math.max(1, Math.ceil(rawDuration * storyboard.fps));
      const duration = frames / storyboard.fps;
      const durStr = duration.toFixed(6);

      let isClipFresh =
        existsSync(clipPath) &&
        !forceImages &&
        !rebuildClips &&
        statSync(clipPath).mtimeMs >= statSync(imgPath).mtimeMs &&
        (!existsSync(wavPath) || statSync(clipPath).mtimeMs >= statSync(wavPath).mtimeMs);

      let cachedVidDur: number | null = null;
      if (isClipFresh) {
        cachedVidDur = await getStreamDurationSec(clipPath, "v:0");
        const cachedAudDur = await getStreamDurationSec(clipPath, "a:0");
        if (
          cachedVidDur === null ||
          cachedAudDur === null ||
          Math.abs(cachedVidDur - duration) > 0.1 ||
          Math.abs(cachedAudDur - cachedVidDur) > 0.08
        ) {
          console.log(
            `[VFX] Rebuilding clip ${tag} (timing mismatch: expected=${duration.toFixed(2)}s, v=${cachedVidDur?.toFixed(2) ?? "?"}s, a=${cachedAudDur?.toFixed(2) ?? "?"}s)`,
          );
          isClipFresh = false;
        }
      }

      if (isClipFresh) {
        const cachedDur = cachedVidDur ?? duration;
        clipPaths.push(clipPath);
        chapters.push({ time: formatChapterTime(cursorSec), label: `Scene ${scene.id}` });
        srtEntries.push(`${srtEntries.length + 1}\n${formatSrtTime(cursorSec)} --> ${formatSrtTime(cursorSec + cachedDur)}\n${scene.narration}\n`);
        cursorSec += cachedDur;
        state.completedScenes.push(scene.id);
        state.progressPct = 75 + Math.round(((idx + 1) / totalScenes) * 17);
        writeState(paths.statePath, state);
        continue;
      }

      const vf = buildVideoFilter(
        scene.motion,
        width,
        height,
        storyboard.fps,
        frames,
        cfg.video.zoomPreScale,
        saturation,
        contrast,
        brightness,
        duration,
        sceneFadeSec,
      );

      state.stage = "vfx";
      state.progressPct = 75 + Math.round((idx / totalScenes) * 17);
      state.message = `Encoding clip ${tag} (${idx + 1}/${totalScenes}, ${duration.toFixed(1)}s, ${scene.motion})...`;
      writeState(paths.statePath, state);
      console.log(`\n[VFX] Building clip ${tag} (${duration.toFixed(2)}s, ${frames}f, ${scene.motion}, sat=${saturation})...`);

      const ffmpegArgs = ["-y", "-loop", "1", "-i", imgPath];
      const hasWav = existsSync(wavPath);
      const sfxPath = scene.sfx && existsSync(scene.sfx) ? scene.sfx : null;
      if (hasWav) {
        ffmpegArgs.push("-i", wavPath);
      } else {
        ffmpegArgs.push("-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=44100");
      }
      if (sfxPath) {
        ffmpegArgs.push("-i", sfxPath);
      }

      const sfxVol = (cfg.video.sfxVolume ?? 0.55).toFixed(2);
      const exactSamples = Math.max(1, Math.round(duration * 44100));
      const padExpr = buildExactAudioFilter(duration, 44100);

      if (sfxPath) {
        ffmpegArgs.push(
          "-filter_complex",
          `[1:a]${padExpr}[vox];[2:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${sfxVol}[sfx];[vox][sfx]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,atrim=end_sample=${exactSamples},asetpts=PTS-STARTPTS[aout]`,
          "-map",
          "0:v",
          "-map",
          "[aout]",
        );
      } else {
        ffmpegArgs.push("-af", padExpr);
      }

      ffmpegArgs.push(
        "-vf",
        vf,
        "-frames:v",
        String(frames),
        "-t",
        durStr,
        "-r",
        String(storyboard.fps),
        "-fps_mode",
        "cfr",
        "-c:v",
        "libx264",
        "-preset",
        cfg.video.preset,
        "-crf",
        String(cfg.video.crf),
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-ar",
        "44100",
        "-ac",
        "2",
        clipPath,
      );

      const ff = await runCmd(["ffmpeg", ...ffmpegArgs]);
      if (!ff.ok) throw new Error(`ffmpeg failed on scene ${tag}: ${ff.stderr}`);
      clipPaths.push(clipPath);
      const actualDur = (await getStreamDurationSec(clipPath, "v:0")) ?? duration;
      chapters.push({ time: formatChapterTime(cursorSec), label: `Scene ${scene.id}` });
      srtEntries.push(`${srtEntries.length + 1}\n${formatSrtTime(cursorSec)} --> ${formatSrtTime(cursorSec + actualDur)}\n${scene.narration}\n`);
      cursorSec += actualDur;
      state.completedScenes.push(scene.id);
      state.progressPct = 75 + Math.round(((idx + 1) / totalScenes) * 17);
      writeState(paths.statePath, state);
      if (isPauseRequested(paths.pausePath)) {
        pauseAndExit(
          paths,
          state,
          `Paused after clip ${tag} (${state.completedScenes.length}/${totalScenes} done). Click Continue to resume.`,
        );
        return;
      }
    }

    if (clipPaths.length === 0) {
      state.status = "done";
      state.stage = "done";
      state.currentScene = null;
      state.message = "No scene clips were built.";
      writeState(paths.statePath, state);
      console.log("\nNo scene clips were built. Add scene PNGs or configure sd-cli.");
      return;
    }

    if (height > width && cursorSec > 179) {
      console.warn(
        `[WARN] Portrait video duration is ${cursorSec.toFixed(1)}s (> 179s YouTube Shorts 3-min limit). Trim scenes or narration to qualify as a Short.`,
      );
    }

    // Stage 5b: Concat clips + optional themed ducked BGM + YouTube loudnorm
    state.stage = "mux";
    state.currentScene = null;
    state.progressPct = 94;
    state.message = "Assembling final video and mixing audio...";
    writeState(paths.statePath, state);

    const listPath = join(paths.scenesDir, "concat.txt");
    await Bun.write(listPath, clipPaths.map((p) => `file '${basename(p)}'`).join("\n") + "\n");

    const rawConcatPath = join(paths.scenesDir, "concat_raw.mp4");
    const concatRes = await runCmd([
      "ffmpeg",
      "-y",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      listPath,
      "-c:v",
      "copy",
      "-an",
      rawConcatPath,
    ]);
    if (!concatRes.ok) throw new Error(`ffmpeg concat failed: ${concatRes.stderr}`);

    // Build a sample-exact continuous PCM audio track locked to each clip's video duration
    // (avoids AAC priming drift and stretched packet durations from concat -c copy).
    const joinedPcmPath = join(paths.scenesDir, "audio_joined.pcm");
    const tmpClipPcm = join(paths.scenesDir, "audio_clip.tmp.pcm");
    rmSync(joinedPcmPath, { force: true });
    let joinedDur = 0;
    for (const cp of clipPaths) {
      const clipVidDur = (await getStreamDurationSec(cp, "v:0")) ?? (await getMediaDurationSec(cp)) ?? 0;
      if (clipVidDur <= 0) continue;
      const hasAud = (await getStreamDurationSec(cp, "a:0")) !== null;
      const audFilter = buildExactAudioFilter(clipVidDur, 44100);
      const extractArgs = hasAud
        ? [
            "ffmpeg",
            "-y",
            "-i",
            cp,
            "-vn",
            "-af",
            audFilter,
            "-f",
            "s16le",
            "-ar",
            "44100",
            "-ac",
            "2",
            tmpClipPcm,
          ]
        : [
            "ffmpeg",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "anullsrc=channel_layout=stereo:sample_rate=44100",
            "-af",
            audFilter,
            "-f",
            "s16le",
            "-ar",
            "44100",
            "-ac",
            "2",
            tmpClipPcm,
          ];
      const ex = await runCmd(extractArgs);
      if (!ex.ok) throw new Error(`ffmpeg audio extract failed on ${basename(cp)}: ${ex.stderr}`);
      appendFileSync(joinedPcmPath, readFileSync(tmpClipPcm));
      joinedDur += clipVidDur;
    }
    rmSync(tmpClipPcm, { force: true });

    const totalDur = (await getStreamDurationSec(rawConcatPath, "v:0")) ?? (joinedDur > 0 ? joinedDur : cursorSec);
    const finalName = `${slugify(storyboard.title)}.mp4`;
    const finalPath = join(paths.outDir, finalName);
    const hasBgm = Boolean(bgmPath && existsSync(bgmPath));

    if (bgmPath && !hasBgm) {
      console.warn(`[WARN] BGM file not found (${bgmPath}); rendering without music.`);
    }

    console.log(
      `\n[MUX] Assembling ${finalPath}${hasBgm ? ` with BGM (${basename(bgmPath!)}, vol=${bgmVolume})` : ""}${cfg.video.loudnorm ? " + loudnorm" : ""}...`,
    );

    const fadeOutStart = Math.max(0, totalDur - cfg.video.bgmFadeSec).toFixed(2);
    const fadeChain =
      totalDur > cfg.video.bgmFadeSec * 2
        ? `,afade=t=in:st=0:d=${cfg.video.bgmFadeSec},afade=t=out:st=${fadeOutStart}:d=${cfg.video.bgmFadeSec}`
        : "";
    const normChain = cfg.video.loudnorm ? ",loudnorm=I=-16:TP=-1.5:LRA=11" : "";

    const muxArgs = hasBgm
      ? [
          "-y",
          "-i",
          rawConcatPath,
          "-f",
          "s16le",
          "-ar",
          "44100",
          "-ac",
          "2",
          "-i",
          joinedPcmPath,
          "-stream_loop",
          "-1",
          "-i",
          bgmPath!,
          "-filter_complex",
          `[1:a]asplit=2[sc][vox];[2:a]atrim=0:${totalDur.toFixed(6)},asetpts=PTS-STARTPTS,volume=${bgmVolume}${fadeChain}[bgm];[bgm][sc]sidechaincompress=threshold=0.05:ratio=4:attack=40:release=380[ducked];[vox][ducked]amix=inputs=2:duration=first:dropout_transition=2:normalize=0${normChain}[aout]`,
          "-map",
          "0:v",
          "-map",
          "[aout]",
          "-c:v",
          "copy",
          "-c:a",
          "aac",
          "-ar",
          "44100",
          "-ac",
          "2",
          "-movflags",
          "+faststart",
          finalPath,
        ]
      : [
          "-y",
          "-i",
          rawConcatPath,
          "-f",
          "s16le",
          "-ar",
          "44100",
          "-ac",
          "2",
          "-i",
          joinedPcmPath,
          ...(cfg.video.loudnorm ? ["-af", "loudnorm=I=-16:TP=-1.5:LRA=11"] : []),
          "-map",
          "0:v",
          "-map",
          "1:a",
          "-c:v",
          "copy",
          "-c:a",
          "aac",
          "-ar",
          "44100",
          "-ac",
          "2",
          "-movflags",
          "+faststart",
          finalPath,
        ];

    const mux = await runCmd(["ffmpeg", ...muxArgs]);
    rmSync(joinedPcmPath, { force: true });
    if (!mux.ok) throw new Error(`ffmpeg mux failed: ${mux.stderr}`);

    // Write captions.srt, thumb.jpg, and metadata.json for YouTube upload
    const stem = slugify(storyboard.title);
    if (srtEntries.length > 0) {
      await Bun.write(join(paths.outDir, `${stem}.srt`), srtEntries.join("\n"));
    }

    const firstImg = storyboard.scenes[0]
      ? join(paths.scenesDir, `scene_${padId(storyboard.scenes[0].id)}.png`)
      : null;
    if (firstImg && existsSync(firstImg)) {
      const thumbW = width >= height ? 1280 : 1080;
      const thumbH = width >= height ? 720 : 1920;
      await runCmd([
        "ffmpeg",
        "-y",
        "-i",
        firstImg,
        "-vf",
        `scale=${thumbW}:${thumbH}:force_original_aspect_ratio=increase,crop=${thumbW}:${thumbH},eq=saturation=${saturation.toFixed(2)}:contrast=${contrast.toFixed(2)}`,
        "-frames:v",
        "1",
        "-q:v",
        "3",
        join(paths.outDir, `${stem}_thumb.jpg`),
      ]);
    }

    if (cfg.video.generateMetadata !== false) {
      const isShort = height > width;
      const themeTag = themeKey ? `#${themeKey.charAt(0).toUpperCase()}${themeKey.slice(1).replace(/[^a-zA-Z0-9]/g, "")}` : "#Storytime";
      const hashtags = Array.from(
        new Set([
          "#KidsStories",
          "#MoralStory",
          themeKey === "bedtime" || themeKey === "peaceful" ? "#BedtimeStory" : "#AnimatedStory",
          ...(isShort ? ["#Shorts"] : []),
          themeTag === "#Storytime" ? "#Storytime" : themeTag,
        ]),
      ).slice(0, 5);
      const hookLines = storyboard.scenes.slice(0, 2).map((s) => s.narration.trim()).join(" ");
      const endingLine = storyboard.scenes.length > 2 ? storyboard.scenes[storyboard.scenes.length - 1]!.narration.trim() : "";
      const chapterBlock = chapters.map((c) => `${c.time} ${c.label}`).join("\n");
      const youtubeDescription = [
        hookLines,
        endingLine && endingLine !== hookLines ? endingLine : "",
        chapterBlock ? `Chapters:\n${chapterBlock}` : "",
        hashtags.join(" "),
      ]
        .filter(Boolean)
        .join("\n\n");
      const metadata = {
        title: storyboard.title,
        file: finalName,
        captions: srtEntries.length > 0 ? `${stem}.srt` : null,
        thumbnail: firstImg && existsSync(firstImg) ? `${stem}_thumb.jpg` : null,
        resolution: storyboard.resolution,
        fps: storyboard.fps,
        theme: themeKey ?? "default",
        duration_sec: Number(totalDur.toFixed(2)),
        madeForKids: true,
        chapters,
        hashtags,
        description: youtubeDescription,
        fullNarration: storyboard.scenes.map((s) => s.narration).join(" "),
        tags: [
          "kids story",
          "moral story",
          "storytime for kids",
          themeKey === "bedtime" || themeKey === "peaceful" ? "bedtime story for kids" : "animated story for kids",
          isShort ? "kids shorts" : "kids video",
          themeKey ?? "animation",
        ].filter(Boolean),
        generatedAt: new Date().toISOString(),
      };
      await Bun.write(join(paths.outDir, "metadata.json"), JSON.stringify(metadata, null, 2) + "\n");
    }

    state.status = "done";
    state.stage = "done";
    state.progressPct = 100;
    state.etaSec = 0;
    state.outputFile = finalName;
    state.message = `Done -> ${finalPath}`;
    writeTrackedState();
    console.log(`Done -> ${finalPath}`);

    if (paths.root) {
      try {
        const tg = await sendBundleToTelegram(paths.root);
        if (tg.ok) console.log(`[TG] ${tg.message}`);
        else if (!tg.message.includes("not configured") && !tg.message.includes("disabled")) {
          console.warn(`[TG] ${tg.message}`);
        }
      } catch (err) {
        console.warn(`[TG] Auto-send failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    state.status = "error";
    state.stage = "error";
    state.error = msg;
    state.message = msg;
    writeState(paths.statePath, state);
    throw err;
  }
}

main().catch((err) => {
  console.error(`\n[FATAL] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
