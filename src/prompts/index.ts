import { existsSync, readFileSync } from "fs";
import { join, resolve } from "path";
import { hashSeed } from "../core/text.ts";
import type { CastMember, ImageConfig, Scene, StoryAttributes, StoryObject } from "../core/types.ts";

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

const PROMPTS_DIR = resolve(import.meta.dir, "../../prompts");

const GROUP_KEYWORDS: Record<CharacterGroup, string[]> = {
  friends: ["friend", "friends", "kid", "kids", "child", "children", "boy", "girl", "school", "village", "neighborhood", "team", "classmates", "siblings", "group", "amy", "rosy", "max", "leo"],
  weather: ["cloud", "clouds", "sun", "sunny", "sunbeam", "thunder", "storm", "rain", "raindrop", "water drop", "water drops", "rainbow", "sky", "breeze", "weather", "lightning"],
  fruits: ["fruit", "fruits", "banana", "orange", "apple", "orchard", "picnic", "basket", "juice", "sweet", "snack", "healthy", "citrus", "grove"],
  animals: ["animal", "animals", "fox", "cat", "kitten", "bear", "owl", "lion", "tiger", "chameleon", "horse", "pony", "bunny", "rabbit", "hedgehog", "forest", "woods", "jungle", "savanna", "meadow"],
};

function readText(relPath: string): string {
  const full = join(PROMPTS_DIR, relPath);
  if (!existsSync(full)) return "";
  return readFileSync(full, "utf-8").trim();
}

function readJsonFile<T>(relPath: string, fallback: T): T {
  const full = join(PROMPTS_DIR, relPath);
  if (!existsSync(full)) return fallback;
  try {
    return JSON.parse(readFileSync(full, "utf-8")) as T;
  } catch {
    return fallback;
  }
}

export function loadImagePrompts(fallbackStyle = "", fallbackNegative = ""): {
  stylePrefix: string;
  negativePrompt: string;
} {
  return {
    stylePrefix: readText("image/style.txt") || fallbackStyle.trim(),
    negativePrompt: readText("image/negative.txt") || fallbackNegative.trim(),
  };
}

export function loadPromptDefaults(): PromptDefaults {
  return readJsonFile<PromptDefaults>("image/defaults.json", {
    attributes: {
      art_style: "3d stylized storybook still",
      palette: "warm cream, soft gold, sky blue",
      setting: "sunlit path",
      outfit: "",
    },
    starterScene: {
      speaker: "narrator_f",
      view: "scenic",
      narration: "Once upon a time, a gentle new adventure began.",
      visual_prompt: "A sunlit winding path opens into a cozy wide valley.\nWarm morning light, soft depth, clear sky.",
      motion: "zoom_in",
      duration_sec: 4,
    },
    durationRules: {
      shorts: "YouTube Shorts: total < 175s. Per scene: 5-9s (12-18 words, 1-2 gentle sentences).",
      landscape: "Per scene: 6-10s (16-24 words, 2 warm sentences).",
    },
    castRules: {
      withCast: "Cast (omit on scenic shots): {{castSummary}}.",
      empty: "Design 2-4 consistent characters with concise visual locks and distinct voices.",
    },
  });
}

export function loadAutoStorySeeds(): AutoStorySeed[] {
  return readJsonFile<AutoStorySeed[]>("stories/auto-seeds.json", []);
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

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "onto", "over", "under", "about",
  "your", "our", "their", "his", "her", "its", "they", "them", "she", "him", "you", "are", "was",
  "were", "will", "would", "could", "should", "have", "has", "had", "not", "but", "all", "one",
  "two", "three", "four", "how", "what", "when", "where", "why", "who", "very", "just", "now",
  "then", "soon", "here", "there", "look", "looks", "see", "saw", "felt", "feel", "made", "make",
  "said", "says", "like", "even", "still", "also", "back", "away", "right", "left", "down", "out",
]);

export function buildNarrationVisualContext(narration: string, existingVisualPrompt = ""): string {
  const cleaned = narration
    .replace(/["'“”‘’!?—–]+/g, " ")
    .replace(NARRATION_NOISE_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  const existing = existingVisualPrompt.toLowerCase();
  const words = cleaned
    .split(/\s+/)
    .map((w) => w.replace(/[^a-zA-Z0-9-]/g, ""))
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w.toLowerCase()));
  const missing = Array.from(new Set(words.filter((w) => !existing.includes(w.toLowerCase()))));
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

const LOCK_FILLER_WORDS = new Set([
  "small", "tiny", "little", "fluffy", "cute", "adorable", "cozy", "soft", "big", "wearing", "with", "and",
]);

/**
 * Expands @alias placeholders in visual_prompt using cast visual_lock and storyboard object descriptions.
 * First occurrence expands to the full concrete visual description; repeated occurrences inside the
 * same scene collapse to a short noun so CLIP tokens aren't wasted. Unknown @tokens are stripped cleanly.
 */
export function expandAliases(
  raw: string,
  cast: Record<string, CastMember>,
  objects?: Record<string, StoryObject>,
): { text: string; expandedCastIds: Set<string>; expandedObjectIds: Set<string> } {
  const expandedCastIds = new Set<string>();
  const expandedObjectIds = new Set<string>();
  const objMap: Record<string, StoryObject> = {};
  for (const [k, v] of Object.entries(objects ?? {})) {
    objMap[k.toLowerCase()] = v;
  }

  const text = raw
    .replace(/@([a-z0-9_]+)/gi, (_match, rawId: string) => {
      const id = rawId.toLowerCase();
      const member = cast[id];
      if (member) {
        if (expandedCastIds.has(id)) {
          return (member.species ?? member.name ?? "").replace(/_/g, " ").trim();
        }
        expandedCastIds.add(id);
        return (member.visual_lock ?? member.species ?? member.name ?? "").replace(/_/g, " ").trim();
      }
      const obj = objMap[id];
      if (obj) {
        if (expandedObjectIds.has(id)) {
          return (obj.name ?? "").replace(/_/g, " ").trim();
        }
        expandedObjectIds.add(id);
        return (obj.description ?? obj.name ?? "").replace(/_/g, " ").trim();
      }
      return "";
    })
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+,/g, ",");

  return { text, expandedCastIds, expandedObjectIds };
}

/**
 * Pure prompt assembler shared by both batch rendering and single-scene regeneration.
 * Expands @alias placeholders deterministically from cast/objects, orders subject/action
 * first for SDXL-Lightning's CLIP encoders, injects only truly missing character visual-lock
 * details, and appends concise style/palette tokens without narration noise or duplicates.
 */
export function buildImagePrompt(
  imageCfg: Pick<ImageConfig, "stylePrefix" | "negativePrompt" | "seedBase">,
  scene: Scene,
  cast: Record<string, CastMember>,
  attributes?: StoryAttributes,
  storyTitle?: string,
  objects?: Record<string, StoryObject>,
): { prompt: string; negative: string; seedBase: number } {
  const imgPrompts = loadImagePrompts(imageCfg.stylePrefix ?? "", imageCfg.negativePrompt ?? "");
  const parts: string[] = [];

  const negParts: string[] = [];
  if (imgPrompts.negativePrompt) negParts.push(imgPrompts.negativePrompt);

  const expanded = expandAliases(scene.visual_prompt ?? "", cast, objects);
  const sceneVisual = formatVisualPromptForSd(expanded.text);
  if (sceneVisual) parts.push(sceneVisual);
  const sceneLower = sceneVisual.toLowerCase();

  const storySalt = storyTitle ? hashSeed(storyTitle) : 0;
  let seedBase = imageCfg.seedBase + storySalt + scene.id * 977;
  const members = (scene.characters ?? [])
    .map((k) => cast[k.toLowerCase()])
    .filter((m): m is CastMember => Boolean(m));

  if (members.length > 0) {
    const primary = members[0]!;
    const pushMissingLock = (lockRaw: string) => {
      for (const chunk of lockRaw.split(",").map((c) => c.trim()).filter(Boolean)) {
        const allWords = chunk.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
        const coreWords = allWords.filter((w) => !LOCK_FILLER_WORDS.has(w));
        const checkWords = coreWords.length > 0 ? coreWords : allWords;
        const matched = checkWords.filter((w) => sceneLower.includes(w)).length;
        const alreadyCovered =
          checkWords.length > 0 &&
          (matched === checkWords.length || (matched >= 2 && matched / checkWords.length >= 0.65));
        if (!alreadyCovered) parts.push(chunk);
      }
    };

    for (const m of members) {
      if (!expanded.expandedCastIds.has(m.id.toLowerCase()) && m.visual_lock?.trim()) {
        pushMissingLock(m.visual_lock.trim());
      }
      if (m.negative_prompt) negParts.push(m.negative_prompt);
    }
    if (typeof primary.seed_base === "number") seedBase = primary.seed_base + scene.id * 10;
  }

  // Only fall back to narration keywords when visual_prompt is completely empty.
  if (!sceneVisual && scene.narration) {
    const narrCue = buildNarrationVisualContext(scene.narration, parts.join(" "));
    if (narrCue) parts.push(narrCue);
  }

  const rawStyle = attributes?.art_style?.trim() || "";
  const artStyle =
    rawStyle && /\b(2d|gouache|storybook illustration|children's book|watercolor|claymation|pixel)\b/i.test(rawStyle)
      ? rawStyle
      : imgPrompts.stylePrefix || rawStyle;
  const tailParts: string[] = [];
  if (artStyle) tailParts.push(artStyle);
  if (attributes?.palette?.trim()) {
    tailParts.push(attributes.palette.replace(/_/g, " ").trim());
  }

  const dedupeChunks = (list: string[], maxWords: number): string[] => {
    const kept: string[] = [];
    const seenExact = new Set<string>();
    let wordCount = 0;
    for (const chunk of list.flatMap((p) => p.split(",").map((s) => s.trim()).filter(Boolean))) {
      const key = chunk.toLowerCase();
      if (seenExact.has(key)) continue;
      const wc = chunk.split(/\s+/).length;
      if (kept.length >= 2 && wordCount + wc > maxWords) continue;
      kept.push(chunk);
      seenExact.add(key);
      wordCount += wc;
    }
    return kept;
  };

  const tail = dedupeChunks(tailParts, 24);
  const tailWords = tail.reduce((sum, c) => sum + c.split(/\s+/).length, 0);
  const head = dedupeChunks(parts, Math.max(32, 72 - tailWords));
  const headKeys = new Set(head.map((c) => c.toLowerCase()));
  const finalChunks = [...head, ...tail.filter((c) => !headKeys.has(c.toLowerCase()))];

  return {
    prompt: finalChunks.join(", "),
    negative: Array.from(
      new Set(negParts.flatMap((n) => n.split(",").map((s) => s.trim()).filter(Boolean))),
    ).join(", "),
    seedBase: scene.seed ?? seedBase,
  };
}
