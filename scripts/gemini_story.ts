/**
 * Gemini-driven dynamic story generator for pocket-montage.
 *
 * Unlike the legacy hardcoded characters/cast.json picker, this script asks Gemini
 * to invent the story's own cast (concrete SD 1.5 appearance + voice preset/pitch/speed),
 * map each scene to its cast member and speaker, and write literal, tale-faithful
 * 2-line visual_prompts without euphemisms or name-stripping regex corruption.
 *
 * Usage:
 *   bun run scripts/gemini_story.ts --count 1 --scenes 20
 *   bun run scripts/gemini_story.ts --idea "A tiny lantern bug helps a sleepy owl" --theme bedtime --scenes 20
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "fs";
import { join, resolve } from "path";

const ROOT = resolve(import.meta.dir, "..");
const STORIES_DIR = join(ROOT, "stories");
const CONFIG_PATH = join(ROOT, "config.json");

const VALID_SFX = new Set([
  "./assets/sfx/page_flip.wav",
  "./assets/sfx/chime.wav",
  "./assets/sfx/pop.wav",
  "./assets/sfx/whoosh.wav",
  "./assets/sfx/sparkle.wav",
  "./assets/sfx/magic.wav",
  "./assets/sfx/jingle.wav",
]);
const MOTIONS = ["zoom_in", "zoom_out", "pan_left", "pan_right"] as const;
const VIEWS = ["back", "top", "side_hoodie", "over_shoulder", "scenic"] as const;

interface AppConfig {
  tts: {
    defaultVoice: string;
    voices: Record<string, { model: string; lengthScale: number; pitch?: number }>;
  };
  themes: Record<string, unknown>;
}

interface DynamicCastMember {
  id: string;
  name: string;
  species: string;
  framing: "face_hidden" | "scenic_object" | "storybook_portrait";
  visual_lock: string;
  seed_base: number;
  voice: {
    speaker: string;
    lengthScale: number;
    pitch: number;
  };
}

interface DynamicObjectItem {
  id: string;
  name: string;
  description: string;
}

interface GeneratedStory {
  slug: string;
  title: string;
  theme: string;
  motive: string;
  moral: string;
  narrator: "narrator_f" | "narrator_m";
  attributes: {
    art_style: string;
    palette: string;
    setting: string;
  };
  cast: DynamicCastMember[];
  objects?: DynamicObjectItem[];
  scenes: Array<{
    id: number;
    speaker: string;
    characters?: string[];
    view: (typeof VIEWS)[number];
    narration: string;
    visual_prompt: string;
    sfx?: string;
    motion: (typeof MOTIONS)[number];
    duration_sec: number;
  }>;
}

function getFlag(name: string): string | null {
  const idx = Bun.argv.indexOf(name);
  if (idx === -1) return null;
  return Bun.argv[idx + 1] ?? null;
}

function loadDotEnv(filePath: string): Record<string, string> {
  if (!existsSync(filePath)) return {};
  const out: Record<string, string> = {};
  for (const rawLine of readFileSync(filePath, "utf-8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function resolveGeminiCreds(): { apiKey: string; model: string } {
  const localEnv = loadDotEnv(join(ROOT, ".env"));
  const swingEnv = loadDotEnv("/home/ashit/projects/agy-swing/.env");
  const apiKey = (process.env.GEMINI_API_KEY ?? localEnv.GEMINI_API_KEY ?? swingEnv.GEMINI_API_KEY ?? "").trim();
  const model =
    (process.env.GEMINI_MODEL ?? localEnv.GEMINI_MODEL ?? swingEnv.GEMINI_MODEL ?? "gemini-3.5-flash-lite").trim() ||
    "gemini-3.5-flash-lite";
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY not found in env, pocket-montage/.env, or ../agy-swing/.env");
  }
  return { apiKey, model };
}

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

function nextStoryNumber(): number {
  if (!existsSync(STORIES_DIR)) return 1;
  let max = 0;
  for (const entry of readdirSync(STORIES_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const m = entry.name.match(/^(\d{3})-/);
    if (m) max = Math.max(max, Number.parseInt(m[1]!, 10));
  }
  return max + 1;
}

function existingTitles(): string[] {
  if (!existsSync(STORIES_DIR)) return [];
  const titles: string[] = [];
  for (const entry of readdirSync(STORIES_DIR, { withFileTypes: true })) {
    const sbPath = join(STORIES_DIR, entry.name, "storyboard.json");
    if (!existsSync(sbPath)) continue;
    try {
      const sb = JSON.parse(readFileSync(sbPath, "utf-8")) as { title?: string };
      if (sb.title) titles.push(sb.title);
    } catch {
      // ignore malformed
    }
  }
  return titles;
}

async function callGeminiJson(prompt: string, maxTokens = 8192): Promise<unknown> {
  const { apiKey, model } = resolveGeminiCreds();
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const maxAttempts = 6;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.7,
            maxOutputTokens: maxTokens,
            responseMimeType: "application/json",
          },
        }),
        signal: AbortSignal.timeout(90_000),
      });
      if (res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) {
        const waitMs = Math.min(30_000, 3000 * attempt);
        console.warn(`[GEMINI] HTTP ${res.status} (attempt ${attempt}/${maxAttempts}), waiting ${waitMs / 1000}s...`);
        await Bun.sleep(waitMs);
        continue;
      }
      if (!res.ok) {
        throw new Error(`Gemini HTTP ${res.status}: ${(await res.text()).slice(0, 400)}`);
      }
      const data = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      const raw =
        data.candidates?.[0]?.content?.parts
          ?.map((p) => p.text ?? "")
          .join("")
          .trim() ?? "";
      if (!raw) throw new Error("Gemini returned empty text");
      const cleaned = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
      return JSON.parse(cleaned);
    } catch (err) {
      if (attempt === maxAttempts) throw err;
      const waitMs = Math.min(30_000, 3000 * attempt);
      console.warn(
        `[GEMINI] Attempt ${attempt}/${maxAttempts} failed: ${err instanceof Error ? err.message : String(err)}. Retrying in ${waitMs / 1000}s...`,
      );
      await Bun.sleep(waitMs);
    }
  }
  throw new Error("Gemini failed after retries");
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

function sanitizeAndSave(raw: GeneratedStory, cfg: AppConfig, targetScenes: number, resolution: string): string {
  const validThemes = Object.keys(cfg.themes);
  const theme = validThemes.includes(raw.theme) ? raw.theme : validThemes[0] ?? "peaceful";
  const narrator: "narrator_f" | "narrator_m" = raw.narrator === "narrator_m" ? "narrator_m" : "narrator_f";
  const validVoices = new Set(Object.keys(cfg.tts.voices));

  // Build normalized dynamic cast map
  const castObj: Record<string, DynamicCastMember> = {};
  const castList = Array.isArray(raw.cast) ? raw.cast.slice(0, 5) : [];
  castList.forEach((c, idx) => {
    const id = slugify(c.id || c.name || `char${idx + 1}`).replace(/-/g, "_");
    if (!id) return;
    const basePreset = validVoices.has(c.voice?.speaker ?? "") ? c.voice.speaker : narrator;
    const baseCfg = cfg.tts.voices[basePreset]!;
    const framing =
      c.framing === "storybook_portrait" || c.framing === "scenic_object" || c.framing === "face_hidden"
        ? c.framing
        : "storybook_portrait";
    castObj[id] = {
      id,
      name: (c.name || id).trim(),
      species: (c.species || "storybook character").trim(),
      framing,
      visual_lock: String(c.visual_lock ?? "").replace(/_/g, " ").trim(),
      seed_base: Number.isInteger(c.seed_base) && c.seed_base > 0 ? c.seed_base : 6100 + idx * 300,
      voice: {
        speaker: basePreset,
        lengthScale: clamp(Number(c.voice?.lengthScale ?? baseCfg.lengthScale), 1.02, 1.24),
        pitch: clamp(Number(c.voice?.pitch ?? baseCfg.pitch ?? 1.0), 0.9, 1.18),
      },
    };
  });
  const allowedCastIds = new Set(Object.keys(castObj));

  // Build normalized recurring objects map (referenced as @id inside visual_prompt)
  const objectsObj: Record<string, { name: string; description: string }> = {};
  const objList = Array.isArray(raw.objects) ? raw.objects.slice(0, 6) : [];
  objList.forEach((o, idx) => {
    const id = slugify(o.id || o.name || `obj${idx + 1}`).replace(/-/g, "_");
    if (!id || allowedCastIds.has(id)) return;
    const desc = String(o.description ?? "").replace(/_/g, " ").trim();
    const name = String(o.name ?? id).replace(/_/g, " ").trim();
    if (desc) objectsObj[id] = { name: name || id, description: desc };
  });

  if (!Array.isArray(raw.scenes) || raw.scenes.length < 5) {
    throw new Error(`Invalid scene list (got ${raw.scenes?.length ?? 0}, expected ~${targetScenes})`);
  }

  let prevMotion = "";
  const cleanScenes = raw.scenes.slice(0, targetScenes).map((s, idx) => {
    const id = idx + 1;
    const chars = Array.isArray(s.characters)
      ? s.characters
          .map((c) => slugify(String(c)).replace(/-/g, "_"))
          .filter((c) => allowedCastIds.has(c))
          .slice(0, 1)
      : [];

    const view: (typeof VIEWS)[number] = "scenic";

    const rawSpeaker = slugify(String(s.speaker ?? "")).replace(/-/g, "_");
    const speaker =
      rawSpeaker === "narrator_f" || rawSpeaker === "narrator_m" || allowedCastIds.has(rawSpeaker)
        ? rawSpeaker
        : narrator;

    let motion = MOTIONS.includes(s.motion) ? s.motion : MOTIONS[idx % MOTIONS.length]!;
    if (motion === prevMotion) {
      motion = MOTIONS[(MOTIONS.indexOf(motion) + 1) % MOTIONS.length]!;
    }
    prevMotion = motion;

    // Preserve underscores inside @alias tokens, strip underscores everywhere else, enforce <= 2 lines
    const lines = String(s.visual_prompt ?? "")
      .replace(/(^|\s)@([a-zA-Z0-9_]+)/g, (_m, sp: string, id: string) => `${sp}\u0000${id.toLowerCase()}\u0001`)
      .replace(/_/g, " ")
      .replace(/\u0000([a-z0-9_]+)\u0001/g, "@$1")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 2);

    const sceneOut: Record<string, unknown> = { id, speaker };
    if (chars.length > 0) sceneOut.characters = chars;
    sceneOut.view = view;
    sceneOut.narration = String(s.narration ?? "").trim();
    sceneOut.visual_prompt = lines.join("\n");
    if (s.sfx && VALID_SFX.has(s.sfx)) sceneOut.sfx = s.sfx;
    sceneOut.motion = motion;
    sceneOut.duration_sec = clamp(Math.round(Number(s.duration_sec) || 6), 4, 9);
    return sceneOut;
  });

  const num = String(nextStoryNumber()).padStart(3, "0");
  const slug = slugify(raw.slug || raw.title || `story-${num}`);
  const folder = `${num}-${slug}`;
  const dir = join(STORIES_DIR, folder);
  mkdirSync(join(dir, "scenes", "candidates"), { recursive: true });
  mkdirSync(join(dir, "audio"), { recursive: true });
  mkdirSync(join(dir, "out"), { recursive: true });

  const storyboard = {
    title: raw.title.trim(),
    resolution,
    fps: 30,
    theme,
    attributes: {
      art_style: (raw.attributes?.art_style || "cute 3d cartoon animation, cheerful playful look").trim(),
      palette: (raw.attributes?.palette || "warm gold, soft teal, cream").replace(/_/g, " ").trim(),
      setting: (raw.attributes?.setting || "sunlit meadow").replace(/_/g, " ").trim(),
    },
    ...(Object.keys(objectsObj).length > 0 ? { objects: objectsObj } : {}),
    scenes: cleanScenes,
  };

  writeFileSync(join(dir, "cast.json"), JSON.stringify({ characters: castObj }, null, 2) + "\n");
  writeFileSync(join(dir, "storyboard.json"), JSON.stringify(storyboard, null, 2) + "\n");

  const castSummaryLines = Object.values(castObj)
    .map((c) => `${c.name} \`${c.id}\` (${c.species}, voice: \`${c.voice.speaker}\` pitch=${c.voice.pitch} scale=${c.voice.lengthScale})`)
    .join(", ");
  writeFileSync(
    join(dir, "brief.md"),
    `# ${storyboard.title}\n\n- **Theme:** \`${theme}\`\n- **Format:** \`${resolution}\` (Dynamic Gemini cast, ${cleanScenes.length} scenes)\n- **Cast:** ${castSummaryLines}\n- **Motive:** ${(raw.motive || "").trim()}\n- **Moral:** ${(raw.moral || "").trim()}\n`,
  );

  return folder;
}

async function main() {
  const cfg = JSON.parse(readFileSync(CONFIG_PATH, "utf-8")) as AppConfig;
  const idea = getFlag("--idea");
  const requestedTheme = getFlag("--theme");
  const targetScenes = Number.parseInt(getFlag("--scenes") ?? "20", 10) || 20;
  const resolution = getFlag("--resolution") ?? "1080x1920";
  const count = Math.max(1, Number.parseInt(getFlag("--count") ?? "1", 10) || 1);
  const voiceSummary = Object.entries(cfg.tts.voices)
    .map(([k, v]) => `${k} (scale=${v.lengthScale}, pitch=${v.pitch ?? 1.0})`)
    .join(", ");
  const themesList = Object.keys(cfg.themes).join(", ");

  for (let i = 0; i < count; i++) {
    const used = existingTitles();
    const prompt = `Create ONE original children's storybook video package for a ${resolution} 30fps YouTube Short (${targetScenes} scenes, strictly < 170 seconds total).

${idea ? `Story idea to develop: ${idea}` : "Invent a fresh, charming, visually concrete children's story idea that renders cleanly in a cute 3D cartoon animation model (clear animals, kids, toys, nature landmarks; avoid abstract concepts)."}
${requestedTheme ? `Required theme: ${requestedTheme}` : `Pick a theme from: ${themesList}`}

Do NOT repeat these existing stories:
${used.map((t) => `- ${t}`).join("\n") || "- (none)"}

Available voice presets for "narrator" and each character's "voice.speaker":
${voiceSummary}

Design a story-specific cast (2-4 characters) tailored to THIS tale. Each character "id" becomes an "@<id>" alias you MUST use in "visual_prompt" (we automatically replace "@<id>" with "visual_lock" at render time!). For each character choose:
- "id": lowercase snake_case alias (e.g. "rory", "ember")
- "name": character name (used in narration only, never in visual_prompt)
- "species": concrete noun (e.g. "orange tabby kitten", "little girl", "golden lion cub")
- "framing": "storybook_portrait" (for expressive characters/animals/kids), or "scenic_object" (for natural elements/objects)
- "visual_lock": concise 3-6 word CONCRETE appearance with 1 distinct color/accessory (e.g. "cute golden lion cub, red scarf") — avoid conflicting colors
- "seed_base": integer like 6100, 6400, 6700
- "voice": { "speaker": "<preset from list above>", "lengthScale": 1.05-1.22, "pitch": 0.92-1.16 } (keep narrator gentle & slow around scale 1.17-1.18; cute kid voices warm & sweet around pitch 1.10-1.16, scale 1.06-1.10; warm elders around pitch 0.92-0.96, scale 1.18-1.22)

Also define 2-5 recurring story "objects" (key props/landmarks/vehicles like a lantern, bridge, cloud, bell, wagon). Each object "id" becomes an "@<id>" alias you MUST use in "visual_prompt":
- "id": lowercase snake_case alias (distinct from cast ids, e.g. "golden_cloud", "wish_bell")
- "name": short plain name (e.g. "golden cloud")
- "description": concise 3-5 concrete words (e.g. "glowing golden cloud")

Write EXACTLY ${targetScenes} cohesive scenes:
- Narration: 1-2 sweet, gentle, unhurried read-aloud sentences, 11-16 words per scene with adorable cozy charm. NEVER put "@alias" in narration — always use real names ("Rory") and natural words! Include 2-3 kid prompts ("Can you spot it?", "Let's count: one, two, three!").
- NEVER use elongated spellings like "hmmmm", "shhh", "mmm", "brrr", "zzz" in narration (write "hmm", "hum", "hush", "aw", "burr" so TTS reads naturally).
- Each scene sets "characters": ["id"] (MAX 1 id per scene, or omit for scenic-only shots) and "speaker": "narrator_f" | "narrator_m" | cast id.
- "visual_prompt" MUST use "@<alias>" tokens for characters and recurring objects so they stay 100% consistent across scenes! STRICTLY 2 short lines (<=22 words before alias expansion), NO underscores except inside "@alias", NO character proper names, NO words like "storybook", "frame", "panel", "comic", or "still", positive descriptive words only:
  - Line 1: shot distance + angle + "@char_id" (if character shot) + position + action + "@object_id" matching narration.
  - Line 2: lighting, simple background depth, time of day.
- "sfx": sprinkle cute sounds from ./assets/sfx/{page_flip,chime,pop,whoosh,sparkle,magic,jingle}.wav.
- "motion": vary across neighboring scenes ("zoom_in" | "zoom_out" | "pan_left" | "pan_right").

Return ONLY valid JSON:
{
  "slug": "kebab-case-slug",
  "title": "Story Title",
  "theme": "<theme>",
  "narrator": "narrator_f" | "narrator_m",
  "motive": "1-2 sentences",
  "moral": "1 warm sentence",
  "attributes": { "art_style": "cute 3d cartoon animation, cheerful playful look", "palette": "color 1, color 2, color 3", "setting": "4-7 word setting" },
  "cast": [ ... ],
  "objects": [ { "id": "golden_cloud", "name": "golden cloud", "description": "glowing golden cloud" } ],
  "scenes": [ { "id": 1, "speaker": "...", "characters": ["..."], "view": "scenic", "narration": "...", "visual_prompt": "Line 1.\\nLine 2.", "sfx": "...", "motion": "zoom_in", "duration_sec": 6 } ]
}`;

    console.log(`\n[GEMINI] Generating story ${i + 1}/${count} (${targetScenes} scenes)...`);
    const generated = (await callGeminiJson(prompt, 8192)) as GeneratedStory;
    const folder = sanitizeAndSave(generated, cfg, targetScenes, resolution);
    console.log(`[OK] Saved stories/${folder} — "${generated.title}" (${generated.theme}, ${generated.cast?.length ?? 0} cast, ${targetScenes} scenes)`);
  }
}

await main();
