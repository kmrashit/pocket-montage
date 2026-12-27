import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from "fs";
import { basename, join } from "path";

const EXPORT_DIR = process.env.EXPORT_DIR ?? "/mnt/sdcard/Movies/pocket-montage";

function getFlagValue(flag: string): string | null {
  const idx = Bun.argv.indexOf(flag);
  return idx !== -1 && Bun.argv[idx + 1] ? Bun.argv[idx + 1]! : null;
}

function findTargetVideo(outDir: string, arg?: string): string {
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

function formatMB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function main(): void {
  const projectDir = getFlagValue("--project");
  const outDir = projectDir ? join(projectDir, "out") : "./out";
  const destDir = projectDir ? join(EXPORT_DIR, basename(projectDir)) : EXPORT_DIR;

  const positional = Bun.argv.slice(2).filter((a, i, arr) => {
    if (a === "--project") return false;
    if (i > 0 && arr[i - 1] === "--project") return false;
    return !a.startsWith("--");
  });

  const srcVideo = findTargetVideo(outDir, positional[0]);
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

  console.log(`Exporting to ${destDir}:`);
  for (const src of files) {
    const dest = join(destDir, basename(src));
    copyFileSync(src, dest);
    console.log(`  OK -> ${dest} (${formatMB(statSync(dest).size)})`);
  }
}

try {
  main();
} catch (err) {
  console.error(`[ERROR] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
