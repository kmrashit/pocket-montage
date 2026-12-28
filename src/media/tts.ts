import { existsSync, rmSync } from "fs";
import { runCmd } from "../core/process.ts";
import { normalizeTtsText } from "../core/text.ts";
import type { CastMember, Config, VoiceConfig } from "../core/types.ts";

export function clampPitch(rawPitch = 1.0): number {
  return Math.max(0.88, Math.min(1.18, rawPitch));
}

export function buildTtsPolishFilter(rawPitch = 1.0, extraFilters: string[] = []): string {
  const pitch = clampPitch(rawPitch);
  const needsPitch = Math.abs(pitch - 1.0) > 0.01;
  const formant = pitch > 1.0 ? "shifted" : "preserved";
  const parts = [
    "volume=0.88",
    ...(needsPitch ? [`rubberband=pitch=${pitch.toFixed(3)}:formant=${formant}`] : []),
    "highpass=f=85",
    "treble=g=2.5:f=3200",
    "alimiter=limit=0.92",
    ...extraFilters,
  ];
  return parts.join(",");
}

export function resolveVoice(
  cfg: Pick<Config, "tts">,
  speaker: string | undefined,
  cast: Record<string, CastMember>,
): { name: string; voice: VoiceConfig } {
  const requested = speaker?.trim().toLowerCase();
  const castVoice = requested ? cast[requested]?.voice : undefined;
  if (castVoice?.model && existsSync(castVoice.model)) {
    return {
      name: requested!,
      voice: {
        model: castVoice.model,
        lengthScale: castVoice.lengthScale ?? 1.0,
        pitch: castVoice.pitch ?? 1.0,
      },
    };
  }
  const voiceKey = (castVoice?.speaker ?? requested)?.toLowerCase();
  if (voiceKey && cfg.tts.voices[voiceKey] && existsSync(cfg.tts.voices[voiceKey]!.model)) {
    const base = cfg.tts.voices[voiceKey]!;
    return {
      name: voiceKey,
      voice: {
        model: base.model,
        lengthScale: castVoice?.lengthScale ?? base.lengthScale,
        pitch: castVoice?.pitch ?? base.pitch ?? 1.0,
      },
    };
  }
  if (voiceKey && cfg.tts.voices[voiceKey]) {
    console.warn(
      `[WARN] Voice "${voiceKey}" model missing (${cfg.tts.voices[voiceKey]!.model}); falling back to "${cfg.tts.defaultVoice}".`,
    );
  }
  const fallback = cfg.tts.voices[cfg.tts.defaultVoice];
  if (!fallback) {
    throw new Error(`Default voice "${cfg.tts.defaultVoice}" not defined in config.json`);
  }
  return { name: cfg.tts.defaultVoice, voice: fallback };
}

export async function synthesizeVoiceover(opts: {
  piperBin: string;
  voice: VoiceConfig;
  text: string;
  outPath: string;
  extraAudioFilters?: string[];
  mono?: boolean;
}): Promise<{ pitch: number }> {
  const rawWav = `${opts.outPath}.raw.wav`;
  const tts = await runCmd(
    [
      opts.piperBin,
      "--model",
      opts.voice.model,
      "--length_scale",
      String(opts.voice.lengthScale),
      "--output_file",
      rawWav,
    ],
    normalizeTtsText(opts.text),
  );
  if (!tts.ok) {
    if (existsSync(rawWav)) rmSync(rawWav, { force: true });
    throw new Error(`piper failed: ${tts.stderr}`);
  }
  const pitch = clampPitch(opts.voice.pitch ?? 1.0);
  const filter = buildTtsPolishFilter(pitch, opts.extraAudioFilters);
  const ffArgs = ["ffmpeg", "-y", "-i", rawWav, "-af", filter, ...(opts.mono ? ["-ac", "1"] : []), opts.outPath];
  const pf = await runCmd(ffArgs);
  if (existsSync(rawWav)) rmSync(rawWav, { force: true });
  if (!pf.ok) throw new Error(`ffmpeg voice polish failed: ${pf.stderr}`);
  return { pitch };
}
