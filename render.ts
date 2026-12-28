import { getFlagValue } from "./src/core/text.ts";
import { runRenderPipeline } from "./src/pipeline/render-story.ts";

const argv = Bun.argv;
const scenesFlag = getFlagValue(argv, "--scenes");
const candFlag = getFlagValue(argv, "--candidates");

runRenderPipeline({
  projectDir: getFlagValue(argv, "--project"),
  prompt: getFlagValue(argv, "--prompt"),
  planOnly: argv.includes("--plan-only"),
  checkOnly: argv.includes("--check"),
  mergeOnly: argv.includes("--merge-only"),
  resolution: getFlagValue(argv, "--resolution") ?? undefined,
  theme: getFlagValue(argv, "--theme") ?? undefined,
  group: getFlagValue(argv, "--group") ?? undefined,
  targetScenes: scenesFlag ? Math.max(10, Number.parseInt(scenesFlag, 10)) : undefined,
  candidates: candFlag ? Math.max(1, Number.parseInt(candFlag, 10)) : undefined,
  candidatesOnly: argv.includes("--candidates-only"),
  regenImages: argv.includes("--regen-images"),
  rebuildClips: argv.includes("--rebuild-clips"),
}).catch((err) => {
  console.error(`\n[FATAL] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
