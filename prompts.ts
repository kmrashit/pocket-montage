import { existsSync, readFileSync } from "fs";
import { join, resolve } from "path";

export type CameraView = "back" | "top" | "side_hoodie" | "over_shoulder" | "scenic";

export interface ViewPromptsConfig {
  views: Record<Exclude<CameraView, "scenic">, string>;
  autoViewCycle: Array<Exclude<CameraView, "scenic">>;
  faceHiddenNegative: string;
}

export interface AutoStorySeed {
  title: string;
  theme: string;
  idea: string;
}

export interface PromptDefaults {
  attributes: {
    art_style: string;
    palette: string;
    setting: string;
    outfit: string;
  };
  starterScene: {
    speaker: string;
    view: CameraView;
    narration: string;
    visual_prompt: string;
    motion: "zoom_in" | "zoom_out" | "pan_left" | "pan_right";
    duration_sec: number;
  };
  durationRules: {
    shorts: string;
    landscape: string;
  };
  castRules: {
    withCast: string;
    empty: string;
  };
}

const PROMPTS_DIR = resolve(import.meta.dir, "prompts");

const FALLBACK_VIEWS: ViewPromptsConfig = {
  views: {
    back: "rear back view from behind, hood up",
    top: "top-down overhead view, rounded hood from above",
    side_hoodie: "side profile silhouette, oversized raised hood",
    over_shoulder: "over-the-shoulder rear view, raised hood",
  },
  autoViewCycle: ["back", "side_hoodie", "top", "over_shoulder"],
  faceHiddenNegative:
    "front view, facing camera, visible face, eyes, pupils, snout, nose, mouth, close-up face, portrait, looking at viewer",
};

function readText(relPath: string): string {
  const full = join(PROMPTS_DIR, relPath);
  if (!existsSync(full)) return "";
  return readFileSync(full, "utf-8").trim();
}

function readJson<T>(relPath: string, fallback: T): T {
  const full = join(PROMPTS_DIR, relPath);
  if (!existsSync(full)) return fallback;
  try {
    return JSON.parse(readFileSync(full, "utf-8")) as T;
  } catch {
    return fallback;
  }
}

export function loadViewPrompts(): ViewPromptsConfig {
  return readJson<ViewPromptsConfig>("image/views.json", FALLBACK_VIEWS);
}

export function loadImagePrompts(fallbackStyle = "", fallbackNegative = ""): {
  stylePrefix: string;
  negativePrompt: string;
  views: ViewPromptsConfig;
} {
  return {
    stylePrefix: readText("image/style.txt") || fallbackStyle.trim(),
    negativePrompt: readText("image/negative.txt") || fallbackNegative.trim(),
    views: loadViewPrompts(),
  };
}

export function loadPromptDefaults(): PromptDefaults {
  return readJson<PromptDefaults>("image/defaults.json", {
    attributes: {
      art_style: "cozy animated storybook illustration, soft daylight",
      palette: "warm cream, sage green, soft gold",
      setting: "peaceful sunlit woodland meadow",
      outfit: "ginger fox kit, forest-green hoodie up, tan pack",
    },
    starterScene: {
      speaker: "narrator_f",
      view: "back",
      narration: "Once upon a time, a cozy new adventure began along the quiet forest trail.",
      visual_prompt: "cozy sunlit forest path lined with soft moss and gentle morning mist",
      motion: "zoom_in",
      duration_sec: 4,
    },
    durationRules: {
      shorts: "YouTube Shorts limit: Keep total duration strictly UNDER 175 seconds (< 3 minutes). Use crisp 5-8s narration lines.",
      landscape: "Use comfortable 6-10s narration lines.",
    },
    castRules: {
      withCast: "Original recurring cast you may use (max 1 character id per scene in \"characters\"): {{castSummary}}.",
      empty: "Invent 1 original animated animal character wearing a cozy hoodie/poncho/cloak so it stays consistent.",
    },
  });
}

export function loadAutoStorySeeds(): AutoStorySeed[] {
  return readJson<AutoStorySeed[]>("stories/auto-seeds.json", []);
}

export function buildStoryboardPrompt(vars: {
  resolution: string;
  theme: string;
  targetScenes: number;
  isShort: boolean;
  castSummary: string;
  storyPrompt: string;
}): string {
  const defaults = loadPromptDefaults();
  const durationRule = vars.isShort ? defaults.durationRules.shorts : defaults.durationRules.landscape;
  const castRule = vars.castSummary
    ? defaults.castRules.withCast.replaceAll("{{castSummary}}", vars.castSummary)
    : defaults.castRules.empty;

  const template = readText("storyboard.txt");
  if (!template) {
    throw new Error(`Missing prompt template: ${join(PROMPTS_DIR, "storyboard.txt")}`);
  }

  return template
    .replaceAll("{{resolution}}", vars.resolution)
    .replaceAll("{{theme}}", vars.theme)
    .replaceAll("{{targetScenes}}", String(vars.targetScenes))
    .replaceAll("{{durationRule}}", durationRule)
    .replaceAll("{{castRule}}", castRule)
    .replaceAll("{{storyPrompt}}", vars.storyPrompt);
}
