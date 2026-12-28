import { existsSync, readFileSync } from "fs";

export interface CmdResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export function hasBinary(cmd: string): boolean {
  return Bun.which(cmd) !== null;
}

export function getAvailableMemMB(): number | null {
  try {
    const meminfo = readFileSync("/proc/meminfo", "utf-8");
    const match = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB/m);
    return match ? Math.round(Number(match[1]) / 1024) : null;
  } catch {
    return null;
  }
}

export async function runCmd(cmd: string[], stdinText?: string): Promise<CmdResult> {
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

export async function getMediaDurationSec(filePath: string): Promise<number | null> {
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

export async function getStreamDurationSec(
  filePath: string,
  stream: "v:0" | "a:0",
): Promise<number | null> {
  if (!hasBinary("ffprobe") || !existsSync(filePath)) return null;
  const res = await runCmd([
    "ffprobe",
    "-v",
    "error",
    "-select_streams",
    stream,
    "-show_entries",
    "stream=duration",
    "-of",
    "default=noprint_wrappers=1:nokey=1",
    filePath,
  ]);
  const parsed = Number.parseFloat(res.stdout.trim());
  if (res.ok && Number.isFinite(parsed) && parsed > 0) return parsed;
  return stream === "v:0" ? getMediaDurationSec(filePath) : null;
}
