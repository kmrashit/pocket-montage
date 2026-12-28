import { existsSync } from "fs";
import { loadCast } from "../core/config.ts";
import { runCmd } from "../core/process.ts";
import { extractJsonObject, parseResolution } from "../core/text.ts";
import type { Config, ProjectPaths, Storyboard } from "../core/types.ts";
import { buildStoryboardPrompt, selectCastForStory } from "../prompts/index.ts";

export function validateStoryboard(raw: unknown): Storyboard {
  if (!raw || typeof raw !== "object") throw new Error("Storyboard must be a JSON object");
  const sb = raw as Partial<Storyboard>;
  if (!sb.title || typeof sb.title !== "string") throw new Error("Missing storyboard title");
  if (!sb.resolution || typeof sb.resolution !== "string") throw new Error("Missing storyboard resolution");
  parseResolution(sb.resolution);
  if (typeof sb.fps !== "number" || sb.fps <= 0) throw new Error("Invalid storyboard fps");
  if (!Array.isArray(sb.scenes) || sb.scenes.length === 0) throw new Error("Storyboard needs at least 1 scene");
  for (const s of sb.scenes) {
    if (typeof s.id !== "number") throw new Error("Each scene requires a numeric id");
    if (typeof s.narration !== "string") throw new Error(`Scene ${s.id}: missing narration`);
    if (typeof s.visual_prompt !== "string") throw new Error(`Scene ${s.id}: missing visual_prompt`);
    if (!["zoom_in", "zoom_out", "pan_left", "pan_right"].includes(s.motion)) {
      throw new Error(`Scene ${s.id}: unsupported motion "${s.motion}"`);
    }
    if (typeof s.duration_sec !== "number" || s.duration_sec <= 0) {
      throw new Error(`Scene ${s.id}: invalid duration_sec`);
    }
    if (s.view && !["back", "top", "side_hoodie", "over_shoulder", "scenic"].includes(s.view)) {
      throw new Error(`Scene ${s.id}: unsupported view "${s.view}"`);
    }
  }
  return sb as Storyboard;
}

export async function generateStoryboard(
  cfg: Config,
  paths: ProjectPaths,
  storyPrompt: string,
  opts?: { resolution?: string; theme?: string; targetScenes?: number; group?: string },
): Promise<Storyboard> {
  if (!existsSync(cfg.bins.llama)) throw new Error(`Missing ${cfg.bins.llama}`);
  if (!existsSync(cfg.llm.model)) throw new Error(`Missing LLM model ${cfg.llm.model}`);
  if (!existsSync(cfg.paths.storyboardSchema)) throw new Error(`Missing schema ${cfg.paths.storyboardSchema}`);

  const resolution = opts?.resolution ?? cfg.video.defaultResolution ?? "1080x1920";
  const theme = opts?.theme ?? "forest";
  const targetScenes = opts?.targetScenes ?? 16;
  const cast = loadCast(paths.castPath);
  const selected = selectCastForStory(cast, storyPrompt, theme, { group: opts?.group });
  console.log(`[CAST] Selected group="${selected.group}" (${selected.members.map((c) => c.id).join(", ") || "none"})`);

  const castSummary = selected.members
    .map((c) => {
      const mode =
        c.framing === "storybook_portrait"
          ? "scenic (full storybook look; may pair 1-4 friends)"
          : c.framing === "scenic_object"
            ? "scenic"
            : "back/top/side_hoodie/over_shoulder";
      return `${c.id} (${c.name}, ${c.species ?? c.group ?? "character"}, view=${mode}: ${c.visual_lock ?? c.tone ?? "storybook character"})`;
    })
    .join("; ");

  const { width: resW, height: resH } = parseResolution(resolution);
  const fullPrompt = buildStoryboardPrompt({
    resolution,
    theme,
    targetScenes,
    isShort: resH > resW,
    castSummary,
    storyPrompt,
  });

  const args = [
    cfg.bins.llama,
    "-m",
    cfg.llm.model,
    "-lm",
    cfg.llm.loadMode,
    "-fit",
    cfg.llm.fit,
    "-c",
    String(cfg.llm.ctxSize),
    "-t",
    String(cfg.llm.threads),
    "-n",
    String(cfg.llm.maxTokens),
    "-rea",
    cfg.llm.reasoning,
    "-jf",
    cfg.paths.storyboardSchema,
    "-p",
    fullPrompt,
  ];
  if (cfg.llm.singleTurn) args.push("-st");

  console.log(`\n[LLM] Generating ${paths.storyboard}...`);
  const res = await runCmd(args);
  if (!res.ok) throw new Error(`llama-cli failed: ${res.stderr}`);

  const parsed = validateStoryboard(JSON.parse(extractJsonObject(res.stdout)));
  await Bun.write(paths.storyboard, JSON.stringify(parsed, null, 2) + "\n");
  console.log(`[LLM] Saved storyboard "${parsed.title}" (${parsed.scenes.length} scenes)`);
  return parsed;
}
