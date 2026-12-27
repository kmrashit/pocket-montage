# pocket-montage

Automated, low-overhead story-to-video pipeline for **ARM64 (`aarch64`) Ubuntu `chroot`** on a Poco X3 (Snapdragon 732G, 2× Gold + 6× Silver cores, `asimddp` + `fp16`).

Uses **Bun.js** as the sole sequential orchestrator so each subprocess loads, writes artifacts to disk, and exits before the next stage starts.

## Commands

```bash
bun run check                         # Preflight check: RAM, binaries, models, active config
bun run plan "your story idea here"   # Stage 1: generate work/storyboard.json via llama-cli
bun run render                        # Run Stages 2–5 -> out/<title>.mp4
bun run clean                         # Clear work/scenes and work/audio
```

## Configuration

All tuning lives in [config.json](./config.json) (override path with `PM_CONFIG`):

- **`llm`**: `LFM2.5-1.2B-Instruct-Q5_K_M.gguf`, `-lm mmap -fit off -c 2048 -t 4 -n 1024 -rea off -st`, grammar-constrained via [storyboard.schema.json](./storyboard.schema.json) (`-jf`).
- **`image`**: `sdxs-512-tinySDdistilled_Q8_0.gguf` + `taesd.safetensors`, `--steps 1 --cfg-scale 1 -W 512 -H 512 -t 4`.
- **`tts`**: Standalone `./bin/piper/piper` with `--model ./models/tts/en_US-lessac-medium.onnx`.
- **`video`**: `libx264 -preset veryfast -crf 23`, `zoomPreScale: 1.25` (centered cover-crop before `zoompan`), `bgmVolume: 0.22`, `narrationPadSec: 0.35`.

Env overrides: `LLM_MODEL`, `SD_MODEL`, `PIPER_MODEL`, `PM_CONFIG`.

## Installed Stack (`aarch64` Ubuntu 24.04)

| Component | Source | Disk Used |
| :--- | :--- | :--- |
| `ffmpeg` + `ffprobe` 6.1.1 | `apt install --no-install-recommends ffmpeg` | ~269 MB |
| `build-essential` + `cmake` 3.28.3 | `apt install --no-install-recommends build-essential cmake` | ~283 MB |
| `bin/llama/` (`llama-cli` v1.2.0-dev `b13368`) | Prebuilt `ggml-org/llama.cpp` (`ubuntu-arm64`) | 45 MB |
| `bin/piper/` (`piper` 1.2.0) | Prebuilt `rhasspy/piper` (`linux_aarch64`) | 51 MB |
| `bin/sd-cli` (`stable-diffusion.cpp`) | Built from source (`Release`, `-j4`) | 54 MB |
| `models/llm/LFM2.5-1.2B-Instruct-Q5_K_M.gguf` | `LiquidAI/LFM2.5-1.2B-Instruct-GGUF` | 806 MB |
| `models/tts/en_US-lessac-medium.onnx` (+ `.json`) | `rhasspy/piper-voices` | 61 MB |
| `models/img/sdxs-512-tinySDdistilled_Q8_0.gguf` | `concedo/sdxs-512-tinySDdistilled-GGUF` | 652 MB |
| `models/img/taesd.safetensors` | `madebyollin/taesd` | 9.4 MB |
| `.agents/` (12 Markdown skills) | Cherry-picked from `OpenMontageInc/OpenMontage` | 90 KB |

### Rebuilding `sd-cli` (only binary compiled from source)

```bash
git clone --depth 1 --recursive --shallow-submodules https://github.com/leejet/stable-diffusion.cpp.git /tmp/sd.cpp
cmake -S /tmp/sd.cpp -B /tmp/sd.cpp/build -DCMAKE_BUILD_TYPE=Release
cmake --build /tmp/sd.cpp/build --target sd-cli -j4
cp /tmp/sd.cpp/build/bin/sd-cli ./bin/sd-cli
rm -rf /tmp/sd.cpp
```

## Agent Rules

- Keep all orchestration in TypeScript/Bun.js (no Python venvs, no Docker, no headless Chromium/Remotion).
- Cherry-pick only Markdown skills/rules from `OpenMontageInc/OpenMontage` into `.agents/`.
- Run heavy inference subprocesses sequentially and let each exit before launching the next.
- Use `ffmpeg` filters (`zoompan`, `xfade`, `sidechaincompress`, `subtitles`, `eq`) for all VFX, transitions, ducking, and captions.
