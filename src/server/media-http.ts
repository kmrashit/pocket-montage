import { existsSync, readFileSync, statSync } from "fs";
import { basename, extname, resolve } from "path";
import { STORIES_DIR } from "../core/config.ts";

export function mimeFor(path: string): string {
  switch (extname(path).toLowerCase()) {
    case ".mp4": return "video/mp4";
    case ".png": return "image/png";
    case ".jpg":
    case ".jpeg": return "image/jpeg";
    case ".webp": return "image/webp";
    case ".wav": return "audio/wav";
    case ".mp3": return "audio/mpeg";
    case ".json": return "application/json";
    case ".srt": return "text/plain; charset=utf-8";
    default: return "application/octet-stream";
  }
}

export function serveFileWithRange(req: Request, target: string, download = false): Response {
  const file = Bun.file(target);
  const total = file.size;
  const headers: Record<string, string> = {
    "Content-Type": mimeFor(target),
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-cache",
  };
  if (download) headers["Content-Disposition"] = `attachment; filename="${basename(target)}"`;

  const range = req.headers.get("range");
  if (range) {
    const m = range.match(/^bytes=(\d*)-(\d*)$/);
    if (m) {
      const start = m[1] ? Number(m[1]) : 0;
      const end = m[2] ? Math.min(total - 1, Number(m[2])) : total - 1;
      if (start <= end && start < total) {
        headers["Content-Range"] = `bytes ${start}-${end}/${total}`;
        headers["Content-Length"] = String(end - start + 1);
        return new Response(file.slice(start, end + 1), { status: 206, headers });
      }
    }
  }

  headers["Content-Length"] = String(total);
  return new Response(file, { status: 200, headers });
}

export function serveStoryFile(req: Request, slug: string, relPath: string): Response {
  const baseDir = resolve(STORIES_DIR, slug);
  const target = resolve(baseDir, relPath);
  if (!target.startsWith(baseDir + "/") || !existsSync(target) || !statSync(target).isFile()) {
    return new Response("Not found", { status: 404 });
  }
  const url = new URL(req.url);
  const download = url.searchParams.get("download") === "1";

  if (!download && url.searchParams.get("vtt") === "1" && extname(target).toLowerCase() === ".srt") {
    const srt = readFileSync(target, "utf-8").replace(/\r\n/g, "\n");
    const vtt = "WEBVTT\n\n" + srt.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2");
    return new Response(vtt, {
      status: 200,
      headers: { "Content-Type": "text/vtt; charset=utf-8", "Cache-Control": "no-cache" },
    });
  }

  return serveFileWithRange(req, target, download);
}
