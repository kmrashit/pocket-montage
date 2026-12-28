import { existsSync } from "fs";
import { join } from "path";
import { runCmd } from "../core/process.ts";
import { padId, slugify } from "../core/text.ts";
import type { Config, ProjectPaths, Storyboard } from "../core/types.ts";

export function buildYoutubeMetadata(opts: {
  storyboard: Storyboard;
  finalName: string;
  stem: string;
  hasCaptions: boolean;
  hasThumb: boolean;
  themeKey?: string;
  totalDur: number;
  width: number;
  height: number;
  chapters: Array<{ time: string; label: string }>;
}) {
  const isShort = opts.height > opts.width;
  const themeTag = opts.themeKey
    ? `#${opts.themeKey.charAt(0).toUpperCase()}${opts.themeKey.slice(1).replace(/[^a-zA-Z0-9]/g, "")}`
    : "#Storytime";
  const hashtags = Array.from(
    new Set([
      "#KidsStories",
      "#MoralStory",
      opts.themeKey === "bedtime" || opts.themeKey === "peaceful" ? "#BedtimeStory" : "#AnimatedStory",
      ...(isShort ? ["#Shorts"] : []),
      themeTag === "#Storytime" ? "#Storytime" : themeTag,
    ]),
  ).slice(0, 5);
  const hookLines = opts.storyboard.scenes.slice(0, 2).map((s) => s.narration.trim()).join(" ");
  const endingLine =
    opts.storyboard.scenes.length > 2 ? opts.storyboard.scenes[opts.storyboard.scenes.length - 1]!.narration.trim() : "";
  const chapterBlock = opts.chapters.map((c) => `${c.time} ${c.label}`).join("\n");
  const description = [
    hookLines,
    endingLine && endingLine !== hookLines ? endingLine : "",
    chapterBlock ? `Chapters:\n${chapterBlock}` : "",
    hashtags.join(" "),
  ]
    .filter(Boolean)
    .join("\n\n");

  return {
    title: opts.storyboard.title,
    file: opts.finalName,
    captions: opts.hasCaptions ? `${opts.stem}.srt` : null,
    thumbnail: opts.hasThumb ? `${opts.stem}_thumb.jpg` : null,
    resolution: opts.storyboard.resolution,
    fps: opts.storyboard.fps,
    theme: opts.themeKey ?? "default",
    duration_sec: Number(opts.totalDur.toFixed(2)),
    madeForKids: true,
    chapters: opts.chapters,
    hashtags,
    description,
    fullNarration: opts.storyboard.scenes.map((s) => s.narration).join(" "),
    tags: [
      "kids story",
      "moral story",
      "storytime for kids",
      opts.themeKey === "bedtime" || opts.themeKey === "peaceful" ? "bedtime story for kids" : "animated story for kids",
      isShort ? "kids shorts" : "kids video",
      opts.themeKey ?? "animation",
    ].filter(Boolean),
    generatedAt: new Date().toISOString(),
  };
}

export async function writeOutputsMetadata(opts: {
  cfg: Config;
  storyboard: Storyboard;
  paths: ProjectPaths;
  finalName: string;
  srtEntries: string[];
  chapters: Array<{ time: string; label: string }>;
  totalDur: number;
  width: number;
  height: number;
  saturation: number;
  contrast: number;
  themeKey?: string;
}): Promise<void> {
  const stem = slugify(opts.storyboard.title);
  if (opts.srtEntries.length > 0) {
    await Bun.write(join(opts.paths.outDir, `${stem}.srt`), opts.srtEntries.join("\n"));
  }

  const firstImg = opts.storyboard.scenes[0]
    ? join(opts.paths.scenesDir, `scene_${padId(opts.storyboard.scenes[0].id)}.png`)
    : null;
  const hasThumb = Boolean(firstImg && existsSync(firstImg));
  if (hasThumb && firstImg) {
    const thumbW = opts.width >= opts.height ? 1280 : 1080;
    const thumbH = opts.width >= opts.height ? 720 : 1920;
    await runCmd([
      "ffmpeg",
      "-y",
      "-i",
      firstImg,
      "-vf",
      `scale=${thumbW}:${thumbH}:force_original_aspect_ratio=increase,crop=${thumbW}:${thumbH},eq=saturation=${opts.saturation.toFixed(2)}:contrast=${opts.contrast.toFixed(2)}`,
      "-frames:v",
      "1",
      "-q:v",
      "3",
      join(opts.paths.outDir, `${stem}_thumb.jpg`),
    ]);
  }

  if (opts.cfg.video.generateMetadata !== false) {
    const metadata = buildYoutubeMetadata({
      storyboard: opts.storyboard,
      finalName: opts.finalName,
      stem,
      hasCaptions: opts.srtEntries.length > 0,
      hasThumb,
      themeKey: opts.themeKey,
      totalDur: opts.totalDur,
      width: opts.width,
      height: opts.height,
      chapters: opts.chapters,
    });
    await Bun.write(join(opts.paths.outDir, "metadata.json"), JSON.stringify(metadata, null, 2) + "\n");
  }
}
