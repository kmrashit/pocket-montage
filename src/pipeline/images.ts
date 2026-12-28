import { existsSync, writeFileSync } from "fs";
import { join } from "path";
import { padId } from "../core/text.ts";
import type { CastMember, Config, ProjectPaths, Scene, Storyboard } from "../core/types.ts";
import { buildImagePrompt } from "../prompts/index.ts";
import {
  generateRemoteImage,
  getWorkerProgress,
  resolveWorkerGenSettings,
  resolveWorkerImageSize,
  type SdWorkerConfig,
} from "../workers/sd-worker.ts";

export interface ImgJob {
  scene: Scene;
  tag: string;
  candIdx: number | null;
  outPath: string;
  prompt: string;
  negative: string;
  seed: number;
}

export function buildPendingImageJobs(opts: {
  cfg: Config;
  storyboard: Storyboard;
  cast: Record<string, CastMember>;
  paths: ProjectPaths;
  isCandMode: boolean;
  candidateCount: number;
  forceImages: boolean;
}): { pendingJobs: ImgJob[]; alreadyDone: number } {
  const pendingJobs: ImgJob[] = [];
  let alreadyDone = 0;

  for (const scene of opts.storyboard.scenes) {
    const tag = padId(scene.id);
    const imgPath = join(opts.paths.scenesDir, `scene_${tag}.png`);
    const { prompt, negative, seedBase } = buildImagePrompt(
      opts.cfg.image,
      scene,
      opts.cast,
      opts.storyboard.attributes,
      opts.storyboard.title,
      opts.storyboard.objects,
    );

    if (opts.isCandMode) {
      for (let c = 1; c <= opts.candidateCount; c++) {
        const candPath = join(opts.paths.candidatesDir, `scene_${tag}_c${c}.png`);
        if (!existsSync(candPath) || opts.forceImages) {
          pendingJobs.push({ scene, tag, candIdx: c, outPath: candPath, prompt, negative, seed: seedBase + c - 1 });
        } else {
          alreadyDone++;
        }
      }
    } else if (!existsSync(imgPath) || opts.forceImages) {
      pendingJobs.push({ scene, tag, candIdx: null, outPath: imgPath, prompt, negative, seed: seedBase });
    } else {
      alreadyDone++;
    }
  }

  return { pendingJobs, alreadyDone };
}

export async function runRemoteImagePool(opts: {
  cfg: Config;
  storyboard: Storyboard;
  workers: SdWorkerConfig[];
  pendingJobs: ImgJob[];
  isPauseRequested: () => boolean;
  shouldAbort: () => boolean;
  onJobStart: (worker: SdWorkerConfig, job: ImgJob) => void;
  onJobProgress: (worker: SdWorkerConfig, job: ImgJob, step: number, steps: number, elapsedSec: number) => void;
  onJobDone: (worker: SdWorkerConfig, job: ImgJob, elapsedSec: number) => void;
  onWorkerFailed: (worker: SdWorkerConfig, job: ImgJob, remainingCount: number, isPause: boolean) => void;
}): Promise<void> {
  if (opts.pendingJobs.length === 0) return;
  const queue = [...opts.pendingJobs];
  const deadWorkers = new Set<string>();

  const runWorkerLoop = async (worker: SdWorkerConfig) => {
    while (queue.length > 0 && !opts.shouldAbort()) {
      if (opts.isPauseRequested()) return;
      const job = queue.shift()!;
      const label = job.candIdx ? `scene ${job.tag} c${job.candIdx}` : `scene ${job.tag}`;
      opts.onJobStart(worker, job);

      const remoteSize = resolveWorkerImageSize(opts.storyboard.resolution, job.scene.motion, worker, opts.cfg.image);
      const gen = resolveWorkerGenSettings(worker, opts.cfg.image);
      console.log(
        `\n[REMOTE] ${worker.name} (${worker.url}) -> ${label} (${remoteSize.width}x${remoteSize.height}, steps=${gen.steps}, cfg=${gen.cfgScale}, ${gen.samplerName}/${gen.scheduler}, seed=${job.seed})...`,
      );

      const t0 = Date.now();
      let polling = false;
      let jobDone = false;
      const pollTimer = setInterval(async () => {
        if (jobDone || polling || opts.shouldAbort()) return;
        polling = true;
        try {
          const prog = await getWorkerProgress(worker.url, 1500);
          if (!jobDone && prog && prog.samplingSteps > 0) {
            opts.onJobProgress(worker, job, prog.samplingStep, prog.samplingSteps, Math.round((Date.now() - t0) / 1000));
          }
        } finally {
          polling = false;
        }
      }, 2000);

      try {
        const png = await generateRemoteImage(worker.url, {
          prompt: job.prompt,
          negativePrompt: job.negative,
          width: remoteSize.width,
          height: remoteSize.height,
          steps: gen.steps,
          cfgScale: gen.cfgScale,
          seed: job.seed,
          samplerName: gen.samplerName,
          scheduler: gen.scheduler,
        });
        jobDone = true;
        clearInterval(pollTimer);
        writeFileSync(job.outPath, png);
        const sec = (Date.now() - t0) / 1000;
        console.log(`[REMOTE] ${worker.name} finished ${label} in ${sec.toFixed(1)}s (${Math.round(png.byteLength / 1024)} KB)`);
        opts.onJobDone(worker, job, sec);
      } catch (err) {
        jobDone = true;
        clearInterval(pollTimer);
        const errMsg = err instanceof Error ? err.message : String(err);
        console.warn(`[REMOTE] ${worker.name} failed on ${label}: ${errMsg}`);
        const isPause = opts.isPauseRequested();
        deadWorkers.add(worker.id);
        const aliveOthers = opts.workers.some((w) => !deadWorkers.has(w.id));
        if (!isPause && aliveOthers) {
          queue.unshift(job);
        }
        const remCount = !isPause && !aliveOthers ? 1 + queue.splice(0).length : queue.length;
        opts.onWorkerFailed(worker, job, remCount, isPause || !aliveOthers);
        return;
      }
    }
  };

  await Promise.all(opts.workers.map((w) => runWorkerLoop(w)));
}
