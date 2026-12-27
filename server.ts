import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { basename, extname, join, resolve } from "path";

const PORT = Number(process.env.PM_PORT ?? 3456);
const HOST = process.env.PM_HOST ?? "0.0.0.0";
const ROOT = process.cwd();
const EPISODES_DIR = join(ROOT, "episodes");
const UI_PATH = join(ROOT, "ui", "index.html");
const CONFIG_PATH = process.env.PM_CONFIG ?? join(ROOT, "config.json");
const SLUG_RE = /^[a-z0-9][a-z0-9-_]*$/;

interface ActiveJob {
  slug: string;
  pid: number;
  status: "running" | "done" | "error" | "stopped";
  stage: string;
  progressPct: number;
  message: string;
  startedAtMs: number;
  proc?: ReturnType<typeof Bun.spawn>;
  child?: { pid: number; comm: string; rssMB: number; cpuPct: number } | null;
}

let activeJob: ActiveJob | null = null;
const episodeLogs = new Map<string, string[]>();
let prevCpu: { idle: number; total: number } | null = null;

function appendLog(slug: string, line: string): void {
  const clean = line.replace(/\r/g, "").trimEnd();
  if (!clean) return;
  let arr = episodeLogs.get(slug);
  if (!arr) {
    arr = [];
    episodeLogs.set(slug, arr);
  }
  arr.push(clean);
  if (arr.length > 250) arr.splice(0, arr.length - 250);
}

function readJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf-8")) as T;
  } catch {
    return null;
  }
}

function dirSize(dir: string): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) total += dirSize(full);
    else if (entry.isFile()) total += statSync(full).size;
  }
  return total;
}

function listFiles(dir: string, extFilter?: string[]): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && (!extFilter || extFilter.includes(extname(e.name).toLowerCase())))
    .map((e) => e.name)
    .sort();
}

function getCpuPct(): number {
  try {
    const line = readFileSync("/proc/stat", "utf-8").split("\n")[0] ?? "";
    const parts = line.trim().split(/\s+/).slice(1).map(Number);
    const idle = (parts[3] ?? 0) + (parts[4] ?? 0);
    const total = parts.reduce((a, b) => a + b, 0);
    if (!prevCpu) {
      prevCpu = { idle, total };
      return 0;
    }
    const dIdle = idle - prevCpu.idle;
    const dTotal = total - prevCpu.total;
    prevCpu = { idle, total };
    if (dTotal <= 0) return 0;
    return Math.round(((dTotal - dIdle) / dTotal) * 100);
  } catch {
    return 0;
  }
}

function getDiskStats(): { diskTotalGB: number; diskUsedGB: number; diskFreeGB: number } {
  try {
    const res = Bun.spawnSync(["df", "-k", ROOT]);
    const lines = res.stdout.toString().trim().split("\n");
    const cols = (lines[1] ?? "").trim().split(/\s+/);
    const totalKB = Number(cols[1] ?? 0);
    const usedKB = Number(cols[2] ?? 0);
    const availKB = Number(cols[3] ?? 0);
    return {
      diskTotalGB: Math.round(totalKB / 1048576),
      diskUsedGB: Math.round(usedKB / 1048576),
      diskFreeGB: Math.round(availKB / 1048576),
    };
  } catch {
    return { diskTotalGB: 0, diskUsedGB: 0, diskFreeGB: 0 };
  }
}

function getActiveChild(parentPid: number): { pid: number; comm: string; rssMB: number; cpuPct: number } | null {
  try {
    const res = Bun.spawnSync(["ps", "-o", "pid=,rss=,pcpu=,comm=", "--ppid", String(parentPid)]);
    const line = res.stdout.toString().trim().split("\n").filter(Boolean).pop();
    if (!line) return null;
    const parts = line.trim().split(/\s+/);
    return {
      pid: Number(parts[0] ?? 0),
      rssMB: Math.round(Number(parts[1] ?? 0) / 1024),
      cpuPct: Math.round(Number(parts[2] ?? 0)),
      comm: parts[3] ?? "proc",
    };
  } catch {
    return null;
  }
}

function collectMetrics() {
  const mem = readFileSync("/proc/meminfo", "utf-8");
  const grab = (k: string) => {
    const m = mem.match(new RegExp(`^${k}:\\s+(\\d+)\\s+kB`, "m"));
    return m ? Math.round(Number(m[1]) / 1024) : 0;
  };
  const memTotalMB = grab("MemTotal");
  const memAvailMB = grab("MemAvailable");
  const swapTotalMB = grab("SwapTotal");
  const swapFreeMB = grab("SwapFree");
  const loadAvg = readFileSync("/proc/loadavg", "utf-8").trim().split(/\s+/).slice(0, 3).join(" ");
  const cpuCores = navigator.hardwareConcurrency || 8;
  return {
    memTotalMB,
    memAvailMB,
    memUsedMB: Math.max(0, memTotalMB - memAvailMB),
    swapTotalMB,
    swapUsedMB: Math.max(0, swapTotalMB - swapFreeMB),
    cpuPct: getCpuPct(),
    cpuCores,
    loadAvg,
    ...getDiskStats(),
  };
}

function syncJobState(): Omit<ActiveJob, "proc"> | null {
  if (!activeJob) return null;
  if (activeJob.status === "running") {
    const st = readJson<{ stage?: string; progressPct?: number; message?: string }>(
      join(EPISODES_DIR, activeJob.slug, "state.json"),
    );
    if (st) {
      if (st.stage) activeJob.stage = st.stage;
      if (typeof st.progressPct === "number") activeJob.progressPct = st.progressPct;
      if (st.message) activeJob.message = st.message;
    }
    activeJob.child = getActiveChild(activeJob.pid);
  }
  const { proc: _p, ...pub } = activeJob;
  return pub;
}

function summarizeEpisode(slug: string) {
  const dir = join(EPISODES_DIR, slug);
  const sb = readJson<{ title?: string; resolution?: string; theme?: string; fps?: number; scenes?: unknown[] }>(
    join(dir, "storyboard.json"),
  );
  const st = readJson<{ status?: string; progressPct?: number; stage?: string; message?: string }>(
    join(dir, "state.json"),
  );
  const outputs = listFiles(join(dir, "out"), [".mp4"]);
  const hasVideo = outputs.length > 0;
  let status = st?.status ?? (hasVideo ? "done" : "draft");
  if (activeJob?.status === "running" && activeJob.slug === slug) {
    status = "running";
  } else if (status === "running") {
    status = "idle";
  }
  return {
    slug,
    title: sb?.title ?? slug,
    resolution: sb?.resolution ?? "1080x1920",
    theme: sb?.theme ?? "default",
    fps: sb?.fps ?? 30,
    sceneCount: Array.isArray(sb?.scenes) ? sb!.scenes.length : 0,
    status,
    progressPct: typeof st?.progressPct === "number" ? st.progressPct : hasVideo ? 100 : 0,
    stage: st?.stage ?? (hasVideo ? "done" : "draft"),
    hasVideo,
    totalBytes: dirSize(dir),
  };
}

function detailEpisode(slug: string) {
  const dir = join(EPISODES_DIR, slug);
  const sb = readJson<Record<string, unknown>>(join(dir, "storyboard.json"));
  const st = readJson<Record<string, unknown>>(join(dir, "state.json"));
  const castRaw = readJson<{ characters?: Record<string, unknown> } | Record<string, unknown>>(join(dir, "cast.json"));
  const castObj = castRaw && "characters" in castRaw && castRaw.characters ? castRaw.characters : castRaw;
  const cast = castObj && typeof castObj === "object" ? Object.values(castObj) : [];
  const outDir = join(dir, "out");
  const outputs = listFiles(outDir).map((name) => {
    const s = statSync(join(outDir, name));
    return { name, size: s.size, mtimeMs: Math.round(s.mtimeMs) };
  });
  return {
    ...summarizeEpisode(slug),
    storyboard: sb,
    state: st,
    cast,
    outputs,
    sceneImages: listFiles(join(dir, "scenes"), [".png", ".jpg", ".webp"]),
    candidates: listFiles(join(dir, "scenes", "candidates"), [".png", ".jpg", ".webp"]),
    audioFiles: listFiles(join(dir, "audio"), [".wav", ".mp3"]),
    logs: episodeLogs.get(slug) ?? [],
  };
}

function mimeFor(path: string): string {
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

function serveEpisodeFile(req: Request, slug: string, relPath: string): Response {
  const baseDir = resolve(EPISODES_DIR, slug);
  const target = resolve(baseDir, relPath);
  if (!target.startsWith(baseDir + "/") || !existsSync(target) || !statSync(target).isFile()) {
    return new Response("Not found", { status: 404 });
  }
  const url = new URL(req.url);
  const download = url.searchParams.get("download") === "1";

  // Serve .srt as WebVTT on-the-fly for native HTML5 <video><track> playback in UI
  if (!download && url.searchParams.get("vtt") === "1" && extname(target).toLowerCase() === ".srt") {
    const srt = readFileSync(target, "utf-8").replace(/\r\n/g, "\n");
    const vtt = "WEBVTT\n\n" + srt.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2");
    return new Response(vtt, {
      status: 200,
      headers: {
        "Content-Type": "text/vtt; charset=utf-8",
        "Cache-Control": "no-cache",
      },
    });
  }

  const file = Bun.file(target);
  const total = file.size;
  const headers: Record<string, string> = {
    "Content-Type": mimeFor(target),
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-cache",
  };
  if (download) {
    headers["Content-Disposition"] = `attachment; filename="${basename(target)}"`;
  }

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

function pipeLines(stream: ReadableStream<Uint8Array> | null, slug: string): void {
  if (!stream) return;
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  (async () => {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const l of lines) appendLog(slug, l);
    }
    if (buf) appendLog(slug, buf);
  })().catch(() => {});
}

mkdirSync(EPISODES_DIR, { recursive: true });

const server = Bun.serve({
  hostname: HOST,
  port: PORT,
  idleTimeout: 120,
  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname;

    // Dashboard UI
    if (req.method === "GET" && (path === "/" || path === "/index.html")) {
      return new Response(Bun.file(UI_PATH), {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" },
      });
    }

    // Live SSE stream (resources + job status + logs)
    if (req.method === "GET" && path === "/api/stream") {
      const encoder = new TextEncoder();
      let timer: ReturnType<typeof setInterval> | null = null;
      const stream = new ReadableStream({
        start(controller) {
          const push = () => {
            try {
              const job = syncJobState();
              const logs = job ? episodeLogs.get(job.slug) ?? [] : undefined;
              const payload = JSON.stringify({ metrics: collectMetrics(), job, logs });
              controller.enqueue(encoder.encode(`data: ${payload}\n\n`));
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
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        },
      });
    }

    // Snapshot metrics API
    if (req.method === "GET" && path === "/api/metrics") {
      return Response.json({ metrics: collectMetrics(), job: syncJobState() });
    }

    // List episodes
    if (req.method === "GET" && path === "/api/episodes") {
      const cfg = readJson<{ themes?: Record<string, unknown> }>(CONFIG_PATH);
      const slugs = readdirSync(EPISODES_DIR, { withFileTypes: true })
        .filter((e) => e.isDirectory() && SLUG_RE.test(e.name))
        .map((e) => e.name)
        .sort()
        .reverse();
      return Response.json({
        episodes: slugs.map(summarizeEpisode),
        themes: Object.keys(cfg?.themes ?? { forest: {} }),
        job: syncJobState(),
      });
    }

    // Create new episode
    if (req.method === "POST" && path === "/api/episodes") {
      const body = (await req.json()) as { slug?: string; title?: string; resolution?: string; theme?: string; fps?: number };
      const slug = (body.slug ?? "").trim().toLowerCase();
      if (!SLUG_RE.test(slug)) {
        return Response.json({ error: "Invalid slug (use lowercase letters, digits, - or _)" }, { status: 400 });
      }
      const dir = join(EPISODES_DIR, slug);
      if (existsSync(dir)) {
        return Response.json({ error: "Episode already exists" }, { status: 409 });
      }
      mkdirSync(join(dir, "scenes", "candidates"), { recursive: true });
      mkdirSync(join(dir, "audio"), { recursive: true });
      mkdirSync(join(dir, "out"), { recursive: true });
      const title = (body.title ?? slug).trim() || slug;
      const resolution = body.resolution === "1920x1080" ? "1920x1080" : "1080x1920";
      const theme = (body.theme ?? "forest").trim();
      const fps = Number(body.fps) > 0 ? Number(body.fps) : 30;
      writeFileSync(
        join(dir, "brief.md"),
        `# ${title}\n\n- Format: ${resolution}\n- Theme: ${theme}\n- Moral / Goal: \n- Story idea: \n`,
      );
      writeFileSync(join(dir, "cast.json"), JSON.stringify({ characters: {} }, null, 2) + "\n");
      writeFileSync(
        join(dir, "storyboard.json"),
        JSON.stringify(
          {
            title,
            resolution,
            fps,
            theme,
            scenes: [
              {
                id: 1,
                speaker: "narrator",
                narration: "Once upon a time, a new adventure began.",
                visual_prompt: "cozy sunlit forest path, gentle morning mist",
                motion: "zoom_in",
                duration_sec: 4,
              },
            ],
          },
          null,
          2,
        ) + "\n",
      );
      return Response.json({ slug }, { status: 201 });
    }

    // Stop active render job (and any running inference child)
    if (req.method === "POST" && path === "/api/jobs/stop") {
      if (!activeJob || activeJob.status !== "running" || !activeJob.proc) {
        return Response.json({ ok: false, error: "No running job" }, { status: 404 });
      }
      appendLog(activeJob.slug, "[UI] Stopping job...");
      const child = getActiveChild(activeJob.pid);
      if (child?.pid) {
        try { process.kill(child.pid, "SIGTERM"); } catch {}
      }
      activeJob.proc.kill();
      activeJob.status = "stopped";
      activeJob.message = "Stopped by user";
      return Response.json({ ok: true });
    }

    // Episode-specific routes
    const match = path.match(/^\/api\/episodes\/([^/]+)(?:\/(.*))?$/);
    if (match) {
      const slug = decodeURIComponent(match[1]!);
      const sub = match[2] ?? "";
      if (!SLUG_RE.test(slug) || !existsSync(join(EPISODES_DIR, slug))) {
        return Response.json({ error: "Episode not found" }, { status: 404 });
      }

      if (req.method === "GET" && sub === "") {
        return Response.json(detailEpisode(slug));
      }

      if (req.method === "DELETE" && sub === "") {
        if (activeJob?.status === "running" && activeJob.slug === slug) {
          return Response.json({ error: "Cannot delete while this episode is rendering" }, { status: 409 });
        }
        const dir = resolve(EPISODES_DIR, slug);
        if (!dir.startsWith(resolve(EPISODES_DIR) + "/")) {
          return Response.json({ error: "Invalid episode path" }, { status: 400 });
        }
        rmSync(dir, { recursive: true, force: true });
        episodeLogs.delete(slug);
        if (activeJob?.slug === slug) activeJob = null;
        return Response.json({ ok: true, deleted: slug });
      }

      if ((req.method === "GET" || req.method === "HEAD") && sub.startsWith("file/")) {
        return serveEpisodeFile(req, slug, decodeURIComponent(sub.slice(5)));
      }

      if (req.method === "POST" && sub === "render") {
        if (activeJob?.status === "running") {
          return Response.json({ error: `Already running ${activeJob.slug}` }, { status: 409 });
        }
        const body = (await req.json().catch(() => ({}))) as {
          candidates?: number;
          candidatesOnly?: boolean;
          regenImages?: boolean;
          mergeOnly?: boolean;
          theme?: string;
          prompt?: string;
          resolution?: string;
          scenes?: number;
        };
        const args = ["bun", "run", "render.ts", "--project", join("episodes", slug)];
        if (body.mergeOnly) args.push("--merge-only");
        if (body.prompt && body.prompt.trim()) args.push("--prompt", body.prompt.trim());
        if (body.resolution) args.push("--resolution", body.resolution);
        if (body.scenes && body.scenes >= 2) args.push("--scenes", String(Math.min(30, body.scenes)));
        if (body.candidates && body.candidates > 1) args.push("--candidates", String(Math.min(4, Math.max(1, body.candidates))));
        if (body.candidatesOnly) args.push("--candidates-only");
        if (body.regenImages) args.push("--regen-images");
        if (body.theme) args.push("--theme", body.theme);

        episodeLogs.set(slug, [`$ ${args.join(" ")}`]);
        const proc = Bun.spawn(args, { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
        activeJob = {
          slug,
          pid: proc.pid,
          status: "running",
          stage: "preflight",
          progressPct: 0,
          message: "Launching render.ts...",
          startedAtMs: Date.now(),
          proc,
          child: null,
        };
        pipeLines(proc.stdout, slug);
        pipeLines(proc.stderr, slug);
        proc.exited.then((code) => {
          if (!activeJob || activeJob.pid !== proc.pid) return;
          if (activeJob.status === "running") {
            activeJob.status = code === 0 ? "done" : "error";
            activeJob.progressPct = code === 0 ? 100 : activeJob.progressPct;
            activeJob.message = code === 0 ? "Finished" : `Exited with code ${code}`;
          }
          activeJob.child = null;
          activeJob.proc = undefined;
          appendLog(slug, `[UI] Process exited with code ${code}`);
        });
        return Response.json({ ok: true, pid: proc.pid });
      }

      if (req.method === "POST" && sub === "regen-scene") {
        if (activeJob?.status === "running") {
          return Response.json({ error: `Already running ${activeJob.slug}` }, { status: 409 });
        }
        const body = (await req.json().catch(() => ({}))) as {
          sceneId?: number;
          seed?: number;
          prompt?: string;
        };
        const sceneId = Number(body.sceneId);
        if (!Number.isInteger(sceneId) || sceneId < 1) {
          return Response.json({ error: "Invalid sceneId" }, { status: 400 });
        }
        const dir = join(EPISODES_DIR, slug);
        const sbPath = join(dir, "storyboard.json");
        const sb = readJson<{
          scenes?: Array<{
            id: number;
            visual_prompt: string;
            characters?: string[];
            seed?: number;
          }>;
        }>(sbPath);
        const scene = sb?.scenes?.find((s) => s.id === sceneId);
        if (!scene) {
          return Response.json({ error: `Scene ${sceneId} not found` }, { status: 404 });
        }

        const cfg = readJson<{
          bins: { sd: string };
          image: {
            model: string;
            taesd?: string;
            samplingMethod?: string;
            scheduler?: string;
            stylePrefix?: string;
            negativePrompt?: string;
            width: number;
            height: number;
            steps: number;
            cfgScale: number;
            threads: number;
          };
        }>(CONFIG_PATH);
        if (!cfg || !existsSync(cfg.bins.sd) || !existsSync(cfg.image.model)) {
          return Response.json({ error: "sd-cli or image model missing" }, { status: 500 });
        }

        if (typeof body.prompt === "string" && body.prompt.trim()) {
          scene.visual_prompt = body.prompt.trim();
        }
        const newSeed =
          Number.isInteger(body.seed) && Number(body.seed) >= 0
            ? Number(body.seed)
            : Math.floor(Math.random() * 900000) + 10000;
        scene.seed = newSeed;
        writeFileSync(sbPath, JSON.stringify(sb, null, 2) + "\n");

        const castRaw = readJson<{ characters?: Record<string, { visual_lock?: string; negative_prompt?: string }> }>(
          join(dir, "cast.json"),
        );
        const castMap = castRaw?.characters ?? {};
        const primaryKey = scene.characters?.[0]?.toLowerCase();
        const primary = primaryKey ? castMap[primaryKey] : undefined;

        const promptParts = [cfg.image.stylePrefix?.trim(), primary?.visual_lock?.trim(), scene.visual_prompt].filter(Boolean);
        const negParts = [cfg.image.negativePrompt?.trim(), primary?.negative_prompt?.trim()].filter(Boolean);

        const tag = String(sceneId).padStart(2, "0");
        const scenesDir = join(dir, "scenes");
        mkdirSync(scenesDir, { recursive: true });
        const outImg = join(scenesDir, `scene_${tag}.png`);
        const staleClip = join(scenesDir, `clip_${tag}.mp4`);

        const args = [
          cfg.bins.sd,
          "-m",
          cfg.image.model,
          "-p",
          promptParts.join(", "),
          "--steps",
          String(cfg.image.steps),
          "--cfg-scale",
          String(cfg.image.cfgScale),
          "-W",
          String(cfg.image.width),
          "-H",
          String(cfg.image.height),
          "-t",
          String(cfg.image.threads),
          "-s",
          String(newSeed),
          "-o",
          outImg,
        ];
        if (cfg.image.samplingMethod) args.push("--sampling-method", cfg.image.samplingMethod);
        if (cfg.image.scheduler) args.push("--scheduler", cfg.image.scheduler);
        if (negParts.length) args.push("-n", negParts.join(", "));
        if (cfg.image.taesd) args.push("--taesd", cfg.image.taesd);

        episodeLogs.set(slug, [`[IMG] Re-rendering scene ${tag} (seed=${newSeed})...`, `$ ${cfg.bins.sd} ... -s ${newSeed} -o ${outImg}`]);
        const proc = Bun.spawn(args, { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
        activeJob = {
          slug,
          pid: proc.pid,
          status: "running",
          stage: "img",
          progressPct: 20,
          message: `Re-rendering scene ${tag} (seed=${newSeed})...`,
          startedAtMs: Date.now(),
          proc,
          child: null,
        };
        pipeLines(proc.stdout, slug);
        pipeLines(proc.stderr, slug);
        proc.exited.then((code) => {
          if (!activeJob || activeJob.pid !== proc.pid) return;
          if (code === 0 && existsSync(staleClip)) {
            try { Bun.file(staleClip).delete(); } catch {}
          }
          if (activeJob.status === "running") {
            activeJob.status = code === 0 ? "done" : "error";
            activeJob.progressPct = code === 0 ? 100 : activeJob.progressPct;
            activeJob.message = code === 0 ? `Scene ${tag} image updated (seed=${newSeed})` : `Exited with code ${code}`;
          }
          activeJob.child = null;
          activeJob.proc = undefined;
          appendLog(slug, `[UI] Scene ${tag} re-render exited with code ${code}`);
        });
        return Response.json({ ok: true, seed: newSeed, pid: proc.pid });
      }

      if (req.method === "POST" && sub === "export") {
        const res = Bun.spawnSync(["bun", "run", "export.ts", "--project", join("episodes", slug)], { cwd: ROOT });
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
        const tag = String(sceneId).padStart(2, "0");
        const dir = join(EPISODES_DIR, slug);
        const src = join(dir, "scenes", "candidates", `scene_${tag}_c${candidate}.png`);
        const dest = join(dir, "scenes", `scene_${tag}.png`);
        const staleClip = join(dir, "scenes", `clip_${tag}.mp4`);
        if (!existsSync(src)) {
          return Response.json({ error: "Candidate image missing" }, { status: 404 });
        }
        copyFileSync(src, dest);
        if (existsSync(staleClip)) {
          try { Bun.file(staleClip).delete(); } catch {}
        }
        const sbPath = join(dir, "storyboard.json");
        const sb = readJson<{ scenes?: Array<{ id: number; candidate?: number }> }>(sbPath);
        if (sb?.scenes) {
          const target = sb.scenes.find((s) => s.id === sceneId);
          if (target) target.candidate = candidate;
          writeFileSync(sbPath, JSON.stringify(sb, null, 2) + "\n");
        }
        return Response.json({ ok: true });
      }
    }

    return new Response("Not found", { status: 404 });
  },
});

console.log(`pocket-montage UI running at http://${HOST}:${server.port}`);
console.log(`  local: http://127.0.0.1:${server.port}`);
