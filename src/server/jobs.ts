import { existsSync, readdirSync, rmSync, statSync } from "fs";
import { join } from "path";
import { ROOT_DIR, SLUG_RE, STORIES_DIR } from "../core/config.ts";
import { readJson } from "../core/fs.ts";
import { stripAnsi } from "../core/text.ts";
import { getActiveChild, getProcStats, type ProcStats } from "./metrics.ts";

export interface ActiveJob {
  slug: string;
  kind: "render" | "regen-scene";
  pid: number;
  status: "running" | "paused" | "done" | "error" | "stopped";
  stage: string;
  pauseRequested?: boolean;
  progressPct: number;
  message: string;
  startedAtMs: number;
  etaSec?: number;
  workerName?: string;
  proc?: ReturnType<typeof Bun.spawn>;
  abort?: AbortController;
  child?: ProcStats | null;
}

let activeJob: ActiveJob | null = null;
const storyLogs = new Map<string, string[]>();

export function getActiveJob(): ActiveJob | null {
  return activeJob;
}

export function setActiveJob(job: ActiveJob | null): void {
  activeJob = job;
}

export function getStoryLogs(slug: string): string[] {
  return storyLogs.get(slug) ?? [];
}

export function setStoryLogs(slug: string, lines: string[]): void {
  storyLogs.set(slug, lines);
}

export function clearStoryLogs(slug: string): void {
  storyLogs.delete(slug);
}

export function appendLog(slug: string, line: string, replaceLast = false): void {
  const clean = stripAnsi(line).trimEnd();
  if (!clean) return;
  let arr = storyLogs.get(slug);
  if (!arr) {
    arr = [];
    storyLogs.set(slug, arr);
  }
  if (replaceLast && arr.length > 0) arr[arr.length - 1] = clean;
  else arr.push(clean);
  if (arr.length > 250) arr.splice(0, arr.length - 250);
}

export function pipeLines(stream: ReadableStream<Uint8Array> | null, slug: string): void {
  if (!stream) return;
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let overwriteNext = false;
  (async () => {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      while (true) {
        const nl = buf.indexOf("\n");
        const cr = buf.indexOf("\r");
        if (nl === -1 && cr === -1) break;
        if (cr !== -1 && (nl === -1 || cr < nl)) {
          const part = buf.slice(0, cr);
          buf = buf.slice(buf[cr + 1] === "\n" ? cr + 2 : cr + 1);
          const isCRLF = nl === cr + 1;
          if (part) appendLog(slug, part, overwriteNext);
          overwriteNext = !isCRLF;
        } else {
          const part = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (part) appendLog(slug, part, overwriteNext);
          overwriteNext = false;
        }
      }
    }
    if (buf) appendLog(slug, buf, overwriteNext);
  })().catch(() => {});
}

export function syncJobState(): Omit<ActiveJob, "proc" | "abort"> | null {
  if (!activeJob) return null;
  if (activeJob.status === "running") {
    if (activeJob.kind === "render") {
      activeJob.pauseRequested = existsSync(join(STORIES_DIR, activeJob.slug, ".pause"));
      const st = readJson<{ stage?: string; progressPct?: number; message?: string }>(
        join(STORIES_DIR, activeJob.slug, "state.json"),
      );
      if (st) {
        if (st.stage) activeJob.stage = st.stage;
        if (typeof st.progressPct === "number") activeJob.progressPct = st.progressPct;
        if (st.message) activeJob.message = st.message;
      }
      activeJob.child = getActiveChild(activeJob.pid);
    } else {
      activeJob.pauseRequested = false;
      activeJob.child = activeJob.abort ? null : getProcStats(activeJob.pid);
    }
  }
  const { proc: _p, abort: _a, ...pub } = activeJob;
  return pub;
}

export function launchRenderJob(
  slug: string,
  body: {
    candidates?: number;
    candidatesOnly?: boolean;
    regenImages?: boolean;
    mergeOnly?: boolean;
    theme?: string;
    group?: string;
    prompt?: string;
    resolution?: string;
    scenes?: number;
  },
): number {
  const args = ["bun", "run", "render.ts", "--project", join("stories", slug)];
  if (body.mergeOnly) args.push("--merge-only");
  if (body.prompt && body.prompt.trim()) args.push("--prompt", body.prompt.trim());
  if (body.resolution) args.push("--resolution", body.resolution);
  if (body.scenes && Number.isFinite(body.scenes)) args.push("--scenes", String(Math.max(10, Math.min(30, Math.round(body.scenes)))));
  if (body.candidates && body.candidates >= 1) args.push("--candidates", String(Math.min(4, Math.max(1, body.candidates))));
  if (body.candidatesOnly) args.push("--candidates-only");
  if (body.regenImages) args.push("--regen-images");
  if (body.theme) args.push("--theme", body.theme);
  if (body.group && ["animals", "weather", "fruits", "friends"].includes(body.group)) args.push("--group", body.group);

  const pauseFile = join(STORIES_DIR, slug, ".pause");
  if (existsSync(pauseFile)) rmSync(pauseFile, { force: true });

  setStoryLogs(slug, [`$ ${args.join(" ")}`]);
  const proc = Bun.spawn(args, { cwd: ROOT_DIR, stdout: "pipe", stderr: "pipe" });
  activeJob = {
    slug,
    kind: "render",
    pid: proc.pid,
    status: "running",
    stage: "preflight",
    pauseRequested: false,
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
    const st = readJson<{ status?: string; stage?: string; progressPct?: number; message?: string }>(
      join(STORIES_DIR, slug, "state.json"),
    );
    if (activeJob.status === "running") {
      if (code === 0 && st?.status === "paused") {
        activeJob.status = "paused";
        activeJob.stage = "paused";
        activeJob.pauseRequested = false;
        activeJob.progressPct = typeof st.progressPct === "number" ? st.progressPct : activeJob.progressPct;
        activeJob.message = st.message ?? "Paused — click Continue to resume";
      } else {
        activeJob.status = code === 0 ? "done" : "error";
        activeJob.pauseRequested = false;
        activeJob.progressPct = code === 0 ? 100 : activeJob.progressPct;
        activeJob.message = code === 0 ? "Finished" : `Exited with code ${code}`;
      }
    }
    activeJob.child = null;
    activeJob.proc = undefined;
    appendLog(slug, `[UI] Process exited with code ${code}`);
  });
  return proc.pid;
}

export function restorePausedJob(): void {
  if (activeJob || !existsSync(STORIES_DIR)) return;
  const candidates: Array<{
    slug: string;
    updatedMs: number;
    st: { status?: string; stage?: string; progressPct?: number; message?: string; startedAt?: string; updatedAt?: string };
  }> = [];
  for (const entry of readdirSync(STORIES_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory() || !SLUG_RE.test(entry.name)) continue;
    const statePath = join(STORIES_DIR, entry.name, "state.json");
    const st = readJson<{ status?: string; stage?: string; progressPct?: number; message?: string; startedAt?: string; updatedAt?: string }>(statePath);
    if (!st || (st.status !== "paused" && st.status !== "running")) continue;
    const parsed = st.updatedAt ? Date.parse(st.updatedAt) : NaN;
    const updatedMs = Number.isFinite(parsed) ? parsed : statSync(statePath).mtimeMs;
    candidates.push({ slug: entry.name, updatedMs, st });
  }
  candidates.sort((a, b) => b.updatedMs - a.updatedMs);
  const latest = candidates[0];
  if (!latest) return;
  const { slug, st } = latest;
  const interrupted = st.status === "running";
  activeJob = {
    slug,
    kind: "render",
    pid: 0,
    status: "paused",
    stage: st.stage ?? "paused",
    pauseRequested: false,
    progressPct: typeof st.progressPct === "number" ? st.progressPct : 0,
    message: interrupted
      ? `Interrupted (${st.message ?? st.stage ?? "mid-render"}) — click Continue to resume`
      : (st.message ?? "Paused — click Continue to resume"),
    startedAtMs: st.startedAt ? Date.parse(st.startedAt) || Date.now() : Date.now(),
    child: null,
  };
}
