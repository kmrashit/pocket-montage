import { existsSync, readFileSync } from "fs";
import { join, resolve } from "path";

export type CameraView = "back" | "top" | "side_hoodie" | "over_shoulder" | "scenic";
export type CharacterGroup = "animals" | "weather" | "fruits" | "friends";
export type CharacterFraming = "face_hidden" | "scenic_object" | "storybook_portrait";

export interface CastMemberLike {
  id: string;
  name: string;
  group?: CharacterGroup;
  species?: string;
  framing?: CharacterFraming;
  themes?: string[];
  keywords?: string[];
  visual_lock?: string;
  tone?: string;
}

export interface ViewPromptsConfig {
  views: Record<Exclude<CameraView, "scenic">, string>;
  autoViewCycle: Array<Exclude<CameraView, "scenic">>;
  faceHiddenNegative: string;
}

export interface AutoStorySeed {
  title: string;
  theme: string;
  group?: CharacterGroup;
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

const GROUP_KEYWORDS: Record<CharacterGroup, string[]> = {
  friends: ["friend", "friends", "kid", "kids", "child", "children", "boy", "girl", "school", "village", "neighborhood", "team", "classmates", "siblings", "group", "amy", "rosy", "max", "leo"],
  weather: ["cloud", "clouds", "sun", "sunny", "sunbeam", "thunder", "storm", "rain", "raindrop", "water drop", "water drops", "rainbow", "sky", "breeze", "weather", "lightning"],
  fruits: ["fruit", "fruits", "banana", "orange", "apple", "orchard", "picnic", "basket", "juice", "sweet", "snack", "healthy", "citrus", "grove"],
  animals: ["animal", "animals", "fox", "cat", "kitten", "bear", "owl", "lion", "tiger", "chameleon", "horse", "pony", "bunny", "rabbit", "hedgehog", "forest", "woods", "jungle", "savanna", "meadow"],
};

const FALLBACK_VIEWS: ViewPromptsConfig = {
  views: {
    back: "seen strictly from behind, rear view facing away, hood pulled up, walking away into distance",
    top: "high overhead bird's-eye top-down view looking straight down, rounded hood silhouette from above",
    side_hoodie: "distant wide shot, side silhouette facing right, deep oversized hood covering head",
    over_shoulder: "over-the-shoulder rear view looking outward at scenery, back of raised hood in foreground",
  },
  autoViewCycle: ["back", "side_hoodie", "top", "over_shoulder"],
  faceHiddenNegative: "",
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
      art_style: "cozy storybook watercolor, warm daylight",
      palette: "warm cream, sage green, soft gold",
      setting: "peaceful sunlit woodland meadow",
      outfit: "ginger fox kit, forest-green hoodie up, tan pack",
    },
    starterScene: {
      speaker: "narrator_f",
      view: "back",
      narration: "Once upon a time, a cozy new adventure began along the quiet forest trail.",
      visual_prompt:
        "A ginger fox kit walks strictly from behind along a mossy sunlit forest path.\nTall misty pines frame glowing morning light beams and soft cream wildflowers along the edges.",
      motion: "zoom_in",
      duration_sec: 4,
    },
    durationRules: {
      shorts: "YouTube Shorts limit: Keep total duration strictly UNDER 175 seconds (< 3 minutes). Use crisp 5-8s narration lines.",
      landscape: "Use comfortable 6-10s narration lines.",
    },
    castRules: {
      withCast: "Use ONLY this story-matched cast (max 1 character id per scene in \"characters\"): {{castSummary}}.",
      empty: "Invent 1 original storybook character or scenic element so it stays consistent.",
    },
  });
}

export function loadAutoStorySeeds(): AutoStorySeed[] {
  return readJson<AutoStorySeed[]>("stories/auto-seeds.json", []);
}

export function formatVisualPromptForSd(raw: string): string {
  return raw
    .split(/\r?\n/)
    .map((line) => line.replace(/_/g, " ").trim().replace(/[.;]+$/, ""))
    .filter(Boolean)
    .join(", ");
}

const NARRATION_NOISE_RE =
  /\b(can you spot|let'?s count|what should we try|don'?t worry|oh no|whoa|hooray|whoosh|phew|aha|remember|ready to|three two one|one two three|hello|thank you|thanks for|good morning|happy new year|wait a second|hold on)\b/gi;

export function buildNarrationVisualContext(narration: string, existingVisualPrompt = ""): string {
  const cleaned = narration
    .replace(/["'“”‘’!?—–]+/g, " ")
    .replace(NARRATION_NOISE_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  const existing = existingVisualPrompt.toLowerCase();
  const stop = new Set([
    "the", "and", "for", "with", "that", "this", "from", "into", "onto", "over", "under", "about",
    "your", "our", "their", "his", "her", "its", "they", "them", "she", "him", "you", "are", "was",
    "were", "will", "would", "could", "should", "have", "has", "had", "not", "but", "all", "one",
    "two", "three", "four", "how", "what", "when", "where", "why", "who", "very", "just", "now",
    "then", "soon", "here", "there", "look", "looks", "see", "saw", "felt", "feel", "made", "make",
    "said", "says", "like", "even", "still", "also", "back", "away", "right", "left", "down", "out",
  ]);
  const words = cleaned
    .split(/\s+/)
    .map((w) => w.replace(/[^a-zA-Z0-9-]/g, ""))
    .filter((w) => w.length >= 3 && !stop.has(w.toLowerCase()));
  const missing = Array.from(new Set(words.filter((w) => !existing.includes(w.toLowerCase()))));
  if (missing.length === 0) return "";
  return missing.slice(0, 12).join(" ");
}

export function detectCharacterGroup(storyPrompt: string, theme: string, explicitGroup?: string): CharacterGroup {
  if (explicitGroup === "animals" || explicitGroup === "weather" || explicitGroup === "fruits" || explicitGroup === "friends") {
    return explicitGroup;
  }
  const haystack = `${storyPrompt} ${theme}`.toLowerCase();
  const scores: Record<CharacterGroup, number> = { friends: 0, weather: 0, fruits: 0, animals: 0 };
  for (const grp of ["friends", "weather", "fruits", "animals"] as CharacterGroup[]) {
    for (const kw of GROUP_KEYWORDS[grp]) {
      if (haystack.includes(kw)) scores[grp] += kw.includes(" ") ? 2 : 1;
    }
  }
  if (scores.friends > scores.animals && scores.friends >= scores.weather && scores.friends >= scores.fruits) return "friends";
  if (scores.weather > scores.animals && scores.weather >= scores.fruits) return "weather";
  if (scores.fruits > scores.animals && scores.fruits > scores.weather) return "fruits";
  return "animals";
}

export function selectCastForStory<T extends CastMemberLike>(
  cast: Record<string, T>,
  storyPrompt: string,
  theme: string,
  opts?: { group?: string; maxCount?: number },
): { group: CharacterGroup; members: T[] } {
  const all = Object.values(cast);
  if (all.length === 0) return { group: "animals", members: [] };

  const group = detectCharacterGroup(storyPrompt, theme, opts?.group);
  const haystack = `${storyPrompt} ${theme}`.toLowerCase();
  const themeKey = theme.trim().toLowerCase();

  let pool = all.filter((c) => (c.group ?? "animals") === group);
  if (pool.length === 0) pool = all;

  const scored = pool.map((c) => {
    let score = 0;
    if (haystack.includes(c.id.toLowerCase().replace(/_/g, " ")) || haystack.includes(c.name.toLowerCase())) score += 6;
    if (c.species && haystack.includes(c.species.toLowerCase())) score += 5;
    for (const kw of c.keywords ?? []) {
      if (haystack.includes(kw.toLowerCase())) score += 2;
    }
    if ((c.themes ?? []).some((t) => t.toLowerCase() === themeKey)) score += 2;
    return { c, score };
  });

  scored.sort((a, b) => b.score - a.score || a.c.name.localeCompare(b.c.name));
  const limit = opts?.maxCount ?? (group === "animals" ? 3 : 4);
  return { group, members: scored.slice(0, limit).map((s) => s.c) };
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
