import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { basename, join, resolve } from "path";
import { CONFIG_PATH, DEFAULT_CAST_PATH, loadCast, ROOT_DIR, SLUG_RE, STORIES_DIR } from "../core/config.ts";
import { listAudioDir, listModelDir, nextStoryNumber, readJson, writeJson } from "../core/fs.ts";
import { padId, slugify } from "../core/text.ts";
import type { CastMember, Config, Scene, Storyboard } from "../core/types.ts";
import { synthesizeVoiceover } from "../media/tts.ts";
import {
  buildImagePrompt,
  loadAutoStorySeeds,
  loadViewPrompts,
  selectCastForStory,
  type CameraView,
  type CharacterGroup,
} from "../prompts/index.ts";
import {
  generateRemoteImage,
  getWorkerProgress,
  normalizeWorkerConfig,
  probeAllWorkers,
  probeWorker,
  resolveWorkerGenSettings,
  resolveWorkerImageSize,
  type SdWorkerConfig,
} from "../workers/sd-worker.ts";
import {
  appendLog,
  clearStoryLogs,
  getActiveJob,
  launchRenderJob,
  restorePausedJob,
  setActiveJob,
  setStoryLogs,
  syncJobState,
  type ActiveJob,
} from "./jobs.ts";
import { serveFileWithRange, serveStoryFile } from "./media-http.ts";
import { collectMetrics, getActiveChild } from "./metrics.ts";
import { createStoryScaffold, detailStory, summarizeStory } from "./stories.ts";

const PORT = Number(process.env.PM_PORT ?? 3456);
const HOST = process.env.PM_HOST ?? "0.0.0.0";
const UI_PATH = join(ROOT_DIR, "ui", "index.html");
const LOCAL_VOICE_SAMPLES_DIR = join(ROOT_DIR, "local", "voice-samples");
const SDCARD_VOICE_SAMPLES_DIR = "/mnt/sdcard/Movies/pocket-montage/voice-samples";

let voicePreviewBusy = false;

function handleStream(): Response {
  const encoder = new TextEncoder();
  let timer: ReturnType<typeof setInterval> | null = null;
  const stream = new ReadableStream({
    start(controller) {
      const push = () => {
        try {
          const job = syncJobState();
          const logs = job ? detailStory(job.slug).logs : undefined;
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ metrics: collectMetrics(), job, logs })}\n\n`));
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
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" },
  });
}

function handleGetResources(): Response {
  const cfg = readJson<Partial<Config>>(CONFIG_PATH) ?? {};
  const voices = Object.entries(cfg.tts?.voices ?? {}).map(([name, v]) => {
    const modelAbs = resolve(ROOT_DIR, v.model);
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

  const themes = Object.entries(cfg.themes ?? {}).map(([name, t]) => ({
    name,
    bgm: t.bgm ? basename(t.bgm) : null,
    bgmUrl: t.bgm ? `/api/resources/file/bgm/${encodeURIComponent(basename(t.bgm))}` : null,
    bgmVolume: t.bgmVolume ?? null,
    saturation: t.saturation ?? null,
    contrast: t.contrast ?? null,
    brightness: t.brightness ?? 0,
  }));

  const prompts = [
    "prompts/image/style.txt",
    "prompts/image/defaults.json",
    "prompts/image/views.json",
    "prompts/storyboard.txt",
  ]
    .filter((rel) => existsSync(join(ROOT_DIR, rel)))
    .map((rel) => {
      const content = readFileSync(join(ROOT_DIR, rel), "utf-8");
      return { path: rel, sizeBytes: Buffer.byteLength(content, "utf-8"), content };
    });

  return Response.json({
    voices,
    samples: Array.from(sampleMap.values()).sort((a, b) => a.name.localeCompare(b.name)),
    bgm: listAudioDir(join(ROOT_DIR, "assets", "bgm"), "/api/resources/file/bgm"),
    sfx: listAudioDir(join(ROOT_DIR, "assets", "sfx"), "/api/resources/file/sfx"),
    themes,
    prompts,
    models: {
      tts: listModelDir(join(ROOT_DIR, "models", "tts")),
      llm: listModelDir(join(ROOT_DIR, "models", "llm")),
      img: listModelDir(join(ROOT_DIR, "models", "img")),
    },
    videoConfig: cfg.video ?? {},
  });
}

async function handlePreviewVoice(req: Request): Promise<Response> {
  const activeJob = getActiveJob();
  if (activeJob?.status === "running" && activeJob.kind === "render") {
    return Response.json({ error: "Cannot preview voice while a render job is running (sequential inference)." }, { status: 409 });
  }
  if (voicePreviewBusy) {
    return Response.json({ error: "Another voice preview is generating, please wait a second." }, { status: 409 });
  }
  const body = (await req.json().catch(() => ({}))) as { voice?: string; text?: string };
  const voiceName = String(body.voice ?? "").trim();
  const cfg = readJson<Partial<Config>>(CONFIG_PATH);
  const voiceCfg = cfg?.tts?.voices?.[voiceName];
  if (!voiceCfg) return Response.json({ error: `Unknown voice preset: ${voiceName}` }, { status: 404 });

  const modelAbs = resolve(ROOT_DIR, voiceCfg.model);
  const piperBin = resolve(ROOT_DIR, cfg?.bins?.piper ?? "./bin/piper/piper");
  if (!existsSync(modelAbs) || !existsSync(piperBin)) {
    return Response.json({ error: `Voice model or piper binary missing for ${voiceName}` }, { status: 404 });
  }
  const sampleText =
    typeof body.text === "string" && body.text.trim()
      ? body.text.trim().slice(0, 220)
      : "Once upon a cozy evening, tiny snowflakes twinkled softly over the sleepy village hill.";

  voicePreviewBusy = true;
  try {
    mkdirSync(LOCAL_VOICE_SAMPLES_DIR, { recursive: true });
    const safeName = voiceName.replace(/[^a-z0-9_-]/gi, "_");
    const outFile = `preview_${safeName}.wav`;
    const outWav = join(LOCAL_VOICE_SAMPLES_DIR, outFile);
    const { pitch } = await synthesizeVoiceover({
      piperBin,
      voice: { ...voiceCfg, model: modelAbs },
      text: sampleText,
      outPath: outWav,
      extraAudioFilters: ["aresample=44100"],
      mono: true,
    });
    return Response.json({
      ok: true,
      voice: voiceName,
      url: `/api/resources/file/sample/${encodeURIComponent(outFile)}?v=${Date.now()}`,
      lengthScale: voiceCfg.lengthScale,
      pitch,
    });
  } catch (err) {
    return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  } finally {
    voicePreviewBusy = false;
  }
}

async function handleRegenScene(slug: string, req: Request): Promise<Response> {
  if (getActiveJob()?.status === "running") {
    return Response.json({ error: `Already running ${getActiveJob()!.slug}` }, { status: 409 });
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
  const sb = readJson<Storyboard>(sbPath);
  const scene = sb?.scenes?.find((s) => s.id === sceneId);
  if (!sb || !scene) return Response.json({ error: `Scene ${sceneId} not found` }, { status: 404 });

  const cfg = readJson<Config>(CONFIG_PATH);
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

  if (typeof body.prompt === "string" && body.prompt.trim()) scene.visual_prompt = body.prompt.trim();
  if (body.view && ["back", "top", "side_hoodie", "over_shoulder", "scenic"].includes(body.view)) scene.view = body.view;
  const newSeed =
    Number.isInteger(body.seed) && Number(body.seed) >= 0
      ? Number(body.seed)
      : Math.floor(Math.random() * 900000) + 10000;
  scene.seed = newSeed;
  writeJson(sbPath, sb);

  const castMap = loadCast(join(dir, "cast.json"));
  const { prompt, negative } = buildImagePrompt(cfg.image, scene as Scene, castMap, sb.attributes, sb.title);
  const resolution = sb.resolution ?? "1080x1920";
  const [rw = 1080, rh = 1920] = resolution.split("x").map(Number);
  const isPortrait = rh > rw;
  const { width: imgW, height: imgH } = resolveWorkerImageSize(resolution, scene.motion, worker, cfg.image);
  const gen = resolveWorkerGenSettings(worker, cfg.image);

  const tag = padId(sceneId);
  const scenesDir = join(dir, "scenes");
  mkdirSync(scenesDir, { recursive: true });
  const outImg = join(scenesDir, `scene_${tag}.png`);
  const staleClip = join(scenesDir, `clip_${tag}.mp4`);

  const abort = new AbortController();
  const startedAtMs = Date.now();
  const estSec = Math.max(15, Math.round((gen.steps / 4) * (isPortrait && imgW >= 512 ? 32 : 20)));
  setStoryLogs(slug, [
    `[REMOTE] Offloading scene ${tag} to ${worker.name} (${worker.url})`,
    `[REMOTE] ${imgW}x${imgH}, steps=${gen.steps}, cfg=${gen.cfgScale}, ${gen.samplerName}/${gen.scheduler}, seed=${newSeed}`,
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
  setActiveJob(jobRef);

  let polling = false;
  const tick = setInterval(async () => {
    if (getActiveJob() !== jobRef || jobRef.status !== "running") {
      clearInterval(tick);
      return;
    }
    const elapsed = Math.max(1, Math.round((Date.now() - startedAtMs) / 1000));
    if (polling) return;
    polling = true;
    try {
      const prog = await getWorkerProgress(worker.url, 1500);
      if (getActiveJob() !== jobRef || jobRef.status !== "running") return;
      if (prog && prog.samplingSteps > 0) {
        jobRef.progressPct = Math.max(5, Math.min(95, Math.round(prog.progress * 100)));
        const stepEta = prog.progress > 0.05 && prog.progress < 1 ? Math.max(1, Math.round(elapsed / prog.progress - elapsed)) : undefined;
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
          prompt,
          negativePrompt: negative,
          width: imgW,
          height: imgH,
          steps: gen.steps,
          cfgScale: gen.cfgScale,
          seed: newSeed,
          samplerName: gen.samplerName,
          scheduler: gen.scheduler,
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
      if (getActiveJob() === jobRef) {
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
        if (getActiveJob() === jobRef) {
          jobRef.status = "stopped";
          jobRef.stage = "stopped";
          jobRef.message = `Scene ${tag} cancelled`;
        }
      } else {
        appendLog(slug, `[REMOTE] Failed scene ${tag}: ${msg}`);
        if (getActiveJob() === jobRef) {
          jobRef.status = "error";
          jobRef.stage = "error";
          jobRef.message = `Scene ${tag} failed: ${msg}`;
        }
      }
    }
  })();

  return Response.json({ ok: true, slug, sceneId, seed: newSeed, worker: worker.name, estSec, queued: true }, { status: 202 });
}

async function handleRequest(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;

  if (req.method === "GET" && (path === "/" || path === "/index.html")) {
    return new Response(Bun.file(UI_PATH), { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" } });
  }
  if ((req.method === "GET" || req.method === "HEAD") && (path === "/assets/logo.png" || path === "/favicon.ico" || path === "/favicon.png")) {
    const logoPath = join(ROOT_DIR, "assets", "logo.png");
    if (existsSync(logoPath)) {
      return new Response(Bun.file(logoPath), { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" } });
    }
    return new Response("Not found", { status: 404 });
  }
  if (req.method === "GET" && path === "/api/stream") return handleStream();
  if (req.method === "GET" && path === "/api/metrics") return Response.json({ metrics: collectMetrics(), job: syncJobState() });
  if (req.method === "GET" && path === "/api/characters") return Response.json({ characters: Object.values(loadCast()) });
  if (req.method === "GET" && path === "/api/resources") return handleGetResources();
  if (req.method === "POST" && path === "/api/resources/preview-voice") return handlePreviewVoice(req);

  if ((req.method === "GET" || req.method === "HEAD") && path.startsWith("/api/resources/file/")) {
    const m = path.match(/^\/api\/resources\/file\/(bgm|sfx|sample)\/([^/]+)$/);
    if (!m) return new Response("Not found", { status: 404 });
    const kind = m[1]!;
    const fileName = decodeURIComponent(m[2]!);
    if (fileName.includes("/") || fileName.includes("\\") || fileName.includes("..") || !/\.(wav|mp3|ogg|m4a)$/i.test(fileName)) {
      return new Response("Invalid file", { status: 400 });
    }
    const target =
      kind === "bgm"
        ? resolve(ROOT_DIR, "assets", "bgm", fileName)
        : kind === "sfx"
          ? resolve(ROOT_DIR, "assets", "sfx", fileName)
          : existsSync(resolve(LOCAL_VOICE_SAMPLES_DIR, fileName))
            ? resolve(LOCAL_VOICE_SAMPLES_DIR, fileName)
            : resolve(SDCARD_VOICE_SAMPLES_DIR, fileName);
    if (!existsSync(target) || !statSync(target).isFile()) return new Response("Not found", { status: 404 });
    return serveFileWithRange(req, target, url.searchParams.get("download") === "1");
  }

  // Workers API
  if (req.method === "GET" && path === "/api/workers") {
    const cfg = readJson<Partial<Config>>(CONFIG_PATH) ?? {};
    const workers = Array.isArray(cfg.image?.workers) ? cfg.image!.workers : [];
    const statuses = url.searchParams.get("probe") !== "0" && workers.length > 0 ? await probeAllWorkers(workers, 2500) : [];
    return Response.json({ workers, statuses });
  }
  if (req.method === "POST" && path === "/api/workers/probe") {
    const body = (await req.json().catch(() => ({}))) as { url?: string; name?: string };
    if (body.url?.trim()) {
      const status = await probeWorker({ id: "probe", name: body.name?.trim() || "Worker", url: body.url.trim(), enabled: true }, 2500);
      return Response.json({ status });
    }
    const cfg = readJson<Partial<Config>>(CONFIG_PATH) ?? {};
    const workers = Array.isArray(cfg.image?.workers) ? cfg.image!.workers : [];
    return Response.json({ statuses: await probeAllWorkers(workers, 2500) });
  }
  if (req.method === "POST" && path === "/api/workers") {
    const body = (await req.json().catch(() => ({}))) as { workers?: Array<Partial<SdWorkerConfig>> };
    if (!Array.isArray(body.workers)) return Response.json({ error: "workers array is required" }, { status: 400 });
    const existingCfg = readJson<Record<string, unknown> & { image?: Config["image"] }>(CONFIG_PATH) ?? {};
    const existingById = new Map((existingCfg.image?.workers ?? []).map((w) => [w.id, w]));
    const cleaned: SdWorkerConfig[] = [];
    const seenIds = new Set<string>();
    for (let i = 0; i < body.workers.length; i++) {
      const raw = body.workers[i]!;
      const guessId = String(raw.id ?? "").trim().toLowerCase().replace(/[^a-z0-9-_]+/g, "-");
      let entry: SdWorkerConfig | null;
      try {
        entry = normalizeWorkerConfig(raw, i, existingCfg.image, existingById.get(guessId), seenIds);
      } catch (err) {
        return Response.json({ error: `Invalid URL at row ${i + 1}: ${err instanceof Error ? err.message : String(err)}` }, { status: 400 });
      }
      if (entry) cleaned.push(entry);
    }
    const imageCfg = (existingCfg.image && typeof existingCfg.image === "object" ? existingCfg.image : {}) as Record<string, unknown>;
    imageCfg.workers = cleaned;
    existingCfg.image = imageCfg as unknown as Config["image"];
    writeJson(CONFIG_PATH, existingCfg);
    const statuses = cleaned.length > 0 ? await probeAllWorkers(cleaned, 2500) : [];
    return Response.json({ ok: true, workers: cleaned, statuses });
  }

  // Characters API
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
    writeJson(DEFAULT_CAST_PATH, { characters });
    return Response.json({ ok: true, character: characters[id] }, { status: 201 });
  }

  // Stories list
  if (req.method === "GET" && path === "/api/stories") {
    const cfg = readJson<Partial<Config>>(CONFIG_PATH);
    const slugs = readdirSync(STORIES_DIR, { withFileTypes: true })
      .filter((e) => e.isDirectory() && SLUG_RE.test(e.name))
      .map((e) => e.name)
      .sort()
      .reverse();
    return Response.json({
      stories: slugs.map(summarizeStory),
      themes: Object.keys(cfg?.themes ?? { forest: {} }),
      characters: Object.values(loadCast()),
      job: syncJobState(),
    });
  }

  // Auto-create & start render
  if (req.method === "POST" && path === "/api/stories/auto") {
    if (getActiveJob()?.status === "running") {
      return Response.json({ error: `Already running ${getActiveJob()!.slug}` }, { status: 409 });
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
    const castMap = loadCast();
    const allCast = Object.values(castMap);
    const explicitChar = body.characterId ? allCast.find((c) => c.id.toLowerCase() === body.characterId!.toLowerCase()) : undefined;
    const reqGroup =
      body.characterGroup && ["animals", "weather", "fruits", "friends"].includes(body.characterGroup)
        ? body.characterGroup
        : explicitChar?.group;
    const allSeeds = loadAutoStorySeeds();
    const seedPool = (reqGroup ? allSeeds.filter((s) => (s.group ?? "animals") === reqGroup) : allSeeds);
    const seed = (seedPool.length > 0 ? seedPool : allSeeds)[Math.floor(Math.random() * (seedPool.length || allSeeds.length))] ?? {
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
    const title = body.prompt?.trim() ? body.prompt.trim().split(/[.!?]/)[0]!.slice(0, 48).trim() || seed.title : seed.title;
    const slug = `${nextStoryNumber(STORIES_DIR)}-${slugify(title)}`;
    const resolution = body.resolution === "1920x1080" ? "1920x1080" : "1080x1920";
    const theme = (body.theme ?? seed.theme).trim() || "peaceful";
    const scenes = Number(body.scenes) >= 10 ? Math.min(30, Math.round(Number(body.scenes))) : 16;
    const candidates = Number(body.candidates) >= 1 ? Math.min(4, Number(body.candidates)) : 1;

    createStoryScaffold({ slug, title, resolution, theme, fps: 30, idea, characterId: pickedChar?.id, characterGroup: reqGroup ?? selected.group });
    const pid = launchRenderJob(slug, { prompt: idea, resolution, theme, group: reqGroup ?? selected.group, scenes, candidates });
    return Response.json({ ok: true, slug, title, character: pickedChar?.id ?? null, pid }, { status: 201 });
  }

  // Create story manually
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
    if (!SLUG_RE.test(slug)) return Response.json({ error: "Invalid slug (use lowercase letters, digits, - or _)" }, { status: 400 });
    if (existsSync(join(STORIES_DIR, slug))) return Response.json({ error: "Story already exists" }, { status: 409 });
    createStoryScaffold({
      slug,
      title: (body.title ?? slug).trim() || slug,
      resolution: body.resolution === "1920x1080" ? "1920x1080" : "1080x1920",
      theme: (body.theme ?? "forest").trim(),
      fps: Number(body.fps) > 0 ? Number(body.fps) : 30,
      idea: body.idea?.trim(),
      characterId: body.characterId?.trim() || undefined,
      characterGroup: body.characterGroup?.trim() || undefined,
    });
    return Response.json({ slug }, { status: 201 });
  }

  // Job controls
  if (req.method === "POST" && path === "/api/jobs/pause") {
    const activeJob = getActiveJob();
    if (!activeJob || activeJob.status !== "running") return Response.json({ ok: false, error: "No running job" }, { status: 404 });
    if (activeJob.kind !== "render") return Response.json({ ok: false, error: "Single-scene re-render cannot be paused mid-image" }, { status: 409 });
    writeFileSync(join(STORIES_DIR, activeJob.slug, ".pause"), `${new Date().toISOString()}\n`);
    activeJob.pauseRequested = true;
    appendLog(activeJob.slug, "[UI] Pause requested — will pause automatically after the current step finishes.");
    return Response.json({ ok: true, slug: activeJob.slug, pausing: true });
  }
  if (req.method === "POST" && path === "/api/jobs/cancel-pause") {
    const activeJob = getActiveJob();
    if (!activeJob || activeJob.status !== "running") return Response.json({ ok: false, error: "No running job" }, { status: 404 });
    const pauseFile = join(STORIES_DIR, activeJob.slug, ".pause");
    if (existsSync(pauseFile)) rmSync(pauseFile, { force: true });
    activeJob.pauseRequested = false;
    appendLog(activeJob.slug, "[UI] Pause cancelled — will keep going.");
    return Response.json({ ok: true, slug: activeJob.slug, pausing: false });
  }
  if (req.method === "POST" && path === "/api/jobs/stop") {
    const activeJob = getActiveJob();
    if (!activeJob || activeJob.status !== "running" || (!activeJob.proc && !activeJob.abort)) {
      return Response.json({ ok: false, error: "No running job" }, { status: 404 });
    }
    appendLog(activeJob.slug, "[UI] Stopping job...");
    if (activeJob.abort) activeJob.abort.abort();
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

  // Story routes
  const match = path.match(/^\/api\/stories\/([^/]+)(?:\/(.*))?$/);
  if (match) {
    const slug = decodeURIComponent(match[1]!);
    const sub = match[2] ?? "";
    if (!SLUG_RE.test(slug) || !existsSync(join(STORIES_DIR, slug))) {
      return Response.json({ error: "Story not found" }, { status: 404 });
    }

    if (req.method === "GET" && sub === "") return Response.json(detailStory(slug));
    if (req.method === "DELETE" && sub === "") {
      if (getActiveJob()?.status === "running" && getActiveJob()!.slug === slug) {
        return Response.json({ error: "Cannot delete while this story is rendering" }, { status: 409 });
      }
      const dir = resolve(STORIES_DIR, slug);
      if (!dir.startsWith(resolve(STORIES_DIR) + "/")) return Response.json({ error: "Invalid story path" }, { status: 400 });
      rmSync(dir, { recursive: true, force: true });
      clearStoryLogs(slug);
      if (getActiveJob()?.slug === slug) setActiveJob(null);
      return Response.json({ ok: true, deleted: slug });
    }
    if ((req.method === "GET" || req.method === "HEAD") && sub.startsWith("file/")) {
      return serveStoryFile(req, slug, decodeURIComponent(sub.slice(5)));
    }
    if (req.method === "POST" && sub === "render") {
      if (getActiveJob()?.status === "running") return Response.json({ error: `Already running ${getActiveJob()!.slug}` }, { status: 409 });
      const body = (await req.json().catch(() => ({}))) as Parameters<typeof launchRenderJob>[1];
      return Response.json({ ok: true, pid: launchRenderJob(slug, body) });
    }
    if (req.method === "POST" && sub === "resume") {
      if (getActiveJob()?.status === "running") return Response.json({ error: `Already running ${getActiveJob()!.slug}` }, { status: 409 });
      const pid = launchRenderJob(slug, {});
      appendLog(slug, "[UI] Resuming from last completed step...");
      return Response.json({ ok: true, slug, pid }, { status: 202 });
    }
    if (req.method === "PUT" && sub === "attributes") {
      const body = (await req.json().catch(() => ({}))) as { art_style?: string; palette?: string; setting?: string; outfit?: string };
      const sbPath = join(STORIES_DIR, slug, "storyboard.json");
      const sb = readJson<Record<string, unknown>>(sbPath);
      if (!sb) return Response.json({ error: "storyboard.json missing" }, { status: 404 });
      const attrs: Record<string, string> = {};
      for (const k of ["art_style", "palette", "setting", "outfit"] as const) {
        const v = body[k];
        if (typeof v === "string" && v.trim()) attrs[k] = v.trim();
      }
      sb.attributes = attrs;
      writeJson(sbPath, sb);
      return Response.json({ ok: true, attributes: attrs });
    }
    if (req.method === "POST" && sub === "regen-scene") return handleRegenScene(slug, req);
    if (req.method === "POST" && sub === "export") {
      const res = Bun.spawnSync(["bun", "run", "export.ts", "--project", join("stories", slug)], { cwd: ROOT_DIR });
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
      const tag = padId(sceneId);
      const dir = join(STORIES_DIR, slug);
      const src = join(dir, "scenes", "candidates", `scene_${tag}_c${candidate}.png`);
      const dest = join(dir, "scenes", `scene_${tag}.png`);
      const staleClip = join(dir, "scenes", `clip_${tag}.mp4`);
      if (!existsSync(src)) return Response.json({ error: "Candidate image missing" }, { status: 404 });
      copyFileSync(src, dest);
      if (existsSync(staleClip)) rmSync(staleClip, { force: true });
      const sbPath = join(dir, "storyboard.json");
      const sb = readJson<{ scenes?: Array<{ id: number; candidate?: number }> }>(sbPath);
      if (sb?.scenes) {
        const target = sb.scenes.find((s) => s.id === sceneId);
        if (target) target.candidate = candidate;
        writeJson(sbPath, sb);
      }
      return Response.json({ ok: true });
    }
  }

  return new Response("Not found", { status: 404 });
}

export function startServer(): void {
  mkdirSync(STORIES_DIR, { recursive: true });
  mkdirSync(join(ROOT_DIR, "characters"), { recursive: true });
  restorePausedJob();

  const server = Bun.serve({ hostname: HOST, port: PORT, idleTimeout: 120, fetch: handleRequest });
  console.log(`pocket-montage UI running at http://${HOST}:${server.port}`);
  console.log(`  local: http://127.0.0.1:${server.port}`);
}
