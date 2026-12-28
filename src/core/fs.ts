import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "fs";
import { extname, join } from "path";

export function readJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf-8")) as T;
  } catch {
    return null;
  }
}

export function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}

export function dirSize(dir: string): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) total += dirSize(full);
    else if (entry.isFile()) total += statSync(full).size;
  }
  return total;
}

export function listFiles(dir: string, extFilter?: string[]): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && (!extFilter || extFilter.includes(extname(e.name).toLowerCase())))
    .map((e) => e.name)
    .sort();
}

export function listAudioDir(
  dir: string,
  urlPrefix: string,
): Array<{ name: string; sizeBytes: number; mtimeMs: number; url: string }> {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /\.(wav|mp3|ogg|m4a)$/i.test(f) && !f.startsWith("_raw"))
    .sort()
    .map((name) => {
      const full = join(dir, name);
      const st = statSync(full);
      return {
        name,
        sizeBytes: st.size,
        mtimeMs: Math.round(st.mtimeMs),
        url: `${urlPrefix}/${encodeURIComponent(name)}?v=${Math.round(st.mtimeMs)}`,
      };
    });
}

export function listModelDir(dir: string): Array<{ name: string; sizeBytes: number }> {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => !f.startsWith("."))
    .sort()
    .map((name) => {
      const full = join(dir, name);
      const st = statSync(full);
      return { name, sizeBytes: st.isFile() ? st.size : dirSize(full) };
    });
}

export function nextStoryNumber(storiesDir: string): string {
  if (!existsSync(storiesDir)) return "001";
  const existing = readdirSync(storiesDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => Number((e.name.match(/^(\d+)-/) ?? [])[1] ?? 0));
  const max = existing.length ? Math.max(...existing) : 0;
  return String(max + 1).padStart(3, "0");
}
