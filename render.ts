import { copyFileSync, existsSync, mkdirSync, readFileSync } from "fs";
import { basename, join } from "path";

type Motion = "zoom_in" | "zoom_out" | "pan_left" | "pan_right";

interface VoiceConfig {
  model: string;
  lengthScale: number;
}

interface ThemeConfig {
  bgm: string;
  bgmVolume?: number;
  saturation?: number;
  contrast?: number;
  brightness?: number;
}

interface Scene {
  id: number;
  speaker?: string;
  narration: string;
  visual_prompt: string;
  seed?: number;
  candidate?: number;
  sfx?: string;
  motion: Motion;
  duration_sec: number;
}

interface Storyboard {
  title: string;
  resolution: string;
  fps: number;
  theme?: string;
  bgm?: string;
  scenes: Scene[];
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
    stylePrefix: string;
    negativePrompt: string;
    width: number;
    height: number;
    steps: number;
    cfgScale: number;
    threads: number;
    seedBase: number;
    candidates: number;
  };
  video: {
    preset: string;
    crf: number;
    zoomPreScale: number;
    saturation: number;
    contrast: number;
    brightness: number;
    bgmVolume: number;
    bgmFadeSec: number;
    narrationPadSec: number;
    loudnorm: boolean;
  };
  themes: Record<string, ThemeConfig>;
  runtime: {
    warnAvailRamMB: number;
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

function getFlagValue(flag: string): string | null {
  const idx = Bun.argv.indexOf(flag);
  return idx !== -1 && Bun.argv[idx + 1] ? Bun.argv[idx + 1]! : null;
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

function resolveVoice(cfg: Config, speaker?: string): { name: string; voice: VoiceConfig } {
  const requested = speaker?.trim().toLowerCase();
  if (requested && cfg.tts.voices[requested] && existsSync(cfg.tts.voices[requested]!.model)) {
    return { name: requested, voice: cfg.tts.voices[requested]! };
  }
  if (requested && cfg.tts.voices[requested]) {
    console.warn(
      `[WARN] Voice "${requested}" model missing (${cfg.tts.voices[requested]!.model}); falling back to "${cfg.tts.defaultVoice}".`,
    );
  }
  const fallback = cfg.tts.voices[cfg.tts.defaultVoice];
  if (!fallback) {
    throw new Error(`Default voice "${cfg.tts.defaultVoice}" not defined in config.json`);
  }
  return { name: cfg.tts.defaultVoice, voice: fallback };
}

function buildImagePrompt(cfg: Config, scenePrompt: string): string {
  const prefix = cfg.image.stylePrefix.trim();
  if (!prefix) return scenePrompt;
  return `${prefix}, ${scenePrompt}`;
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
): string {
  // Cover-scale & center-crop to exact target aspect ratio first so zoompan never stretches.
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

  return `${base},zoompan=z='${zExpr}':x='${xExpr}':y='${yExpr}':d=${frames}:s=${width}x${height}:fps=${fps},${grade}`;
}

function runPreflight(cfg: Config): void {
  const availMB = getAvailableMemMB();
  const voiceStatus = Object.entries(cfg.tts.voices)
    .map(([name, v]) => `${name}=${existsSync(v.model) ? "OK" : "MISSING"}`)
    .join(", ");
  const themeStatus = Object.entries(cfg.themes)
    .map(([name, t]) => `${name}=${existsSync(t.bgm) ? "OK" : "MISSING"}`)
    .join(", ");

  console.log("=== pocket-montage preflight check ===");
  console.log(`Config:    ${CONFIG_PATH}`);
  console.log(`Runtime:   Bun ${Bun.version} (${process.arch}/${process.platform})`);
  console.log(`RAM avail: ${availMB !== null ? `${availMB} MiB` : "unknown"}`);
  console.log(`ffmpeg:    ${hasBinary("ffmpeg") ? "OK" : "MISSING"}`);
  console.log(`ffprobe:   ${hasBinary("ffprobe") ? "OK" : "MISSING"}`);
  console.log(`llama-cli: ${existsSync(cfg.bins.llama) ? "OK" : "MISSING"} (model: ${existsSync(cfg.llm.model) ? "OK" : "MISSING"})`);
  console.log(`sd-cli:    ${existsSync(cfg.bins.sd) ? "OK" : "MISSING"} (model: ${existsSync(cfg.image.model) ? "OK" : "MISSING"})`);
  console.log(`piper:     ${existsSync(cfg.bins.piper) ? "OK" : "MISSING"}`);
  console.log(`voices:    ${voiceStatus}`);
  console.log(`themes:    ${themeStatus}`);
  console.log(`storyboard:${existsSync(cfg.paths.storyboard) ? " OK" : " MISSING"}`);
  console.log(
    `Tuning:    llm -t ${cfg.llm.threads} -c ${cfg.llm.ctxSize} -lm ${cfg.llm.loadMode} -fit ${cfg.llm.fit} | sd -t ${cfg.image.threads} ${cfg.image.width}x${cfg.image.height} steps=${cfg.image.steps} cand=${cfg.image.candidates} | x264 ${cfg.video.preset} crf=${cfg.video.crf} sat=${cfg.video.saturation}`,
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
  }
  return sb as Storyboard;
}

async function generateStoryboard(cfg: Config, storyPrompt: string): Promise<void> {
  if (!existsSync(cfg.bins.llama)) throw new Error(`Missing ${cfg.bins.llama}`);
  if (!existsSync(cfg.llm.model)) throw new Error(`Missing LLM model ${cfg.llm.model}`);
  if (!existsSync(cfg.paths.storyboardSchema)) throw new Error(`Missing schema ${cfg.paths.storyboardSchema}`);

  const fullPrompt = [
    "Return ONLY valid JSON matching the provided schema for a vertical 1080x1920 30fps short video storyboard.",
    `Story idea: ${storyPrompt}`,
  ].join("\n\n");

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

  console.log(`\n[LLM] Generating ${cfg.paths.storyboard}...`);
  const res = await runCmd(args);
  if (!res.ok) throw new Error(`llama-cli failed: ${res.stderr}`);

  const jsonText = extractJsonObject(res.stdout);
  const parsed = validateStoryboard(JSON.parse(jsonText));
  await Bun.write(cfg.paths.storyboard, JSON.stringify(parsed, null, 2) + "\n");
  console.log(`[LLM] Saved storyboard "${parsed.title}" (${parsed.scenes.length} scenes)`);
}

async function generateSceneImage(
  cfg: Config,
  prompt: string,
  seed: number,
  outPath: string,
): Promise<void> {
  const sdArgs = [
    cfg.bins.sd,
    "-m",
    cfg.image.model,
    "-p",
    prompt,
    "--steps",
    String(cfg.image.steps),
    "--cfg-scale",
    String(cfg.image.cfgScale),
    "-W",
    String(cfg.image.width),
    "-H",
    String(cfg.image.height),
    "-t",
    String(cfg.image.threads),
    "-s",
    String(seed),
    "-o",
    outPath,
  ];
  if (cfg.image.negativePrompt) sdArgs.push("-n", cfg.image.negativePrompt);
  if (cfg.image.taesd) sdArgs.push("--taesd", cfg.image.taesd);

  const sd = await runCmd(sdArgs);
  if (!sd.ok) throw new Error(`sd-cli failed on ${outPath}: ${sd.stderr}`);
}

async function main(): Promise<void> {
  const cfg = loadConfig();

  if (Bun.argv.includes("--check")) {
    runPreflight(cfg);
    return;
  }

  runPreflight(cfg);

  const promptArg = getFlagValue("--prompt");
  if (promptArg) {
    await generateStoryboard(cfg, promptArg);
    if (Bun.argv.includes("--plan-only")) return;
  }

  if (!hasBinary("ffmpeg")) {
    console.error("\n[ERROR] ffmpeg is required. Install it with: apt install -y --no-install-recommends ffmpeg");
    process.exit(1);
  }
  if (!existsSync(cfg.paths.storyboard)) {
    console.error(`\n[ERROR] Missing ${cfg.paths.storyboard}`);
    process.exit(1);
  }

  mkdirSync(cfg.paths.scenesDir, { recursive: true });
  mkdirSync(cfg.paths.candidatesDir, { recursive: true });
  mkdirSync(cfg.paths.audioDir, { recursive: true });
  mkdirSync(cfg.paths.outDir, { recursive: true });

  const storyboard = validateStoryboard(JSON.parse(readFileSync(cfg.paths.storyboard, "utf-8")));
  const { width, height } = parseResolution(storyboard.resolution);

  const candArg = getFlagValue("--candidates");
  const candidateCount = candArg ? Math.max(1, Number.parseInt(candArg, 10)) : Math.max(1, cfg.image.candidates);
  const candidatesOnly = Bun.argv.includes("--candidates-only");
  const forceImages = Bun.argv.includes("--regen-images");

  const themeKey = (getFlagValue("--theme") ?? storyboard.theme)?.trim().toLowerCase();
  const theme = themeKey ? cfg.themes[themeKey] : undefined;
  if (themeKey && !theme) {
    console.warn(`[WARN] Unknown theme "${themeKey}" in config.json; using default video/audio settings.`);
  }

  const saturation = theme?.saturation ?? cfg.video.saturation;
  const contrast = theme?.contrast ?? cfg.video.contrast;
  const brightness = theme?.brightness ?? cfg.video.brightness;
  const bgmPath = storyboard.bgm ?? theme?.bgm;
  const bgmVolume = theme?.bgmVolume ?? cfg.video.bgmVolume;

  const clipPaths: string[] = [];

  for (const scene of storyboard.scenes) {
    const tag = padId(scene.id);
    const imgPath = join(cfg.paths.scenesDir, `scene_${tag}.png`);
    const wavPath = join(cfg.paths.audioDir, `scene_${tag}.wav`);
    const clipPath = join(cfg.paths.scenesDir, `clip_${tag}.mp4`);

    // Stage 3 (Candidates mode): render multiple seeded options to pick the best one
    if (existsSync(cfg.bins.sd) && existsSync(cfg.image.model)) {
      const baseSeed = scene.seed ?? cfg.image.seedBase + scene.id * 100;
      const styledPrompt = buildImagePrompt(cfg, scene.visual_prompt);

      if (candidateCount > 1 || candidatesOnly) {
        for (let c = 1; c <= candidateCount; c++) {
          const candPath = join(cfg.paths.candidatesDir, `scene_${tag}_c${c}.png`);
          if (!existsSync(candPath) || forceImages) {
            console.log(`\n[IMG] Rendering scene ${tag} candidate ${c}/${candidateCount} (seed=${baseSeed + c - 1})...`);
            await generateSceneImage(cfg, styledPrompt, baseSeed + c - 1, candPath);
          }
        }
        if (scene.candidate) {
          const chosen = join(cfg.paths.candidatesDir, `scene_${tag}_c${scene.candidate}.png`);
          if (existsSync(chosen)) {
            copyFileSync(chosen, imgPath);
            console.log(`[PICK] Scene ${tag} -> candidate ${scene.candidate}`);
          } else {
            console.warn(`[WARN] Scene ${tag}: candidate ${scene.candidate} not found at ${chosen}`);
          }
        } else if (!existsSync(imgPath)) {
          const first = join(cfg.paths.candidatesDir, `scene_${tag}_c1.png`);
          if (existsSync(first)) copyFileSync(first, imgPath);
        }
        if (candidatesOnly) continue;
      } else if (!existsSync(imgPath) || forceImages) {
        console.log(`\n[IMG] Rendering scene ${tag} (seed=${baseSeed})...`);
        await generateSceneImage(cfg, styledPrompt, baseSeed, imgPath);
      }
    }

    // Stage 2: Voiceover (TTS) with per-scene speaker voice selection
    if (!existsSync(wavPath) && existsSync(cfg.bins.piper)) {
      const { name, voice } = resolveVoice(cfg, scene.speaker);
      if (existsSync(voice.model)) {
        console.log(`\n[TTS] Synthesizing scene ${tag} (voice=${name}, scale=${voice.lengthScale})...`);
        const tts = await runCmd(
          [
            cfg.bins.piper,
            "--model",
            voice.model,
            "--length_scale",
            String(voice.lengthScale),
            "--output_file",
            wavPath,
          ],
          scene.narration,
        );
        if (!tts.ok) throw new Error(`piper failed on scene ${tag}: ${tts.stderr}`);
      } else {
        console.warn(`[SKIP] Scene ${tag}: missing TTS model ${voice.model}`);
      }
    }

    if (!existsSync(imgPath)) {
      console.warn(`[SKIP] Scene ${tag}: no image at ${imgPath}.`);
      continue;
    }

    // Match clip duration to actual narration length + gentle pad pause
    const narrationDur = await getMediaDurationSec(wavPath);
    const duration = narrationDur
      ? Math.max(scene.duration_sec, narrationDur + cfg.video.narrationPadSec)
      : scene.duration_sec;
    const frames = Math.max(1, Math.round(duration * storyboard.fps));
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
    );

    // Stage 5a: Ken Burns VFX + natural color grade + padded narration
    console.log(`\n[VFX] Building clip ${tag} (${duration.toFixed(2)}s, ${scene.motion}, sat=${saturation})...`);
    const ffmpegArgs = ["-y", "-loop", "1", "-i", imgPath];
    if (existsSync(wavPath)) {
      ffmpegArgs.push("-i", wavPath);
    } else {
      ffmpegArgs.push("-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=44100");
    }

    ffmpegArgs.push(
      "-vf",
      vf,
      "-af",
      `apad=pad_dur=${cfg.video.narrationPadSec.toFixed(3)}`,
      "-t",
      duration.toFixed(3),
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
  }

  if (candidatesOnly) {
    console.log(`\nCandidate images ready in ${cfg.paths.candidatesDir}. Set "candidate": N in storyboard.json, then run "bun run render".`);
    return;
  }

  if (clipPaths.length === 0) {
    console.log("\nNo scene clips were built. Add scene PNGs to work/scenes/ or configure sd-cli.");
    return;
  }

  // Stage 5b: Concat clips + optional themed ducked BGM + YouTube loudnorm
  const listPath = join(cfg.paths.scenesDir, "concat.txt");
  await Bun.write(listPath, clipPaths.map((p) => `file '${basename(p)}'`).join("\n") + "\n");

  const rawConcatPath = join(cfg.paths.scenesDir, "concat_raw.mp4");
  const concatRes = await runCmd([
    "ffmpeg",
    "-y",
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    listPath,
    "-c",
    "copy",
    rawConcatPath,
  ]);
  if (!concatRes.ok) throw new Error(`ffmpeg concat failed: ${concatRes.stderr}`);

  const totalDur = (await getMediaDurationSec(rawConcatPath)) ?? 0;
  const finalPath = join(cfg.paths.outDir, `${slugify(storyboard.title)}.mp4`);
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
        "-stream_loop",
        "-1",
        "-i",
        bgmPath!,
        "-filter_complex",
        `[0:a]asplit=2[sc][vox];[1:a]atrim=0:${totalDur.toFixed(3)},asetpts=PTS-STARTPTS,volume=${bgmVolume}${fadeChain}[bgm];[bgm][sc]sidechaincompress=threshold=0.04:ratio=6:attack=40:release=320[ducked];[vox][ducked]amix=inputs=2:duration=first:dropout_transition=2${normChain}[aout]`,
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
        finalPath,
      ]
    : cfg.video.loudnorm
      ? [
          "-y",
          "-i",
          rawConcatPath,
          "-af",
          "loudnorm=I=-16:TP=-1.5:LRA=11",
          "-c:v",
          "copy",
          "-c:a",
          "aac",
          "-ar",
          "44100",
          "-ac",
          "2",
          finalPath,
        ]
      : ["-y", "-i", rawConcatPath, "-c", "copy", finalPath];

  const mux = await runCmd(["ffmpeg", ...muxArgs]);
  if (!mux.ok) throw new Error(`ffmpeg mux failed: ${mux.stderr}`);

  console.log(`Done -> ${finalPath}`);
}

main().catch((err) => {
  console.error(`\n[FATAL] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
