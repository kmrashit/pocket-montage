import { existsSync } from "fs";
import { CONFIG_PATH } from "../core/config.ts";
import { getAvailableMemMB, hasBinary } from "../core/process.ts";
import type { Config, ProjectPaths } from "../core/types.ts";

export function runPreflight(cfg: Config, paths: ProjectPaths): void {
  const availMB = getAvailableMemMB();
  const voiceStatus = Object.entries(cfg.tts.voices)
    .map(([name, v]) => `${name}=${existsSync(v.model) ? "OK" : "MISSING"}`)
    .join(", ");
  const themeStatus = Object.entries(cfg.themes)
    .map(([name, t]) => `${name}=${existsSync(t.bgm) ? "OK" : "MISSING"}`)
    .join(", ");
  const workers = (cfg.image.workers ?? []).filter((w) => w.enabled);

  console.log("=== pocket-montage preflight check ===");
  console.log(`Config:    ${CONFIG_PATH}`);
  if (paths.root) console.log(`Project:   ${paths.root}`);
  console.log(`Runtime:   Bun ${Bun.version} (${process.arch}/${process.platform})`);
  console.log(`RAM avail: ${availMB !== null ? `${availMB} MiB` : "unknown"}`);
  console.log(`ffmpeg:    ${hasBinary("ffmpeg") ? "OK" : "MISSING"}`);
  console.log(`ffprobe:   ${hasBinary("ffprobe") ? "OK" : "MISSING"}`);
  console.log(`llama-cli: ${existsSync(cfg.bins.llama) ? "OK" : "MISSING"} (model: ${existsSync(cfg.llm.model) ? "OK" : "MISSING"})`);
  console.log(`sd workers:${workers.length > 0 ? " " + workers.map((w) => `${w.name}=${w.url}`).join(", ") : " NONE (configure in UI -> Workers or config.json)"}`);
  console.log(`piper:     ${existsSync(cfg.bins.piper) ? "OK" : "MISSING"}`);
  console.log(`voices:    ${voiceStatus}`);
  console.log(`themes:    ${themeStatus}`);
  console.log(`storyboard:${existsSync(paths.storyboard) ? " OK" : " MISSING"}`);
  console.log(
    `Tuning:    llm -t ${cfg.llm.threads} -c ${cfg.llm.ctxSize} -lm ${cfg.llm.loadMode} -fit ${cfg.llm.fit} | img=remote-sdxl-lightning (${workers.length} enabled) | x264 ${cfg.video.preset} crf=${cfg.video.crf} sat=${cfg.video.saturation}`,
  );

  if (availMB !== null && availMB < cfg.runtime.warnAvailRamMB) {
    console.warn(
      `\n[WARN] Only ${availMB} MiB available RAM (< ${cfg.runtime.warnAvailRamMB} MiB threshold). Close background apps before local inference.`,
    );
  }
}
