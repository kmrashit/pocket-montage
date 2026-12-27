# pocket-montage

Automated, low-overhead story-to-video pipeline for **ARM64 (`aarch64`) Ubuntu `chroot`** on a Poco X3 (Snapdragon 732G, 2× Gold + 6× Silver cores, `asimddp` + `fp16`).

Uses **Bun.js** as the sole sequential orchestrator so each subprocess loads, writes artifacts to disk, and exits before the next stage starts.

## Commands

```bash
bun run ui                                 # Launch lightweight Bun dashboard (http://127.0.0.1:3456)
bun run check                              # Preflight check: RAM, binaries, models, voices, themes
bun run plan "your story idea here"        # Stage 1: generate work/storyboard.json via llama-cli
bun run candidates 3                       # Optional: render 3 seeded PNGs per scene to pick the best
bun run render --project stories/<slug>    # Render an isolated story (omit --project for legacy ./work)
bun run export --project stories/<slug>    # Copy finished outputs to /mnt/sdcard/Movies/pocket-montage/
bun run clean                              # Clear legacy work/scenes and work/audio
```

## Key Features

- **Multi-voice TTS:** Map `"speaker"` per scene (`narrator`, `pip`, `buddy`) in [config.json](./config.json) with separate Piper `.onnx` models and `--length_scale` speed tuning.
- **Candidate image picking:** Generate N seeded options (`--candidates 3 --candidates-only`), inspect `work/scenes/candidates/`, set `"candidate": N` per scene in `storyboard.json`, then run `bun run render`.
- **Natural color preset + theme grading:** Configurable `image.stylePrefix`, `image.negativePrompt`, and FFmpeg `eq` (`saturation`, `contrast`, `brightness`).
- **Themed BGM + per-scene SFX + ducking + YouTube loudness:** 10 themes in [config.json](./config.json) (`forest`, `peaceful`, `adventure`, `christmas`, `halloween`, `mystery`, `bedtime`, `motivation`, `epic`, `newyear`) backed by music beds in `assets/bgm/` and 10 CC0 SFX in `assets/sfx/` (`chime`, `sparkle`, `magic`, `page_flip`, `whoosh`, `pop`, `fanfare`, `jingle`, `riser`, `whip`). Automatically mixes per-scene `sfx`, BGM fade-in/out, `sidechaincompress` ducking, and `loudnorm=I=-16:TP=-1.5:LRA=11`.
- **Upload bundle & fast re-merge:** Every render writes `<slug>.mp4`, `<slug>.srt` (synced to real WAV durations), `<slug>_thumb.jpg`, and `metadata.json` (`madeForKids`, chapters, description, tags). Run `bun run render --project stories/<slug> --merge-only` (or click **Merge Only** in the UI) to re-assemble in seconds after tweaking theme/audio.
- **Android export:** `bun run export` (override destination with `EXPORT_DIR`) copies finished renders to `/mnt/sdcard/Movies/pocket-montage/` for instant viewing/uploading in Gallery and YouTube.

## Configuration

All tuning lives in [config.json](./config.json) (override path with `PM_CONFIG`):

- **`llm`**: `LFM2.5-1.2B-Instruct-Q5_K_M.gguf`, `-lm mmap -fit off -c 2048 -t 4 -n 1024 -rea off -st`, grammar-constrained via [storyboard.schema.json](./storyboard.schema.json) (`-jf`).
- **`image`**: `DreamShaper8_LCM_q8_0.gguf` + `taesd.safetensors`, `--sampling-method lcm --scheduler lcm --steps 4 --cfg-scale 1.5 -W 512 -H 512 -t 4 -s <seed>` with face-hidden animal views (`back`, `top`, `side_hoodie`, `over_shoulder`, `scenic`).
- **`tts`**: Standalone `./bin/piper/piper` with per-speaker `.onnx` models (`narrator`: `en_US-lessac-medium`, `pip`: `en_US-amy-medium`, `buddy`: `en_US-ryan-medium`).
- **`video`**: `libx264 -preset veryfast -crf 23`, CFR output, `apad` pause padding, `zoomPreScale: 1.25`, `loudnorm: true`.

Env overrides: `LLM_MODEL`, `SD_MODEL`, `PIPER_MODEL`, `PM_CONFIG`, `EXPORT_DIR`.

## Installed Stack (`aarch64` Ubuntu 24.04)

| Component | Source | Disk Used |
| :--- | :--- | ---: |
| `ffmpeg` + `ffprobe` 6.1.1 | `apt install --no-install-recommends ffmpeg` | ~269 MB |
| `build-essential` + `cmake` 3.28.3 | `apt install --no-install-recommends build-essential cmake` | ~283 MB |
| `bin/llama/` (`llama-cli` v1.2.0-dev `b13368`) | Prebuilt `ggml-org/llama.cpp` (`ubuntu-arm64`) | 45 MB |
| `bin/piper/` (`piper` 1.2.0) | Prebuilt `rhasspy/piper` (`linux_aarch64`) | 51 MB |
| `bin/sd-cli` (`stable-diffusion.cpp`) | Built from source (`Release`, `-j4`) | 54 MB |
| `models/llm/LFM2.5-1.2B-Instruct-Q5_K_M.gguf` | `LiquidAI/LFM2.5-1.2B-Instruct-GGUF` | 806 MB |
| `models/tts/` (3 Piper voices) | `rhasspy/piper-voices` **`v1.0.0` tag** (`lessac`, `amy`, `ryan`) | ~182 MB |
| `models/img/sdxs-512-tinySDdistilled_Q8_0.gguf` | `concedo/sdxs-512-tinySDdistilled-GGUF` | 652 MB |
| `models/img/taesd.safetensors` | `madebyollin/taesd` | 9.4 MB |
| `assets/bgm/` (starter themed loops) | Synthesized via FFmpeg `aevalsrc` | 4.2 MB |
| `.agents/` (12 Markdown skills) | Cherry-picked from `OpenMontageInc/OpenMontage` | 90 KB |

## Agent Rules

- Keep all orchestration in TypeScript/Bun.js (no Python venvs, no Docker, no headless Chromium/Remotion).
- Cherry-pick only Markdown skills/rules from `OpenMontageInc/OpenMontage` into `.agents/`.
- Run heavy inference subprocesses sequentially and let each exit before launching the next.
- Use `ffmpeg` filters (`zoompan`, `xfade`, `sidechaincompress`, `loudnorm`, `subtitles`, `eq`) for all VFX, transitions, ducking, color grading, and captions.
