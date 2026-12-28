# `prompts/` — Editable Prompt Templates

All LLM and image prompts live here so you can read and tune them without touching TypeScript code. Changes take effect immediately on the next render (no server restart needed).

## Files

| Path | Used By | Purpose |
| :--- | :--- | :--- |
| `storyboard.txt` | `render.ts` (`llama-cli`) | Storyboard generation prompt template. Supports `{{resolution}}`, `{{theme}}`, `{{targetScenes}}`, `{{durationRule}}`, `{{castRule}}`, `{{storyPrompt}}`. |
| `image/style.txt` | `render.ts`, `server.ts` (remote `sd-server`) | Global art style prefix (used when a story has no custom `attributes.art_style`). |
| `image/views.json` | `render.ts`, `server.ts` (remote `sd-server`) | Camera framing snippets (`back`, `top`, `side_hoodie`, `over_shoulder`), rotation cycle, and optional face-hiding negative tags. |
| `image/defaults.json` | `server.ts` | Default `attributes`, starter narration, and visual prompt for newly created story scaffolds. |
| `stories/auto-seeds.json` | `server.ts` | Starter story ideas picked by **Auto-Make Video** (supports `{name}` placeholder). |

Character-specific `visual_lock` and `negative_prompt` live in [cast.json](../characters/cast.json).
