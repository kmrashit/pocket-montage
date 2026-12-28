<p align="center">
  <img src="./assets/logo.png" alt="pocket-montage logo" width="140" />
</p>

<h1 align="center">pocket-montage</h1>

<p align="center">
  <strong>Automated, local-first story-to-video pipeline built for ARM64 phones and low-RAM Linux machines.</strong><br />
  Turn a single story idea into a voiced, animated, color-graded video with subtitles, thumbnail, and YouTube upload metadata — orchestrated end-to-end with <strong>Bun.js</strong> and <strong>FFmpeg</strong>.
</p>

<p align="center">
  <img alt="Runtime: Bun" src="https://img.shields.io/badge/runtime-Bun.js-111114?style=flat-square&logo=bun&logoColor=fafafa" />
  <img alt="Target: ARM64 Linux" src="https://img.shields.io/badge/target-ARM64%20Linux-111114?style=flat-square&logo=linux&logoColor=fafafa" />
  <img alt="Engine: FFmpeg" src="https://img.shields.io/badge/media-FFmpeg-111114?style=flat-square&logo=ffmpeg&logoColor=22c55e" />
  <img alt="Inference: 100% Local" src="https://img.shields.io/badge/inference-100%25%20Local-111114?style=flat-square" />
</p>

---

## Overview

**pocket-montage** runs an entire kids-story / short-form video studio on a single ARM64 device (tested on a **Poco X3 / Snapdragon 732G** running Ubuntu `chroot`, ~4 GB free RAM budget). No Docker, no Python venvs, no background model daemons, and no headless browsers — **Bun.js** launches each inference tool strictly one at a time so every subprocess frees its RAM before the next stage begins.

```text
Story Idea ──► llama-cli (storyboard.json)
                 │
                 ▼
            piper TTS (all audio/*.wav)
                 │
                 ▼
            sd-cli (all scenes/*.png — Gold-core pinned)
                 │
                 ▼
            ffmpeg (all clips/*.mp4 — Ken Burns + color grade + SFX)
                 │
                 ▼
            ffmpeg mux (ducked BGM + loudnorm + .srt + _thumb.jpg + metadata.json)
                 │
                 ▼
            Telegram Bot / Android Gallery Export
```

---

## Features

- **Strict Batched Pipeline:** Runs **all LLM → all TTS → all Images → all FFmpeg clips → final mux**, eliminating interleaving and keeping RAM usage predictable.
- **Graceful Pause & Continue:** Click **⏸ Pause** in the dashboard (or send `/pause` on Telegram) to finish the current step cleanly and save progress. **▶ Continue** skips every completed WAV, PNG, candidate, and up-to-date clip and resumes right where it left off.
- **Lightweight Web Dashboard (`:3456`):** Zero-build HTML/JS UI served by Bun featuring:
  - Live **RAM, CPU, temperature, and battery** monitoring
  - One-click **Auto-Make Video** (`1080×1920` Shorts **or** `1920×1080` Full HD)
  - Candidate image picking, lightbox preview, and per-scene prompt/seed/view re-rendering
  - **YouTube Upload Pack** with generated title, description, chapters, hashtags, and copy buttons
  - Fast **Merge Only** re-assembly after tweaking theme or audio
- **Telegram Bot Integration:** Control renders from anywhere and automatically receive the finished **`.mp4` + thumbnail + `.srt` + description** bundle once complete (up to Telegram's 50 MB Bot API limit).
- **Editable `prompts/` Directory:** All LLM, style, negative, camera-view, default scaffold, and auto-story seed prompts live in plain `.txt`/`.json` files under [`prompts/`](./prompts/) and reload fresh on every render — no server restart required.
- **Dynamic Gemini Cast & 13 Voice Presets:** Per-story `cast.json` generated dynamically via `bun run gemini` ([`scripts/gemini_story.ts`](./scripts/gemini_story.ts)) with concrete SD-friendly appearances, framing, seeds, and Piper voice assignments (`lengthScale`, `rubberband` pitch shifting, and `normalizeTtsText()` pronunciation cleanup). [`characters/cast.json`](./characters/cast.json) starts empty (`{ "characters": {} }`) as an optional fallback.
- **10 Built-In Themes & Audio Mastering:** `forest`, `peaceful`, `adventure`, `christmas`, `halloween`, `mystery`, `bedtime`, `motivation`, `epic`, and `newyear` — complete with FFmpeg `eq` color grading, `sidechaincompress` BGM ducking, per-scene SFX, and YouTube loudness normalization (`I=-16:TP=-1.5:LRA=11`).
- **Low-Token Codegraph:** Pure-Bun AST/symbol indexer ([`scripts/codegraph.ts`](./scripts/codegraph.ts)) indexing files, symbols, API routes, and imports in ~40 ms.

---

## Quick Start

### 1. Prerequisites
- **[Bun](https://bun.sh/)** (`>= 1.1`, tested on `1.5.0` `arm64/linux`)
- **`ffmpeg` & `ffprobe`** (`apt install --no-install-recommends ffmpeg`)
- **Local binaries & models** (gitignored; place in `bin/` and `models/`):
  - `bin/llama/llama-cli` + `models/llm/LFM2.5-1.2B-Instruct-Q5_K_M.gguf`
  - `bin/sd-cli` (`stable-diffusion.cpp`) + `models/img/DreamShaper8_LCM_q8_0.gguf` + `models/img/taesd.safetensors`
  - `bin/piper/piper` + voice `.onnx` models in `models/tts/`

### 2. Run Preflight Check
```bash
bun run check
```
Verifies available RAM, binaries, models, all configured Piper voices, and all 10 theme BGM files.

### 3. Launch the Dashboard
```bash
bun run ui
# Open http://127.0.0.1:3456
```

### 4. (Optional) Connect the Telegram Bot
Create a gitignored `.env` file in the repository root:
```env
TELEGRAM_BOT_TOKEN=your_bot_token_from_botfather
TELEGRAM_CHAT_ID=
PM_TG_AUTO_SEND=1
```
Start the bot:
```bash
bun run tg
```
Add your bot to a private group (or DM it) and send `hi` or `/start` — it automatically captures and saves `TELEGRAM_CHAT_ID` to `.env`, registers the command menu, and locks command access to that chat.

| Telegram Command | Description |
| :--- | :--- |
| `/status` | Live render stage, `%`, RAM, CPU temp & battery |
| `/pause` | Gracefully pause after the current step finishes |
| `/continue [slug]` | Resume the last paused story (or specified slug) |
| `/stories` | List all stories and progress |
| `/send <slug>` | Send `.mp4` + thumbnail + `.srt` + description |
| `/help` | Show available commands |

---

## Commands

```bash
bun run ui                                 # Launch Bun web dashboard (http://127.0.0.1:3456)
bun run tg                                 # Start Telegram bot (long-polling)
bun run tg:send stories/<slug>             # Manually send a story's output bundle to Telegram
bun run check                              # Preflight: RAM, binaries, models, voices, themes
bun run plan "your story idea here"        # Stage 1 only: generate storyboard.json via llama-cli
bun run gemini --count 1 --scenes 20       # Generate story, dynamic cast & voices via Gemini
bun run candidates 3                       # Optional: render 3 seeded PNG options per scene
bun run render --project stories/<slug>    # Render or resume an isolated story
bun run render --project stories/<slug> --merge-only   # Fast re-merge after theme/audio tweaks
bun run export --project stories/<slug>    # Copy outputs to /mnt/sdcard/Movies/pocket-montage/
bun run clean                              # Clear legacy work/scenes and work/audio
bun run graph                              # Rebuild local Codegraph index (local/codegraph.json)
bun run graph:find <name>                  # Search functions, types, consts & /api/* routes
bun run graph:deps <file>                  # Inspect file imports, dependents & exports
bun run graph:refs <symbol>                # Find all references across indexed files
```

---

## Project Structure

```text
pocket-montage/
├── assets/
│   ├── logo.png               # App & README logo (512×512 transparent PNG)
│   ├── bgm/                   # Theme music loops (gitignored media)
│   └── sfx/                   # Per-scene sound effects (gitignored media)
├── characters/
│   └── cast.json              # Empty optional fallback (stories use dynamic per-story cast.json)
├── prompts/                   # All editable LLM & image prompts (hot-reloaded)
│   ├── README.md
│   ├── storyboard.txt
│   ├── image/
│   │   ├── style.txt
│   │   ├── negative.txt
│   │   ├── views.json
│   │   └── defaults.json
│   └── stories/
│       └── auto-seeds.json
├── scripts/
│   ├── codegraph.ts           # Zero-dependency pure-Bun symbol & import indexer
│   └── gemini_story.ts        # Dynamic Gemini story, cast & voice generator
├── ui/
│   └── index.html             # Single-file dashboard UI
├── config.json                # Runtime paths, model tuning, voices, themes & video presets
├── prompts.ts                 # Shared prompt template loader
├── render.ts                  # Sequential batched story-to-video orchestrator
├── server.ts                  # Bun HTTP/SSE dashboard server & job controller
├── telegram.ts                # Telegram Bot API client, commands & bundle sender
├── export.ts                  # Copy finished renders to Android Movies folder
└── storyboard.schema.json     # JSON Schema grammar for constrained llama-cli output
```

---

## Configuration & Tuning

All runtime tuning lives in [`config.json`](./config.json) (override path with `PM_CONFIG`):

- **`llm`**: `LFM2.5-1.2B-Instruct-Q5_K_M.gguf` (`-lm mmap -fit off -c 2048 -t 4 -n 1024 -rea off -st`), grammar-constrained via [`storyboard.schema.json`](./storyboard.schema.json).
- **`image`**: `DreamShaper8_LCM_q8_0.gguf` + `taesd.safetensors`, `lcm` sampler/scheduler, `4` steps, `cfgScale: 1.5`, **`threads: 2`**, **`cpuAffinity: "6,7"`** (supports optional `mmap: true`).
- **`tts`**: Standalone Piper binary with 13 voice presets (`narrator`, `narrator_f`, `narrator_m`, `girl_1`, `girl_2`, `boy_1`, `boy_2`, `kid_tiny`, `boy_young`, `elder_m`, `elder_f`, `calm_f`, `cheerful_f`), `rubberband` pitch shifting, and `normalizeTtsText()` pronunciation cleanup.
- **`video`**: `libx264 -preset veryfast -crf 23`, CFR output, `zoomPreScale: 1.25`, `loudnorm: true`, theme-driven `eq` color grading, optional caption burn-in & YouTube metadata generation.
- **`runtime`**: `warnAvailRamMB: 2200`, optional `dropCaches: true` before Stage 3 image generation (also `--drop-caches`).

Environment overrides: `PM_CONFIG`, `PM_PORT`, `PM_HOST`, `LLM_MODEL`, `SD_MODEL`, `PIPER_MODEL`, `EXPORT_DIR`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `PM_TG_AUTO_SEND`.

### Snapdragon 732G Benchmark Notes
Tested on a Poco X3 (`384×640`, 4 steps, `cfgScale: 1.5`, `taesd`, `DreamShaper8_LCM_q8_0.gguf`):

| Config | Total Time | Sampling | Model Load | Cores Used |
| :--- | ---: | ---: | ---: | :--- |
| **`taskset -c 6,7 -t 2`** *(default)* | **425 s** | 409.5 s | 1.40 s | **2 Gold cores (~200%)** |
| `-t 4` unpinned | 416 s | 402.3 s | 1.20 s | 4 cores (~381%) |
| `taskset -c 4,5,6,7 -t 4` | 443 s | 427.0 s | 1.00 s | 4 cores (~382%) |

Because `DreamShaper8_LCM` is memory-bandwidth-bound on CPU, pinning `sd-cli` to the 2 Gold cores (`cpu6,7`) matches 4-thread speed within ~2% while leaving all 6 Silver cores free for Android, the dashboard, and Telegram.

---

## Contributing & Agent Guidelines

See [`AGENTS.md`](./AGENTS.md) for hard runtime constraints (Bun-only orchestration, sequential subprocess execution, FFmpeg-first VFX) and the story folder workflow. Use `bun run graph:find` / `bun run graph:deps` / `bun run graph:refs` before broad searches.

---

## Acknowledgements

- [`ggml-org/llama.cpp`](https://github.com/ggml-org/llama.cpp) — local LLM inference
- [`leejet/stable-diffusion.cpp`](https://github.com/leejet/stable-diffusion.cpp) — local image generation
- [`rhasspy/piper`](https://github.com/rhasspy/piper) — fast local neural TTS
- [`madebyollin/taesd`](https://github.com/madebyollin/taesd) — tiny autoencoder for low-RAM VAE decoding
- Director guides in `.agents/` adapted from [`OpenMontageInc/OpenMontage`](https://github.com/OpenMontageInc/OpenMontage)
