import type { CameraView, CharacterFraming, CharacterGroup } from "../prompts/index.ts";
import type { SdWorkerConfig } from "../workers/sd-worker.ts";

export type Motion = "zoom_in" | "zoom_out" | "pan_left" | "pan_right";

export interface VoiceConfig {
  model: string;
  lengthScale: number;
  pitch?: number;
}

export interface ThemeConfig {
  bgm: string;
  bgmVolume?: number;
  saturation?: number;
  contrast?: number;
  brightness?: number;
}

export interface CastMember {
  id: string;
  name: string;
  group?: CharacterGroup;
  species?: string;
  framing?: CharacterFraming;
  themes?: string[];
  keywords?: string[];
  visual_lock?: string;
  negative_prompt?: string;
  seed_base?: number;
  tone?: string;
  catchphrase?: string;
  voice?: {
    speaker?: string;
    model?: string;
    lengthScale?: number;
    pitch?: number;
  };
}

export interface CastFile {
  characters: Record<string, CastMember>;
}

export interface Scene {
  id: number;
  speaker?: string;
  characters?: string[];
  view?: CameraView;
  narration: string;
  visual_prompt: string;
  seed?: number;
  candidate?: number;
  sfx?: string;
  motion: Motion;
  duration_sec: number;
}

export interface StoryAttributes {
  art_style?: string;
  palette?: string;
  setting?: string;
  outfit?: string;
}

export interface StoryObject {
  name: string;
  description: string;
}

export interface Storyboard {
  title: string;
  resolution: string;
  fps: number;
  theme?: string;
  bgm?: string;
  attributes?: StoryAttributes;
  objects?: Record<string, StoryObject>;
  scenes: Scene[];
}

export interface ProjectPaths {
  root: string | null;
  storyboard: string;
  scenesDir: string;
  candidatesDir: string;
  audioDir: string;
  outDir: string;
  castPath: string | null;
  statePath: string | null;
  pausePath: string | null;
}

export interface RenderState {
  status: "idle" | "running" | "paused" | "done" | "error";
  stage: "preflight" | "plan" | "tts" | "img" | "vfx" | "mux" | "paused" | "done" | "error";
  pauseRequested?: boolean;
  currentScene: number | null;
  completedScenes: number[];
  totalScenes: number;
  progressPct: number;
  elapsedSec?: number;
  etaSec?: number;
  message: string;
  outputFile?: string;
  startedAt: string;
  updatedAt: string;
  error?: string;
}

export interface ImageConfig {
  samplingMethod?: string;
  scheduler?: string;
  stylePrefix?: string;
  negativePrompt?: string;
  steps: number;
  cfgScale: number;
  portraitWidth?: number;
  portraitHeight?: number;
  portraitPanWidth?: number;
  landscapeWidth?: number;
  landscapeHeight?: number;
  landscapePanWidth?: number;
  seedBase: number;
  candidates: number;
  workers?: SdWorkerConfig[];
}

export interface Config {
  paths: {
    storyboard: string;
    storyboardSchema: string;
    scenesDir: string;
    candidatesDir: string;
    audioDir: string;
    outDir: string;
  };
  bins: {
    llama: string;
    piper: string;
  };
  llm: {
    model: string;
    loadMode: string;
    fit: string;
    ctxSize: number;
    threads: number;
    maxTokens: number;
    singleTurn: boolean;
    reasoning: string;
  };
  tts: {
    defaultVoice: string;
    voices: Record<string, VoiceConfig>;
  };
  image: ImageConfig;
  video: {
    defaultResolution?: string;
    preset: string;
    crf: number;
    zoomPreScale: number;
    saturation: number;
    contrast: number;
    brightness: number;
    bgmVolume: number;
    sfxVolume?: number;
    bgmFadeSec: number;
    sceneFadeSec?: number;
    narrationPadSec: number;
    loudnorm: boolean;
    burnCaptions?: boolean;
    generateMetadata?: boolean;
  };
  themes: Record<string, ThemeConfig>;
  runtime: {
    warnAvailRamMB: number;
  };
}

export interface RenderOptions {
  projectDir: string | null;
  prompt: string | null;
  planOnly: boolean;
  checkOnly: boolean;
  mergeOnly: boolean;
  resolution?: string;
  theme?: string;
  group?: string;
  targetScenes?: number;
  candidates?: number;
  candidatesOnly: boolean;
  regenImages: boolean;
  rebuildClips: boolean;
}
