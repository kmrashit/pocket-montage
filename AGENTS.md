# pocket-montage — Agent Orchestration Guide

Rules for coding and content-production agents working in this repository:

## Hard Runtime Constraints
- **Orchestrator:** TypeScript / **Bun.js only**. Do not add Python venvs, Docker, Ollama daemons, React/Vite/Next build pipelines, or headless Chromium/Remotion.
- **Sequential inference:** Run `llama-cli`, `piper`, `sd-cli`, and `ffmpeg` strictly one subprocess at a time so each exits and releases RAM before the next begins.
- **Host target:** ARM64 (`aarch64`) Ubuntu chroot on Poco X3 (~4 GB free RAM budget when apps are closed).
- **FFmpeg-first VFX:** Use FFmpeg filters (`zoompan`, `xfade`, `sidechaincompress`, `loudnorm`, `eq`, `subtitles`/`ass`) for motion, transitions, ducking, color grading, and captions.

## Story Workflow (One Folder per Video)
Each video lives in `stories/<NNN-slug>/` (gitignored):
1. `brief.md` — Story idea, target duration, moral, theme (`forest`, `peaceful`, `adventure`, `christmas`, `halloween`, `mystery`, `bedtime`, `motivation`, `epic`, `newyear`), format (`1080x1920` **OR** `1920x1080`).
2. `cast.json` — Dynamic per-story cast (created by `bun run gemini` or the UI) with concrete SD-friendly `visual_lock`, `framing` (`face_hidden`, `scenic_object`, `storybook_portrait`), `seed_base`, and `voice` (`speaker` preset + `lengthScale`/`pitch`). `characters/cast.json` is empty by default so no hardcoded characters leak into stories. **Keep 1 character per frame** (or `scenic` for environment-only shots).
3. `storyboard.json` — Approved shot list conforming to `storyboard.schema.json`.
4. `scenes/` & `scenes/candidates/` — Generated PNGs and picked winners.
5. `audio/` — Per-scene Piper WAVs (audio-first timing via `ffprobe`).
6. `state.json` — Live checkpoint written by `render.ts` for pause/resume and the Bun UI dashboard.
7. `out/` — Final `.mp4` (+ optional `.srt`, `thumb.jpg`, `metadata.json`).

## Director Guides
Consult the cherry-picked OpenMontage Markdown guides in `.agents/` before planning scripts, character designs, rigs, color grading, or captions:
- `.agents/core/` (`ffmpeg.md`, `color-grading.md`, `subtitle-sync.md`)
- `.agents/creative/` (`animated-drawing.md`, `animation-pipeline.md`, `broll-planning.md`, `long-form.md`)
- `.agents/pipelines/character-animation/` (`character-design-director.md`, `rig-plan-director.md`, `script-director.md`, `scene-director.md`, `publish-director.md`)

## Commands
```bash
bun run check                              # Preflight: RAM, binaries, models, voices, themes
bun run gemini --count 1 --scenes 20       # Generate story + dynamic cast + voices via Gemini
bun run render --project stories/<slug>    # Render an isolated story
bun run export --project stories/<slug>    # Copy final video to /mnt/sdcard/Movies/pocket-montage/
bun run ui                                 # Launch lightweight Bun dashboard (port 3456)
bun run graph                              # Rebuild local Codegraph index (local/codegraph.json)
bun run graph:find <name>                  # Find functions, types, consts, and API routes
bun run graph:deps <file>                  # Inspect file imports, dependents, and exports
bun run graph:refs <symbol>                # Find all references to a symbol across indexed files
```

- **Codegraph (Low-Token Search):** Use `bun run graph:find <name>`, `bun run graph:deps <file>`, or `bun run graph:refs <symbol>` (`scripts/codegraph.ts`, pure Bun, `local/codegraph.json`) before broad repo-wide grepping.
