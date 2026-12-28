import { existsSync } from "fs";
import type { Motion } from "../core/types.ts";

export function buildExactAudioFilter(durationSec: number, sampleRate = 44100): string {
  const exactSamples = Math.max(1, Math.round(durationSec * sampleRate));
  return `aresample=${sampleRate},aformat=sample_fmts=fltp:channel_layouts=stereo,apad=whole_len=${exactSamples},atrim=end_sample=${exactSamples},asetpts=PTS-STARTPTS`;
}

export function buildVideoFilter(opts: {
  motion: Motion;
  width: number;
  height: number;
  fps: number;
  frames: number;
  preScale: number;
  saturation: number;
  contrast: number;
  brightness: number;
  durationSec: number;
  sceneFadeSec: number;
}): string {
  const preW = Math.round(opts.width * opts.preScale);
  const preH = Math.round(opts.height * opts.preScale);
  const base = `scale=${preW}:${preH}:force_original_aspect_ratio=increase,crop=${preW}:${preH}`;

  const zExpr =
    opts.motion === "zoom_out"
      ? "if(eq(on,1),1.15,max(1.0,zoom-0.0015))"
      : opts.motion === "zoom_in"
        ? "min(zoom+0.0015,1.15)"
        : "1.12";

  const xExpr =
    opts.motion === "pan_left"
      ? `(iw-iw/zoom)*(1-on/${Math.max(opts.frames, 1)})`
      : opts.motion === "pan_right"
        ? `(iw-iw/zoom)*(on/${Math.max(opts.frames, 1)})`
        : "iw/2-(iw/zoom/2)";

  const yExpr = "ih/2-(ih/zoom/2)";
  const grade = `eq=saturation=${opts.saturation.toFixed(2)}:contrast=${opts.contrast.toFixed(2)}:brightness=${opts.brightness.toFixed(2)}`;
  const fade =
    opts.sceneFadeSec > 0 && opts.durationSec > opts.sceneFadeSec * 2.5
      ? `,fade=t=in:st=0:d=${opts.sceneFadeSec.toFixed(2)},fade=t=out:st=${(opts.durationSec - opts.sceneFadeSec).toFixed(2)}:d=${opts.sceneFadeSec.toFixed(2)}`
      : "";

  return `${base},zoompan=z='${zExpr}':x='${xExpr}':y='${yExpr}':d=${opts.frames}:s=${opts.width}x${opts.height}:fps=${opts.fps},${grade}${fade}`;
}

export function buildClipFfmpegArgs(opts: {
  imgPath: string;
  wavPath: string;
  sfxPath?: string | null;
  clipPath: string;
  vf: string;
  frames: number;
  duration: number;
  fps: number;
  preset: string;
  crf: number;
  sfxVolume: number;
}): string[] {
  const args = ["-y", "-loop", "1", "-i", opts.imgPath];
  const hasWav = existsSync(opts.wavPath);
  const validSfx = opts.sfxPath && existsSync(opts.sfxPath) ? opts.sfxPath : null;

  if (hasWav) {
    args.push("-i", opts.wavPath);
  } else {
    args.push("-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=44100");
  }
  if (validSfx) {
    args.push("-i", validSfx);
  }

  const exactSamples = Math.max(1, Math.round(opts.duration * 44100));
  const padExpr = buildExactAudioFilter(opts.duration, 44100);

  if (validSfx) {
    args.push(
      "-filter_complex",
      `[1:a]${padExpr}[vox];[2:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${opts.sfxVolume.toFixed(2)}[sfx];[vox][sfx]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,atrim=end_sample=${exactSamples},asetpts=PTS-STARTPTS[aout]`,
      "-map",
      "0:v",
      "-map",
      "[aout]",
    );
  } else {
    args.push("-af", padExpr);
  }

  args.push(
    "-vf",
    opts.vf,
    "-frames:v",
    String(opts.frames),
    "-t",
    opts.duration.toFixed(6),
    "-r",
    String(opts.fps),
    "-fps_mode",
    "cfr",
    "-c:v",
    "libx264",
    "-preset",
    opts.preset,
    "-crf",
    String(opts.crf),
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-ar",
    "44100",
    "-ac",
    "2",
    opts.clipPath,
  );

  return args;
}

export function buildExtractPcmArgs(opts: {
  clipPath: string | null;
  outPcmPath: string;
  durationSec: number;
}): string[] {
  const audFilter = buildExactAudioFilter(opts.durationSec, 44100);
  if (opts.clipPath) {
    return ["ffmpeg", "-y", "-i", opts.clipPath, "-vn", "-af", audFilter, "-f", "s16le", "-ar", "44100", "-ac", "2", opts.outPcmPath];
  }
  return [
    "ffmpeg",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "anullsrc=channel_layout=stereo:sample_rate=44100",
    "-af",
    audFilter,
    "-f",
    "s16le",
    "-ar",
    "44100",
    "-ac",
    "2",
    opts.outPcmPath,
  ];
}

export function buildMuxArgs(opts: {
  rawConcatPath: string;
  joinedPcmPath: string;
  finalPath: string;
  totalDur: number;
  bgmPath?: string | null;
  bgmVolume: number;
  bgmFadeSec: number;
  loudnorm: boolean;
}): string[] {
  const fadeOutStart = Math.max(0, opts.totalDur - opts.bgmFadeSec).toFixed(2);
  const fadeChain =
    opts.totalDur > opts.bgmFadeSec * 2
      ? `,afade=t=in:st=0:d=${opts.bgmFadeSec},afade=t=out:st=${fadeOutStart}:d=${opts.bgmFadeSec}`
      : "";
  const normChain = opts.loudnorm ? ",loudnorm=I=-16:TP=-1.5:LRA=11" : "";

  if (opts.bgmPath && existsSync(opts.bgmPath)) {
    return [
      "-y",
      "-i",
      opts.rawConcatPath,
      "-f",
      "s16le",
      "-ar",
      "44100",
      "-ac",
      "2",
      "-i",
      opts.joinedPcmPath,
      "-stream_loop",
      "-1",
      "-i",
      opts.bgmPath,
      "-filter_complex",
      `[1:a]asplit=2[sc][vox];[2:a]atrim=0:${opts.totalDur.toFixed(6)},asetpts=PTS-STARTPTS,volume=${opts.bgmVolume}${fadeChain}[bgm];[bgm][sc]sidechaincompress=threshold=0.05:ratio=4:attack=40:release=380[ducked];[vox][ducked]amix=inputs=2:duration=first:dropout_transition=2:normalize=0${normChain}[aout]`,
      "-map",
      "0:v",
      "-map",
      "[aout]",
      "-c:v",
      "copy",
      "-c:a",
      "aac",
      "-ar",
      "44100",
      "-ac",
      "2",
      "-movflags",
      "+faststart",
      opts.finalPath,
    ];
  }

  return [
    "-y",
    "-i",
    opts.rawConcatPath,
    "-f",
    "s16le",
    "-ar",
    "44100",
    "-ac",
    "2",
    "-i",
    opts.joinedPcmPath,
    ...(opts.loudnorm ? ["-af", "loudnorm=I=-16:TP=-1.5:LRA=11"] : []),
    "-map",
    "0:v",
    "-map",
    "1:a",
    "-c:v",
    "copy",
    "-c:a",
    "aac",
    "-ar",
    "44100",
    "-ac",
    "2",
    "-movflags",
    "+faststart",
    opts.finalPath,
  ];
}
