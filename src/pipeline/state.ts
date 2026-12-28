import { existsSync, readFileSync, rmSync, writeFileSync } from "fs";
import type { ProjectPaths, RenderState } from "../core/types.ts";

export function readPrevElapsedSec(statePath: string | null, isResume: boolean): number {
  if (!isResume || !statePath || !existsSync(statePath)) return 0;
  try {
    const prev = JSON.parse(readFileSync(statePath, "utf-8")) as Partial<RenderState>;
    if (prev.status !== "paused" && prev.status !== "running" && prev.status !== "error") return 0;
    if (typeof prev.elapsedSec === "number" && prev.elapsedSec > 0) return prev.elapsedSec;
    if (prev.startedAt && prev.updatedAt) {
      const span = (Date.parse(prev.updatedAt) - Date.parse(prev.startedAt)) / 1000;
      if (Number.isFinite(span) && span > 0) return span;
    }
  } catch {
    // Ignore corrupt state.json
  }
  return 0;
}

export function createInitialState(prevElapsedSec: number): RenderState {
  const nowIso = new Date().toISOString();
  return {
    status: "running",
    stage: "preflight",
    pauseRequested: false,
    currentScene: null,
    completedScenes: [],
    totalScenes: 0,
    progressPct: 0,
    elapsedSec: Math.round(prevElapsedSec),
    message: "Starting pipeline...",
    startedAt: nowIso,
    updatedAt: nowIso,
  };
}

export function writeState(statePath: string | null, state: RenderState): void {
  if (!statePath) return;
  try {
    state.updatedAt = new Date().toISOString();
    writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n");
  } catch {
    // Non-fatal state write error
  }
}

export function isPauseRequested(pausePath: string | null): boolean {
  return Boolean(pausePath && existsSync(pausePath));
}

export function clearPauseFlag(pausePath: string | null): void {
  if (!pausePath || !existsSync(pausePath)) return;
  try {
    rmSync(pausePath, { force: true });
  } catch {
    // Non-fatal
  }
}

export function pauseAndExit(paths: ProjectPaths, state: RenderState, message: string): void {
  clearPauseFlag(paths.pausePath);
  state.status = "paused";
  state.stage = "paused";
  state.pauseRequested = false;
  state.currentScene = null;
  state.message = message;
  writeState(paths.statePath, state);
  console.log(`\n[PAUSE] ${message}`);
}

export function markSceneCompleted(state: RenderState, sceneId: number): void {
  if (!state.completedScenes.includes(sceneId)) {
    state.completedScenes.push(sceneId);
  }
}
