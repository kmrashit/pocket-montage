import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "fs";
import { basename, join } from "path";
import { loadCast, loadConfig, resolveProjectPaths } from "../core/config.ts";
import { getMediaDurationSec, getStreamDurationSec, hasBinary, runCmd } from "../core/process.ts";
import { formatChapterTime, formatSrtTime, padId, parseResolution, slugify } from "../core/text.ts";
import type { Config, ProjectPaths, RenderOptions, RenderState, Scene, Storyboard } from "../core/types.ts";
import { sendBundleToTelegram } from "../integrations/telegram.ts";
import { buildClipFfmpegArgs, buildExtractPcmArgs, buildMuxArgs, buildVideoFilter } from "../media/ffmpeg.ts";
import { resolveVoice, synthesizeVoiceover } from "../media/tts.ts";
import { probeAllWorkers, type SdWorkerConfig } from "../workers/sd-worker.ts";
import { buildPendingImageJobs, runRemoteImagePool } from "./images.ts";
import { writeOutputsMetadata } from "./metadata.ts";
import { runPreflight } from "./preflight.ts";
import {
  clearPauseFlag,
  createInitialState,
  isPauseRequested,
  markSceneCompleted,
  pauseAndExit,
  readPrevElapsedSec,
  writeState,
} from "./state.ts";
import { generateStoryboard, validateStoryboard } from "./storyboard.ts";

async function encodeSceneClip(opts: {
  cfg: Config;
  storyboard: Storyboard;
  scene: Scene;
  paths: ProjectPaths;
  width: number;
  height: number;
  saturation: number;
  contrast: number;
  brightness: number;
  sceneFadeSec: number;
  forceImages: boolean;
  rebuildClips: boolean;
}): Promise<{ ok: boolean; duration: number; clipPath: string }> {
  const tag = padId(opts.scene.id);
  const imgPath = join(opts.paths.scenesDir, `scene_${tag}.png`);
  const wavPath = join(opts.paths.audioDir, `scene_${tag}.wav`);
  const clipPath = join(opts.paths.scenesDir, `clip_${tag}.mp4`);
  if (!existsSync(imgPath)) {
    console.warn(`[SKIP] Scene ${tag}: no image at ${imgPath}.`);
    return { ok: false, duration: 0, clipPath };
  }

  const narrationDur = await getMediaDurationSec(wavPath);
  const rawDuration = narrationDur ? narrationDur + opts.cfg.video.narrationPadSec : opts.scene.duration_sec;
  const frames = Math.max(1, Math.ceil(rawDuration * opts.storyboard.fps));
  const duration = frames / opts.storyboard.fps;

  let isClipFresh =
    existsSync(clipPath) &&
    !opts.forceImages &&
    !opts.rebuildClips &&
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

  if (isClipFresh) return { ok: true, duration, clipPath };

  const vf = buildVideoFilter({
    motion: opts.scene.motion,
    width: opts.width,
    height: opts.height,
    fps: opts.storyboard.fps,
    frames,
    preScale: opts.cfg.video.zoomPreScale,
    saturation: opts.saturation,
    contrast: opts.contrast,
    brightness: opts.brightness,
    durationSec: duration,
    sceneFadeSec: opts.sceneFadeSec,
  });

  console.log(`\n[VFX] Building clip ${tag} (${duration.toFixed(2)}s, ${frames}f, ${opts.scene.motion}, sat=${opts.saturation})...`);
  const ffmpegArgs = buildClipFfmpegArgs({
    imgPath,
    wavPath,
    sfxPath: opts.scene.sfx,
    clipPath,
    vf,
    frames,
    duration,
    fps: opts.storyboard.fps,
    preset: opts.cfg.video.preset,
    crf: opts.cfg.video.crf,
    sfxVolume: opts.cfg.video.sfxVolume ?? 0.55,
  });

  const ff = await runCmd(["ffmpeg", ...ffmpegArgs]);
  if (!ff.ok) throw new Error(`ffmpeg failed on scene ${tag}: ${ff.stderr}`);
  return { ok: true, duration, clipPath };
}

export async function runRenderPipeline(options: RenderOptions): Promise<void> {
  const cfg = loadConfig();
  const paths = resolveProjectPaths(cfg, options.projectDir);

  runPreflight(cfg, paths);
  if (options.checkOnly) return;

  clearPauseFlag(paths.pausePath);
  const isResume = !options.regenImages && !options.prompt;
  const prevElapsedSec = readPrevElapsedSec(paths.statePath, isResume);
  const runStartMs = Date.now();
  const state: RenderState = createInitialState(prevElapsedSec);

  const updateElapsed = () => {
    state.elapsedSec = Math.max(0, Math.round(prevElapsedSec + (Date.now() - runStartMs) / 1000));
  };
  const writeTrackedState = () => {
    updateElapsed();
    writeState(paths.statePath, state);
  };

  try {
    // Stage 1: Storyboard planning
    if (options.prompt && !options.mergeOnly) {
      state.stage = "plan";
      state.message = "Generating storyboard via llama-cli...";
      writeState(paths.statePath, state);
      await generateStoryboard(cfg, paths, options.prompt, {
        resolution: options.resolution,
        theme: options.theme,
        targetScenes: options.targetScenes,
        group: options.group,
      });
      if (options.planOnly) {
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
    const totalScenes = storyboard.scenes.length;

    state.totalScenes = totalScenes;
    writeState(paths.statePath, state);

    const candidateCount = options.candidates ? Math.max(1, options.candidates) : Math.max(1, cfg.image.candidates);
    const isCandMode = candidateCount > 1 || options.candidatesOnly;

    const themeKey = (options.theme ?? storyboard.theme)?.trim().toLowerCase();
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

    if (!options.mergeOnly) {
      // Stage 2: Voiceover (TTS) for ALL scenes before image/VFX stages
      if (existsSync(cfg.bins.piper)) {
        for (let idx = 0; idx < totalScenes; idx++) {
          const scene = storyboard.scenes[idx]!;
          const tag = padId(scene.id);
          const wavPath = join(paths.audioDir, `scene_${tag}.wav`);
          if (existsSync(wavPath)) continue;

          if (isPauseRequested(paths.pausePath)) {
            pauseAndExit(paths, state, `Paused during voiceover before scene ${tag} (${idx}/${totalScenes} audio ready). Click Continue to resume.`);
            return;
          }

          const { name, voice } = resolveVoice(cfg, scene.speaker, cast);
          if (!existsSync(voice.model)) {
            console.warn(`[SKIP] Scene ${tag}: missing TTS model ${voice.model}`);
            continue;
          }

          state.currentScene = scene.id;
          state.stage = "tts";
          state.progressPct = Math.round(((idx + 0.5) / totalScenes) * 10);
          state.message = `Synthesizing voice for scene ${tag} (${idx + 1}/${totalScenes}, ${name})...`;
          writeState(paths.statePath, state);
          console.log(`\n[TTS] Synthesizing scene ${tag} (voice=${name}, scale=${voice.lengthScale}, pitch=${(voice.pitch ?? 1).toFixed(2)})...`);
          await synthesizeVoiceover({ piperBin: cfg.bins.piper, voice, text: scene.narration, outPath: wavPath });

          if (isPauseRequested(paths.pausePath)) {
            pauseAndExit(paths, state, `Paused after scene ${tag} voiceover (${idx + 1}/${totalScenes} audio ready). Click Continue to resume.`);
            return;
          }
        }
      }

      // Stage 3: Remote SDXL-Lightning image generation overlapped with sequential local FFmpeg clips
      const configuredWorkers = (cfg.image.workers ?? []).filter((w) => w.enabled && w.url?.trim());
      const totalImgJobs = Math.max(1, totalScenes * (isCandMode ? candidateCount : 1));
      const { pendingJobs, alreadyDone } = buildPendingImageJobs({
        cfg,
        storyboard,
        cast,
        paths,
        isCandMode,
        candidateCount,
        forceImages: options.regenImages,
      });

      let doneImgJobs = alreadyDone;
      const overlapVfx = !options.candidatesOnly && !isCandMode;
      const readyClipQueue: number[] = [];
      const queuedClipSet = new Set<number>();
      let doneClipJobs = 0;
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
          const imgPath = join(paths.scenesDir, `scene_${padId(storyboard.scenes[idx]!.id)}.png`);
          if (existsSync(imgPath) && !options.regenImages) enqueueClip(idx);
        }
      }

      const onlineWorkers: SdWorkerConfig[] = [];
      if (pendingJobs.length > 0) {
        if (configuredWorkers.length === 0) {
          pauseAndExit(paths, state, `Paused — no remote SD workers configured (${pendingJobs.length} image(s) left). Add one in UI -> Workers and click Continue.`);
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
          pauseAndExit(paths, state, `Paused — remote SD worker(s) offline (${pendingJobs.length} image(s) left). Start sd-server.exe and click Continue.`);
          return;
        }
      }

      let sessionImgDone = 0;
      let sessionImgSec = 0;
      let aliveWorkers = Math.max(1, onlineWorkers.length);
      const activeRemoteInfo = new Map<string, string>();

      const updatePipelineState = () => {
        const remImgs = Math.max(0, totalImgJobs - doneImgJobs);
        const avg = sessionImgDone > 0 ? sessionImgSec / sessionImgDone : 35;
        const imgPct = (doneImgJobs / totalImgJobs) * (overlapVfx ? 55 : 65);
        const clipPct = overlapVfx ? (doneClipJobs / Math.max(1, totalScenes)) * 27 : 0;
        state.stage = doneImgJobs < totalImgJobs ? "img" : "vfx";
        state.progressPct = Math.min(92, Math.round(10 + imgPct + clipPct));
        state.etaSec = Math.round((remImgs * avg) / Math.max(1, aliveWorkers) + (overlapVfx ? Math.max(0, (totalScenes - doneClipJobs) * 2) : 0));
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

      const imageLane = runRemoteImagePool({
        cfg,
        storyboard,
        workers: onlineWorkers,
        pendingJobs,
        isPauseRequested: () => isPauseRequested(paths.pausePath),
        shouldAbort: () => Boolean(pipelineError || pausedPipeline),
        onJobStart: (w, job) => {
          activeRemoteInfo.set(w.id, `${w.name} #${job.tag}`);
          state.currentScene = job.scene.id;
          updatePipelineState();
        },
        onJobProgress: (w, job, step, steps, secNow) => {
          activeRemoteInfo.set(w.id, `${w.name} #${job.tag} step ${step}/${steps} (${secNow}s)`);
          updatePipelineState();
        },
        onJobDone: (w, job, sec) => {
          activeRemoteInfo.delete(w.id);
          sessionImgSec += sec;
          sessionImgDone++;
          doneImgJobs++;
          const sceneIdx = storyboard.scenes.findIndex((s) => s.id === job.scene.id);
          if (sceneIdx >= 0) enqueueClip(sceneIdx);
          updatePipelineState();
        },
        onWorkerFailed: (w, _job, remainingCount, shouldPause) => {
          activeRemoteInfo.delete(w.id);
          aliveWorkers = Math.max(1, aliveWorkers - 1);
          if (shouldPause) {
            pausedPipeline = true;
            pauseReason = isPauseRequested(paths.pausePath)
              ? `Paused cleanly after worker disconnected (img ${doneImgJobs}/${totalImgJobs}, clip ${doneClipJobs}/${totalScenes} ready). Click Continue to resume.`
              : `Paused — remote SD worker disconnected (${remainingCount} image(s) left). Click Continue when ready.`;
          }
        },
      }).finally(() => {
        imagesFinished = true;
      });

      const clipLane = (async () => {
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
          const scene = storyboard.scenes[idx]!;
          activeClipTag = padId(scene.id);
          updatePipelineState();
          try {
            const res = await encodeSceneClip({
              cfg,
              storyboard,
              scene,
              paths,
              width,
              height,
              saturation,
              contrast,
              brightness,
              sceneFadeSec,
              forceImages: options.regenImages,
              rebuildClips: options.rebuildClips,
            });
            if (res.ok) {
              doneClipJobs++;
              markSceneCompleted(state, scene.id);
            }
          } catch (err) {
            pipelineError = err;
            break;
          } finally {
            activeClipTag = null;
          }
        }
      })();

      await Promise.all([imageLane, clipLane]);
      if (pipelineError) throw pipelineError;
      if (pausedPipeline || isPauseRequested(paths.pausePath)) {
        pauseAndExit(
          paths,
          state,
          pauseReason ?? `Paused cleanly (img ${doneImgJobs}/${totalImgJobs}, clip ${doneClipJobs}/${totalScenes} ready). Click Continue to resume.`,
        );
        return;
      }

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
          if (options.candidatesOnly) markSceneCompleted(state, scene.id);
        }
        if (options.candidatesOnly) {
          state.status = "done";
          state.stage = "done";
          state.currentScene = null;
          state.progressPct = 100;
          state.message = `Generated candidates in ${paths.candidatesDir}`;
          writeState(paths.statePath, state);
          console.log(`\nCandidate images ready in ${paths.candidatesDir}. Set "candidate": N in storyboard.json, then run "bun run render".`);
          return;
        }
      }
    }

    // Stage 4: Ensure all clips exist and collect SRT + chapter timings
    const clipPaths: string[] = [];
    const srtEntries: string[] = [];
    const chapters: Array<{ time: string; label: string }> = [];
    let cursorSec = 0;

    for (let idx = 0; idx < totalScenes; idx++) {
      const scene = storyboard.scenes[idx]!;
      const tag = padId(scene.id);
      if (isPauseRequested(paths.pausePath)) {
        pauseAndExit(paths, state, `Paused before encoding clip ${tag} (${state.completedScenes.length}/${totalScenes} done). Click Continue to resume.`);
        return;
      }

      state.stage = "vfx";
      state.progressPct = 75 + Math.round((idx / totalScenes) * 17);
      state.message = `Checking clip ${tag} (${idx + 1}/${totalScenes})...`;
      writeState(paths.statePath, state);

      const res = await encodeSceneClip({
        cfg,
        storyboard,
        scene,
        paths,
        width,
        height,
        saturation,
        contrast,
        brightness,
        sceneFadeSec,
        forceImages: false,
        rebuildClips: options.rebuildClips,
      });
      if (!res.ok) continue;

      clipPaths.push(res.clipPath);
      const actualDur = (await getStreamDurationSec(res.clipPath, "v:0")) ?? res.duration;
      chapters.push({ time: formatChapterTime(cursorSec), label: `Scene ${scene.id}` });
      srtEntries.push(`${srtEntries.length + 1}\n${formatSrtTime(cursorSec)} --> ${formatSrtTime(cursorSec + actualDur)}\n${scene.narration}\n`);
      cursorSec += actualDur;
      markSceneCompleted(state, scene.id);
      state.progressPct = 75 + Math.round(((idx + 1) / totalScenes) * 17);
      writeState(paths.statePath, state);
    }

    if (clipPaths.length === 0) {
      state.status = "done";
      state.stage = "done";
      state.currentScene = null;
      state.message = "No scene clips were built.";
      writeState(paths.statePath, state);
      console.log("\nNo scene clips were built. Add scene PNGs or enable a remote sd-server worker.");
      return;
    }

    if (height > width && cursorSec > 179) {
      console.warn(`[WARN] Portrait video duration is ${cursorSec.toFixed(1)}s (> 179s YouTube Shorts 3-min limit).`);
    }

    // Stage 5: Concat video + sample-exact PCM audio + optional ducked BGM + loudnorm
    state.stage = "mux";
    state.currentScene = null;
    state.progressPct = 94;
    state.message = "Assembling final video and mixing audio...";
    writeState(paths.statePath, state);

    const listPath = join(paths.scenesDir, "concat.txt");
    await Bun.write(listPath, clipPaths.map((p) => `file '${basename(p)}'`).join("\n") + "\n");
    const rawConcatPath = join(paths.scenesDir, "concat_raw.mp4");
    const concatRes = await runCmd(["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", listPath, "-c", "copy", "-an", rawConcatPath]);
    if (!concatRes.ok) throw new Error(`ffmpeg concat failed: ${concatRes.stderr}`);

    const joinedPcmPath = join(paths.scenesDir, "joined_audio.pcm");
    const tmpClipPcm = join(paths.scenesDir, "tmp_clip.pcm");
    if (existsSync(joinedPcmPath)) rmSync(joinedPcmPath, { force: true });

    let joinedDur = 0;
    for (const cp of clipPaths) {
      const clipVidDur = (await getStreamDurationSec(cp, "v:0")) ?? 0;
      if (clipVidDur <= 0) continue;
      const hasAud = (await getStreamDurationSec(cp, "a:0")) !== null;
      const ex = await runCmd(buildExtractPcmArgs({ clipPath: hasAud ? cp : null, outPcmPath: tmpClipPcm, durationSec: clipVidDur }));
      if (!ex.ok) throw new Error(`ffmpeg audio extract failed on ${basename(cp)}: ${ex.stderr}`);
      appendFileSync(joinedPcmPath, readFileSync(tmpClipPcm));
      joinedDur += clipVidDur;
    }
    rmSync(tmpClipPcm, { force: true });

    const totalDur = (await getStreamDurationSec(rawConcatPath, "v:0")) ?? (joinedDur > 0 ? joinedDur : cursorSec);
    const finalName = `${slugify(storyboard.title)}.mp4`;
    const finalPath = join(paths.outDir, finalName);
    const hasBgm = Boolean(bgmPath && existsSync(bgmPath));
    if (bgmPath && !hasBgm) console.warn(`[WARN] BGM file not found (${bgmPath}); rendering without music.`);

    console.log(
      `\n[MUX] Assembling ${finalPath}${hasBgm ? ` with BGM (${basename(bgmPath!)}, vol=${bgmVolume})` : ""}${cfg.video.loudnorm ? " + loudnorm" : ""}...`,
    );
    const muxArgs = buildMuxArgs({
      rawConcatPath,
      joinedPcmPath,
      finalPath,
      totalDur,
      bgmPath: hasBgm ? bgmPath : null,
      bgmVolume,
      bgmFadeSec: cfg.video.bgmFadeSec,
      loudnorm: cfg.video.loudnorm,
    });
    const mux = await runCmd(["ffmpeg", ...muxArgs]);
    rmSync(joinedPcmPath, { force: true });
    if (!mux.ok) throw new Error(`ffmpeg mux failed: ${mux.stderr}`);

    await writeOutputsMetadata({
      cfg,
      storyboard,
      paths,
      finalName,
      srtEntries,
      chapters,
      totalDur,
      width,
      height,
      saturation,
      contrast,
      themeKey,
    });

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
