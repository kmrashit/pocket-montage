import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from "fs";
import { basename, join } from "path";
import { formatMB } from "../core/text.ts";

const EXPORT_DIR = process.env.EXPORT_DIR ?? "/mnt/sdcard/Movies/pocket-montage";

export function findTargetVideo(outDir: string, arg?: string): string {
  if (arg) {
    const direct = existsSync(arg) ? arg : join(outDir, arg);
    if (!existsSync(direct)) {
      throw new Error(`Video not found: ${arg}`);
    }
    return direct;
  }

  if (!existsSync(outDir)) {
    throw new Error(`Output directory missing: ${outDir}`);
  }

  const mp4s = readdirSync(outDir)
    .filter((f) => f.toLowerCase().endsWith(".mp4"))
    .map((f) => {
      const full = join(outDir, f);
      return { full, mtimeMs: statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  if (mp4s.length === 0) {
    throw new Error(`No .mp4 files found in ${outDir}`);
  }

  return mp4s[0]!.full;
}

export function exportProjectVideo(opts: { projectDir: string | null; videoArg?: string }): {
  destDir: string;
  exported: Array<{ path: string; sizeBytes: number }>;
} {
  const outDir = opts.projectDir ? join(opts.projectDir, "out") : "./out";
  const destDir = opts.projectDir ? join(EXPORT_DIR, basename(opts.projectDir)) : EXPORT_DIR;
  const srcVideo = findTargetVideo(outDir, opts.videoArg);
  const name = basename(srcVideo);
  const stem = name.replace(/\.mp4$/i, "");

  mkdirSync(destDir, { recursive: true });

  const files = [
    srcVideo,
    join(outDir, `${stem}.srt`),
    join(outDir, `${stem}_thumb.jpg`),
    join(outDir, "captions.srt"),
    join(outDir, "thumb.jpg"),
    join(outDir, "metadata.json"),
  ].filter((p, idx, arr) => existsSync(p) && arr.indexOf(p) === idx);

  const exported: Array<{ path: string; sizeBytes: number }> = [];
  console.log(`Exporting to ${destDir}:`);
  for (const src of files) {
    const dest = join(destDir, basename(src));
    copyFileSync(src, dest);
    const sizeBytes = statSync(dest).size;
    exported.push({ path: dest, sizeBytes });
    console.log(`  OK -> ${dest} (${formatMB(sizeBytes)})`);
  }
  return { destDir, exported };
}
