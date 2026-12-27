import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from "fs";
import { basename, join } from "path";

const OUT_DIR = "./out";
const EXPORT_DIR = process.env.EXPORT_DIR ?? "/mnt/sdcard/Movies/pocket-montage";

function findTargetVideo(arg?: string): string {
  if (arg) {
    const direct = existsSync(arg) ? arg : join(OUT_DIR, arg);
    if (!existsSync(direct)) {
      throw new Error(`Video not found: ${arg}`);
    }
    return direct;
  }

  if (!existsSync(OUT_DIR)) {
    throw new Error(`Output directory missing: ${OUT_DIR}`);
  }

  const mp4s = readdirSync(OUT_DIR)
    .filter((f) => f.toLowerCase().endsWith(".mp4"))
    .map((f) => {
      const full = join(OUT_DIR, f);
      return { full, mtimeMs: statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  if (mp4s.length === 0) {
    throw new Error(`No .mp4 files found in ${OUT_DIR}`);
  }

  return mp4s[0]!.full;
}

function formatMB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function main(): void {
  const arg = Bun.argv[2];
  const srcVideo = findTargetVideo(arg);
  const name = basename(srcVideo);
  const stem = name.replace(/\.mp4$/i, "");

  mkdirSync(EXPORT_DIR, { recursive: true });

  const candidates = [
    srcVideo,
    join(OUT_DIR, `${stem}.srt`),
    join(OUT_DIR, `${stem}_thumb.jpg`),
  ].filter((p) => existsSync(p));

  console.log(`Exporting to ${EXPORT_DIR}:`);
  for (const src of candidates) {
    const dest = join(EXPORT_DIR, basename(src));
    copyFileSync(src, dest);
    const size = statSync(dest).size;
    console.log(`  OK -> ${dest} (${formatMB(size)})`);
  }
}

try {
  main();
} catch (err) {
  console.error(`[ERROR] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
