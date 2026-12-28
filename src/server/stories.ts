import { mkdirSync, statSync, writeFileSync } from "fs";
import { join } from "path";
import { loadCast, STORIES_DIR } from "../core/config.ts";
import { dirSize, listFiles, readJson, writeJson } from "../core/fs.ts";
import { loadPromptDefaults, selectCastForStory } from "../prompts/index.ts";
import { getActiveJob, getStoryLogs } from "./jobs.ts";

export function summarizeStory(slug: string) {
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

  const job = getActiveJob();
  let status = st?.status ?? (hasVideo ? "done" : "draft");
  let stage = st?.stage ?? (hasVideo ? "done" : "draft");
  let progressPct = typeof st?.progressPct === "number" ? st.progressPct : hasVideo ? 100 : 0;

  if (job?.status === "running" && job.slug === slug) {
    status = "running";
    stage = job.stage;
    progressPct = job.progressPct;
  } else if (status === "running") {
    status = "paused";
  }

  let elapsedSec: number | null = typeof st?.elapsedSec === "number" ? Math.round(st.elapsedSec) : null;
  if (elapsedSec === null && st?.startedAt && st?.updatedAt) {
    const span = (Date.parse(st.updatedAt) - Date.parse(st.startedAt)) / 1000;
    if (Number.isFinite(span) && span >= 0) elapsedSec = Math.round(span);
  }
  if (status === "running" && job?.slug === slug && job.startedAtMs > 0) {
    elapsedSec = Math.max(elapsedSec ?? 0, Math.max(0, Math.round((Date.now() - job.startedAtMs) / 1000)));
  }

  let etaSec: number | null = null;
  if (status === "done") etaSec = 0;
  else if (typeof st?.etaSec === "number" && st.etaSec >= 0) etaSec = Math.round(st.etaSec);
  else if (sceneCount > 0) {
    etaSec = Math.max(0, sceneCount - doneImages) * 40 + Math.max(0, sceneCount - doneAudio) * 2 + Math.max(0, sceneCount - doneClips) * 6 + 15;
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

export function detailStory(slug: string) {
  const dir = join(STORIES_DIR, slug);
  const outDir = join(dir, "out");
  return {
    ...summarizeStory(slug),
    storyboard: readJson<Record<string, unknown>>(join(dir, "storyboard.json")),
    state: readJson<Record<string, unknown>>(join(dir, "state.json")),
    cast: Object.values(loadCast(join(dir, "cast.json"))),
    outputs: listFiles(outDir).map((name) => {
      const s = statSync(join(outDir, name));
      return { name, size: s.size, mtimeMs: Math.round(s.mtimeMs) };
    }),
    metadata: readJson<Record<string, unknown>>(join(outDir, "metadata.json")),
    sceneImages: listFiles(join(dir, "scenes"), [".png", ".jpg", ".webp"]),
    candidates: listFiles(join(dir, "scenes", "candidates"), [".png", ".jpg", ".webp"]),
    audioFiles: listFiles(join(dir, "audio"), [".wav", ".mp3"]),
    logs: getStoryLogs(slug),
  };
}

export function createStoryScaffold(opts: {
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

  const allCast = loadCast();
  const chosenChar = opts.characterId ? allCast[opts.characterId.toLowerCase()] : undefined;
  const effectiveGroup = chosenChar?.group ?? opts.characterGroup;
  const selected = selectCastForStory(allCast, opts.idea ?? opts.title, opts.theme, { group: effectiveGroup, maxCount: 6 });
  const storyCast = chosenChar
    ? { [chosenChar.id]: chosenChar }
    : Object.fromEntries(selected.members.map((m) => [m.id, m]));
  const isScenicGroup = (chosenChar?.framing ?? selected.members[0]?.framing) === "scenic_object";
  const isPortraitGroup = (chosenChar?.framing ?? selected.members[0]?.framing) === "storybook_portrait";
  const styleDesc = isPortraitGroup
    ? "Storybook friends illustration (multi-character scenes allowed)"
    : isScenicGroup
      ? "Storybook scenic object (natural lighting)"
      : "Face-hidden animal storybook (back, top-down, side profile, over-the-shoulder)";

  writeFileSync(
    join(dir, "brief.md"),
    `# ${opts.title}\n\n- Format: ${opts.resolution}\n- Theme: ${opts.theme}\n- Character group: ${effectiveGroup ?? selected.group}\n- Visual Style: ${styleDesc}\n- Story idea: ${opts.idea ?? ""}\n`,
  );
  writeJson(join(dir, "cast.json"), { characters: storyCast });

  const lead = chosenChar?.id ?? selected.members[0]?.id ?? Object.keys(allCast)[0];
  const defaults = loadPromptDefaults();
  writeJson(join(dir, "storyboard.json"), {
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
  });
  return dir;
}
