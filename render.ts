import { existsSync, mkdirSync, readFileSync } from "fs";
import { basename, join } from "path";

type Motion = "zoom_in" | "zoom_out" | "pan_left" | "pan_right";

interface Scene {
  id: number;
  narration: string;
  visual_prompt: string;
  sfx?: string;
  motion: Motion;
  duration_sec: number;
}

interface Storyboard {
  title: string;
  resolution: string;
  fps: number;
  bgm?: string;
  scenes: Scene[];
}

interface Config {
  paths: {
    storyboard: string;
    storyboardSchema: string;
    scenesDir: string;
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
    model: string;
  };
  image: {
    model: string;
    taesd: string;
    width: number;
    height: number;
    steps: number;
    cfgScale: number;
    threads: number;
  };
  video: {
    preset: string;
    crf: number;
    zoomPreScale: number;
    bgmVolume: number;
    narrationPadSec: number;
  };
  runtime: {
    warnAvailRamMB: number;
  };
}

const CONFIG_PATH = process.env.PM_CONFIG ?? "./config.json";

function loadConfig(): Config {
  const cfg = JSON.parse(readFileSync(CONFIG_PATH, "utf-8")) as Config;
  if (process.env.LLM_MODEL) cfg.llm.model = process.env.LLM_MODEL;
  if (process.env.SD_MODEL) cfg.image.model = process.env.SD_MODEL;
  if (process.env.PIPER_MODEL) cfg.tts.model = process.env.PIPER_MODEL;
  return cfg;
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

async function getAudioDurationSec(filePath: string): Promise<number | null> {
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

function buildMotionFilter(
  motion: Motion,
  width: number,
  height: number,
  fps: number,
  frames: number,
  preScale: number,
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

  return `${base},zoompan=z='${zExpr}':x='${xExpr}':y='${yExpr}':d=${frames}:s=${width}x${height}:fps=${fps}`;
}

function runPreflight(cfg: Config): void {
  const availMB = getAvailableMemMB();
  console.log("=== pocket-montage preflight check ===");
  console.log(`Config:    ${CONFIG_PATH}`);
  console.log(`Runtime:   Bun ${Bun.version} (${process.arch}/${process.platform})`);
  console.log(`RAM avail: ${availMB !== null ? `${availMB} MiB` : "unknown"}`);
  console.log(`ffmpeg:    ${hasBinary("ffmpeg") ? "OK" : "MISSING"}`);
  console.log(`ffprobe:   ${hasBinary("ffprobe") ? "OK" : "MISSING"}`);
  console.log(`llama-cli: ${existsSync(cfg.bins.llama) ? "OK" : "MISSING"} (model: ${existsSync(cfg.llm.model) ? "OK" : "MISSING"})`);
  console.log(`sd-cli:    ${existsSync(cfg.bins.sd) ? "OK" : "MISSING"} (model: ${existsSync(cfg.image.model) ? "OK" : "MISSING"})`);
  console.log(`piper:     ${existsSync(cfg.bins.piper) ? "OK" : "MISSING"} (model: ${existsSync(cfg.tts.model) ? "OK" : "MISSING"})`);
  console.log(`storyboard:${existsSync(cfg.paths.storyboard) ? " OK" : " MISSING"}`);
  console.log(
    `Tuning:    llm -t ${cfg.llm.threads} -c ${cfg.llm.ctxSize} -lm ${cfg.llm.loadMode} -fit ${cfg.llm.fit} | sd -t ${cfg.image.threads} ${cfg.image.width}x${cfg.image.height} steps=${cfg.image.steps} | x264 ${cfg.video.preset} crf=${cfg.video.crf}`,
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
  if (!existsSync(cfg.bins.llama)) {
    throw new Error(`Missing ${cfg.bins.llama}`);
  }
  if (!existsSync(cfg.llm.model)) {
    throw new Error(`Missing LLM model ${cfg.llm.model}`);
  }
  if (!existsSync(cfg.paths.storyboardSchema)) {
    throw new Error(`Missing schema ${cfg.paths.storyboardSchema}`);
  }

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

  const trimmed = res.stdout.trim();
  const parsed = validateStoryboard(JSON.parse(trimmed));
  await Bun.write(cfg.paths.storyboard, JSON.stringify(parsed, null, 2) + "\n");
  console.log(`[LLM] Saved storyboard "${parsed.title}" (${parsed.scenes.length} scenes)`);
}

function getPromptArg(): string | null {
  const idx = Bun.argv.indexOf("--prompt");
  return idx !== -1 && Bun.argv[idx + 1] ? Bun.argv[idx + 1]! : null;
}

async function main(): Promise<void> {
  const cfg = loadConfig();

  if (Bun.argv.includes("--check")) {
    runPreflight(cfg);
    return;
  }

  runPreflight(cfg);

  const promptArg = getPromptArg();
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
  mkdirSync(cfg.paths.audioDir, { recursive: true });
  mkdirSync(cfg.paths.outDir, { recursive: true });

  const storyboard = validateStoryboard(JSON.parse(readFileSync(cfg.paths.storyboard, "utf-8")));
  const { width, height } = parseResolution(storyboard.resolution);
  const clipPaths: string[] = [];

  for (const scene of storyboard.scenes) {
    const tag = padId(scene.id);
    const imgPath = join(cfg.paths.scenesDir, `scene_${tag}.png`);
    const wavPath = join(cfg.paths.audioDir, `scene_${tag}.wav`);
    const clipPath = join(cfg.paths.scenesDir, `clip_${tag}.mp4`);

    // Stage 2: Voiceover (TTS) via standalone piper binary
    if (!existsSync(wavPath) && existsSync(cfg.bins.piper) && existsSync(cfg.tts.model)) {
      console.log(`\n[TTS] Synthesizing scene ${tag}...`);
      const tts = await runCmd([cfg.bins.piper, "--model", cfg.tts.model, "--output_file", wavPath], scene.narration);
      if (!tts.ok) throw new Error(`piper failed on scene ${tag}: ${tts.stderr}`);
    }

    // Stage 3: Keyframe generation via sd-cli (optimized defaults for 1-step SDXS-512)
    if (!existsSync(imgPath) && existsSync(cfg.bins.sd) && existsSync(cfg.image.model)) {
      console.log(`\n[IMG] Rendering scene ${tag}...`);
      const sdArgs = [
        cfg.bins.sd,
        "-m",
        cfg.image.model,
        "-p",
        scene.visual_prompt,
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
        "-o",
        imgPath,
      ];
      if (cfg.image.taesd) sdArgs.push("--taesd", cfg.image.taesd);
      const sd = await runCmd(sdArgs);
      if (!sd.ok) throw new Error(`sd-cli failed on scene ${tag}: ${sd.stderr}`);
    }

    if (!existsSync(imgPath)) {
      console.warn(`[SKIP] Scene ${tag}: no image at ${imgPath} (install sd-cli + model or provide PNG manually).`);
      continue;
    }

    // Match clip duration to actual narration length when available
    const narrationDur = await getAudioDurationSec(wavPath);
    const duration = narrationDur
      ? Math.max(scene.duration_sec, narrationDur + cfg.video.narrationPadSec)
      : scene.duration_sec;
    const frames = Math.max(1, Math.round(duration * storyboard.fps));
    const vf = buildMotionFilter(scene.motion, width, height, storyboard.fps, frames, cfg.video.zoomPreScale);

    // Stage 5a: Ken Burns VFX clip (+ per-scene narration if present)
    console.log(`\n[VFX] Building clip ${tag} (${duration.toFixed(2)}s, ${scene.motion})...`);
    const ffmpegArgs = ["-y", "-loop", "1", "-i", imgPath];
    if (existsSync(wavPath)) {
      ffmpegArgs.push("-i", wavPath);
    } else {
      ffmpegArgs.push("-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=44100");
    }

    ffmpegArgs.push(
      "-vf",
      vf,
      "-t",
      duration.toFixed(3),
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
      "-shortest",
      clipPath,
    );

    const ff = await runCmd(["ffmpeg", ...ffmpegArgs]);
    if (!ff.ok) throw new Error(`ffmpeg failed on scene ${tag}: ${ff.stderr}`);
    clipPaths.push(clipPath);
  }

  if (clipPaths.length === 0) {
    console.log("\nNo scene clips were built. Add scene PNGs to work/scenes/ or configure sd-cli.");
    return;
  }

  // Stage 5b: Concat clips (and optionally mix + duck BGM)
  const listPath = join(cfg.paths.scenesDir, "concat.txt");
  await Bun.write(listPath, clipPaths.map((p) => `file '${basename(p)}'`).join("\n") + "\n");

  const finalPath = join(cfg.paths.outDir, `${storyboard.title}.mp4`);
  const hasBgm = storyboard.bgm && existsSync(storyboard.bgm);

  console.log(`\n[MUX] Assembling ${finalPath}${hasBgm ? " with ducked BGM" : ""}...`);
  const muxArgs = hasBgm
    ? [
        "-y",
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        listPath,
        "-stream_loop",
        "-1",
        "-i",
        storyboard.bgm!,
        "-filter_complex",
        `[0:a]asplit=2[sc][vox];[1:a]volume=${cfg.video.bgmVolume}[bgm];[bgm][sc]sidechaincompress=threshold=0.05:ratio=6:attack=50:release=300[ducked];[vox][ducked]amix=inputs=2:duration=first:dropout_transition=2[aout]`,
        "-map",
        "0:v",
        "-map",
        "[aout]",
        "-c:v",
        "copy",
        "-c:a",
        "aac",
        "-shortest",
        finalPath,
      ]
    : ["-y", "-f", "concat", "-safe", "0", "-i", listPath, "-c", "copy", finalPath];

  const mux = await runCmd(["ffmpeg", ...muxArgs]);
  if (!mux.ok) throw new Error(`ffmpeg concat/mux failed: ${mux.stderr}`);

  console.log(`Done -> ${finalPath}`);
}

main().catch((err) => {
  console.error(`\n[FATAL] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
