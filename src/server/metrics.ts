import { existsSync, readdirSync, readFileSync } from "fs";
import { join } from "path";
import { ROOT_DIR } from "../core/config.ts";

let prevCpu: { idle: number; total: number } | null = null;

export interface ProcStats {
  pid: number;
  comm: string;
  rssMB: number;
  cpuPct: number;
}

export function getCpuPct(): number {
  try {
    const line = readFileSync("/proc/stat", "utf-8").split("\n")[0] ?? "";
    const parts = line.trim().split(/\s+/).slice(1).map(Number);
    const idle = (parts[3] ?? 0) + (parts[4] ?? 0);
    const total = parts.reduce((a, b) => a + b, 0);
    if (!prevCpu) {
      prevCpu = { idle, total };
      return 0;
    }
    const dIdle = idle - prevCpu.idle;
    const dTotal = total - prevCpu.total;
    prevCpu = { idle, total };
    return dTotal <= 0 ? 0 : Math.round(((dTotal - dIdle) / dTotal) * 100);
  } catch {
    return 0;
  }
}

export function getDiskStats(): { diskTotalGB: number; diskUsedGB: number; diskFreeGB: number } {
  try {
    const res = Bun.spawnSync(["df", "-k", ROOT_DIR]);
    const lines = res.stdout.toString().trim().split("\n");
    const cols = (lines[1] ?? "").trim().split(/\s+/);
    return {
      diskTotalGB: Math.round(Number(cols[1] ?? 0) / 1048576),
      diskUsedGB: Math.round(Number(cols[2] ?? 0) / 1048576),
      diskFreeGB: Math.round(Number(cols[3] ?? 0) / 1048576),
    };
  } catch {
    return { diskTotalGB: 0, diskUsedGB: 0, diskFreeGB: 0 };
  }
}

function parsePsLine(stdout: string): ProcStats | null {
  const line = stdout.trim().split("\n").filter(Boolean).pop();
  if (!line) return null;
  const parts = line.trim().split(/\s+/);
  return {
    pid: Number(parts[0] ?? 0),
    rssMB: Math.round(Number(parts[1] ?? 0) / 1024),
    cpuPct: Math.round(Number(parts[2] ?? 0)),
    comm: parts[3] ?? "proc",
  };
}

export function getProcStats(pid: number): ProcStats | null {
  try {
    return parsePsLine(Bun.spawnSync(["ps", "-o", "pid=,rss=,pcpu=,comm=", "-p", String(pid)]).stdout.toString());
  } catch {
    return null;
  }
}

export function getActiveChild(parentPid: number): ProcStats | null {
  try {
    return parsePsLine(Bun.spawnSync(["ps", "-o", "pid=,rss=,pcpu=,comm=", "--ppid", String(parentPid)]).stdout.toString());
  } catch {
    return null;
  }
}

export function getThermalStats() {
  let cpuGoldC: number | null = null;
  let cpuSilverC: number | null = null;
  let gpuC: number | null = null;
  let battC: number | null = null;
  let battPct: number | null = null;
  let battStatus: string | null = null;
  let skinC: number | null = null;
  let cpuMaxC: number | null = null;
  try {
    const base = "/sys/class/thermal";
    if (!existsSync(base)) return { cpuMaxC, cpuGoldC, cpuSilverC, gpuC, battC, battPct, battStatus, skinC };
    const toC = (raw: string): number | null => {
      const n = Number(raw.trim());
      if (!Number.isFinite(n) || n <= -30000 || n === 0) return null;
      return Math.round((Math.abs(n) > 200 ? n / 1000 : n) * 10) / 10;
    };
    const updateMax = (cur: number | null, v: number | null) =>
      v === null ? cur : cur === null || v > cur ? v : cur;

    for (const name of readdirSync(base)) {
      if (!name.startsWith("thermal_zone")) continue;
      const tPath = join(base, name, "type");
      const vPath = join(base, name, "temp");
      if (!existsSync(tPath) || !existsSync(vPath)) continue;
      const type = readFileSync(tPath, "utf-8").trim().toLowerCase();
      const val = toC(readFileSync(vPath, "utf-8"));
      if (val === null) continue;
      if (type.startsWith("cpu-1-") && (type.endsWith("-usr") || type.endsWith("-step"))) {
        cpuGoldC = updateMax(cpuGoldC, val);
        cpuMaxC = updateMax(cpuMaxC, val);
      } else if (type.startsWith("cpu-0-") && (type.endsWith("-usr") || type.endsWith("-step"))) {
        cpuSilverC = updateMax(cpuSilverC, val);
        cpuMaxC = updateMax(cpuMaxC, val);
      } else if (type.startsWith("cpuss-") && type.endsWith("-usr")) {
        cpuMaxC = updateMax(cpuMaxC, val);
      } else if (type === "gpuss-0-usr" || type === "gpuss-max-step") {
        gpuC = updateMax(gpuC, val);
      } else if (type === "battery") {
        battC = val;
      } else if (type === "quiet-therm-adc") {
        skinC = val;
      }
    }
    if (battC === null && existsSync("/sys/class/power_supply/battery/temp")) {
      const n = Number(readFileSync("/sys/class/power_supply/battery/temp", "utf-8").trim());
      if (Number.isFinite(n) && n > 0) battC = Math.round((n / 10) * 10) / 10;
    }
    if (existsSync("/sys/class/power_supply/battery/capacity")) {
      const n = Number(readFileSync("/sys/class/power_supply/battery/capacity", "utf-8").trim());
      if (Number.isFinite(n) && n >= 0 && n <= 100) battPct = Math.round(n);
    }
    if (existsSync("/sys/class/power_supply/battery/status")) {
      const s = readFileSync("/sys/class/power_supply/battery/status", "utf-8").trim();
      if (s) battStatus = s;
    }
  } catch {
    // ignore unavailable thermal sysfs
  }
  return { cpuMaxC, cpuGoldC, cpuSilverC, gpuC, battC, battPct, battStatus, skinC };
}

export function collectMetrics() {
  const mem = readFileSync("/proc/meminfo", "utf-8");
  const grab = (k: string) => {
    const m = mem.match(new RegExp(`^${k}:\\s+(\\d+)\\s+kB`, "m"));
    return m ? Math.round(Number(m[1]) / 1024) : 0;
  };
  const memTotalMB = grab("MemTotal");
  const memAvailMB = grab("MemAvailable");
  const swapTotalMB = grab("SwapTotal");
  const swapFreeMB = grab("SwapFree");
  const loadAvg = readFileSync("/proc/loadavg", "utf-8").trim().split(/\s+/).slice(0, 3).join(" ");
  return {
    memTotalMB,
    memAvailMB,
    memUsedMB: Math.max(0, memTotalMB - memAvailMB),
    swapTotalMB,
    swapUsedMB: Math.max(0, swapTotalMB - swapFreeMB),
    cpuPct: getCpuPct(),
    cpuCores: navigator.hardwareConcurrency || 8,
    loadAvg,
    thermal: getThermalStats(),
    ...getDiskStats(),
  };
}
