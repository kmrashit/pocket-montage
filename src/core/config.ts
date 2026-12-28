import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { readJson } from "./fs.ts";
import type { CastFile, CastMember, Config, ProjectPaths } from "./types.ts";

export const ROOT_DIR = process.cwd();
export const STORIES_DIR = join(ROOT_DIR, "stories");
export const DEFAULT_CAST_PATH = join(ROOT_DIR, "characters", "cast.json");
export const CONFIG_PATH = process.env.PM_CONFIG ?? join(ROOT_DIR, "config.json");
export const SLUG_RE = /^[a-z0-9][a-z0-9-_]*$/;

export function loadConfig(configPath = CONFIG_PATH): Config {
  const cfg = JSON.parse(readFileSync(configPath, "utf-8")) as Config;
  if (process.env.LLM_MODEL) cfg.llm.model = process.env.LLM_MODEL;
  if (process.env.PIPER_MODEL && cfg.tts.voices[cfg.tts.defaultVoice]) {
    cfg.tts.voices[cfg.tts.defaultVoice]!.model = process.env.PIPER_MODEL;
  }
  return cfg;
}

export function resolveProjectPaths(cfg: Config, projectDir: string | null): ProjectPaths {
  if (!projectDir) {
    return {
      root: null,
      storyboard: cfg.paths.storyboard,
      scenesDir: cfg.paths.scenesDir,
      candidatesDir: cfg.paths.candidatesDir,
      audioDir: cfg.paths.audioDir,
      outDir: cfg.paths.outDir,
      castPath: null,
      statePath: null,
      pausePath: null,
    };
  }
  return {
    root: projectDir,
    storyboard: join(projectDir, "storyboard.json"),
    scenesDir: join(projectDir, "scenes"),
    candidatesDir: join(projectDir, "scenes", "candidates"),
    audioDir: join(projectDir, "audio"),
    outDir: join(projectDir, "out"),
    castPath: join(projectDir, "cast.json"),
    statePath: join(projectDir, "state.json"),
    pausePath: join(projectDir, ".pause"),
  };
}

function readCastFile(path?: string | null): Record<string, CastMember> {
  if (!path || !existsSync(path)) return {};
  const parsed = readJson<CastFile | Record<string, CastMember>>(path);
  if (!parsed || typeof parsed !== "object") return {};
  if ("characters" in parsed && parsed.characters && typeof parsed.characters === "object") {
    return parsed.characters as Record<string, CastMember>;
  }
  return parsed as Record<string, CastMember>;
}

/**
 * Loads the story's own cast.json exclusively when populated so dynamic Gemini casts
 * never collide with or inherit unrelated defaults from characters/cast.json.
 */
export function loadCast(storyCastPath?: string | null): Record<string, CastMember> {
  const storyCast = readCastFile(storyCastPath);
  return Object.keys(storyCast).length > 0 ? storyCast : readCastFile(DEFAULT_CAST_PATH);
}
