import { runTelegramBot, sendBundleToTelegram } from "./src/integrations/telegram.ts";

export { loadTelegramConfig, runTelegramBot, sendBundleToTelegram, sendTelegramMessage, tgCall } from "./src/integrations/telegram.ts";

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args[0] === "--send") {
    const target = args[1];
    if (!target) {
      console.error("Usage: bun run telegram.ts --send stories/<slug>");
      process.exit(1);
    }
    const r = await sendBundleToTelegram(target, { force: true });
    console.log(r.ok ? `[TG] ${r.message}` : `[TG] Failed: ${r.message}`);
    process.exit(r.ok ? 0 : 1);
  } else {
    await runTelegramBot();
  }
}
