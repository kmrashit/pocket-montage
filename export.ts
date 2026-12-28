import { getFlagValue } from "./src/core/text.ts";
import { exportProjectVideo } from "./src/integrations/export.ts";

try {
  const projectDir = getFlagValue(Bun.argv, "--project");
  const positional = Bun.argv.slice(2).filter((a, i, arr) => {
    if (a === "--project") return false;
    if (i > 0 && arr[i - 1] === "--project") return false;
    return !a.startsWith("--");
  });
  exportProjectVideo({ projectDir, videoArg: positional[0] });
} catch (err) {
  console.error(`[ERROR] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
