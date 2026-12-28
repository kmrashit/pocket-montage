export function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/['’]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "video"
  );
}

export function stripAnsi(line: string): string {
  return line.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
}

export function padId(id: number): string {
  return String(id).padStart(2, "0");
}

export function parseResolution(res: string): { width: number; height: number } {
  const match = res.match(/^(\d+)x(\d+)$/);
  if (!match) {
    throw new Error(`Invalid resolution "${res}", expected WIDTHxHEIGHT (e.g. 1080x1920)`);
  }
  return { width: Number(match[1]), height: Number(match[2]) };
}

export function hashSeed(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % 800000;
}

export function extractJsonObject(raw: string): string {
  const start = raw.indexOf("{");
  if (start === -1) throw new Error("No JSON object found in LLM output");
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return raw.slice(start, i + 1);
    }
  }
  throw new Error("Unterminated JSON object in LLM output");
}

/**
 * Normalizes interjections and elongated spellings so Piper's espeak-ng phonemizer
 * speaks them naturally instead of spelling letters (e.g. "hmmmm" -> "h m m m").
 * Original narration text is preserved unchanged for .srt captions and metadata.
 */
export function normalizeTtsText(raw: string): string {
  return raw
    .replace(/\bmm[- ]?h+m+\b/gi, "uh huh")
    .replace(/\bh+m{3,}\b/gi, "hum")
    .replace(/\bhh+m{2,}\b/gi, "hmm")
    .replace(/\bm{2,}\b/gi, "hmm")
    .replace(/\bsh{2,}\b/gi, "hush")
    .replace(/\ba+w{2,}\b/gi, (m) => (m[0] === m[0]?.toUpperCase() ? "Aw" : "aw"))
    .replace(/\bbr{2,}\b/gi, (m) => (m[0] === m[0]?.toUpperCase() ? "Burr" : "burr"))
    .replace(/\bbz{2,}\b/gi, "buzz")
    .replace(/\s*\bz{3,}\b/gi, "")
    .replace(/\bya+y{2,}\b/gi, (m) => (m[0] === m[0]?.toUpperCase() ? "Yay" : "yay"))
    .replace(/\bo+h{2,}\b/gi, (m) => (m[0] === m[0]?.toUpperCase() ? "Oh" : "oh"))
    .replace(/\bwh+o+a{2,}\b/gi, (m) => (m[0] === m[0]?.toUpperCase() ? "Whoa" : "whoa"))
    .replace(/\s*—\s*/g, ", ")
    .replace(/([!?]){2,}/g, "$1")
    .replace(/\s+([.,!?])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function formatSrtTime(sec: number): string {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const rem = ms % 1000;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(rem).padStart(3, "0")}`;
}

export function formatChapterTime(sec: number): string {
  const total = Math.max(0, Math.floor(sec));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function formatMB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function getFlagValue(argv: string[], flag: string): string | null {
  const idx = argv.indexOf(flag);
  return idx !== -1 && argv[idx + 1] ? argv[idx + 1]! : null;
}
