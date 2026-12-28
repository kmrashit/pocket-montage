export interface SdWorkerConfig {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  steps?: number;
  cfgScale?: number;
  samplerName?: string;
  scheduler?: string;
  portraitWidth?: number;
  portraitHeight?: number;
  portraitPanWidth?: number;
  landscapeWidth?: number;
  landscapeHeight?: number;
  landscapePanWidth?: number;
}

export interface SdWorkerStatus {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  online: boolean;
  model: string | null;
  latencyMs: number | null;
  error?: string;
}

export interface RemoteTxt2ImgRequest {
  prompt: string;
  negativePrompt: string;
  width: number;
  height: number;
  steps: number;
  cfgScale: number;
  seed: number;
  samplerName?: string;
  scheduler?: string;
}

export function normalizeWorkerUrl(raw: string): string {
  let s = raw.trim().replace(/\/+$/, "");
  if (!s) return "";
  if (!/^https?:\/\//i.test(s)) {
    s = `http://${s}`;
  }
  const u = new URL(s);
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(`Unsupported worker URL protocol: ${u.protocol}`);
  }
  return u.origin + u.pathname.replace(/\/+$/, "");
}

export async function probeWorker(
  worker: SdWorkerConfig,
  timeoutMs = 2500,
): Promise<SdWorkerStatus> {
  const base: SdWorkerStatus = {
    id: worker.id,
    name: worker.name,
    url: worker.url,
    enabled: worker.enabled,
    online: false,
    model: null,
    latencyMs: null,
  };
  let url: string;
  try {
    url = normalizeWorkerUrl(worker.url);
    base.url = url;
  } catch (err) {
    return { ...base, error: err instanceof Error ? err.message : String(err) };
  }

  const t0 = Date.now();
  try {
    const res = await fetch(`${url}/sdapi/v1/sd-models`, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Date.now() - t0;
    if (!res.ok) {
      return { ...base, latencyMs, error: `HTTP ${res.status}` };
    }
    const data = (await res.json().catch(() => null)) as Array<{
      filename?: string;
      model_name?: string;
      title?: string;
    }> | null;
    const first = Array.isArray(data) && data[0] ? data[0] : null;
    const model = first?.filename ?? first?.model_name ?? first?.title ?? null;
    return { ...base, online: true, model, latencyMs };
  } catch (err) {
    return {
      ...base,
      latencyMs: Date.now() - t0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function probeAllWorkers(
  workers: SdWorkerConfig[],
  timeoutMs = 2500,
): Promise<SdWorkerStatus[]> {
  return Promise.all(workers.map((w) => probeWorker(w, timeoutMs)));
}

export interface SdWorkerProgress {
  progress: number;
  samplingStep: number;
  samplingSteps: number;
  etaRelativeSec: number;
  job: string;
}

export async function getWorkerProgress(
  workerUrl: string,
  timeoutMs = 1500,
): Promise<SdWorkerProgress | null> {
  try {
    const baseUrl = normalizeWorkerUrl(workerUrl);
    const res = await fetch(`${baseUrl}/sdapi/v1/progress`, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as {
      progress?: number;
      eta_relative?: number;
      state?: { job?: string; sampling_step?: number; sampling_steps?: number };
    } | null;
    if (!data) return null;
    return {
      progress: typeof data.progress === "number" ? Math.max(0, Math.min(1, data.progress)) : 0,
      samplingStep: data.state?.sampling_step ?? 0,
      samplingSteps: data.state?.sampling_steps ?? 0,
      etaRelativeSec: typeof data.eta_relative === "number" && data.eta_relative > 0 ? data.eta_relative : 0,
      job: data.state?.job ?? "",
    };
  } catch {
    return null;
  }
}

function mapSamplerName(method?: string): string {
  const m = (method ?? "lcm").trim().toLowerCase();
  if (m === "lcm") return "LCM";
  if (m === "euler_a" || m === "euler a") return "Euler a";
  if (m === "euler") return "Euler";
  if (m === "dpm++2m" || m === "dpmpp2m") return "DPM++ 2M";
  if (m === "dpm++2sa" || m === "dpmpp2sa") return "DPM++ 2S a";
  return method || "LCM";
}

export async function generateRemoteImage(
  workerUrl: string,
  req: RemoteTxt2ImgRequest,
  timeoutMs = 15 * 60 * 1000,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const baseUrl = normalizeWorkerUrl(workerUrl);
  const payload = {
    prompt: req.prompt,
    negative_prompt: req.negativePrompt,
    width: req.width,
    height: req.height,
    steps: req.steps,
    cfg_scale: req.cfgScale,
    seed: req.seed,
    sampler_name: mapSamplerName(req.samplerName),
    scheduler: req.scheduler ?? "lcm",
  };
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
  const res = await fetch(`${baseUrl}/sdapi/v1/txt2img`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: combinedSignal,
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Remote worker ${baseUrl} returned HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
  const data = (await res.json()) as { images?: string[] };
  const rawImg = data.images?.[0];
  if (!rawImg || typeof rawImg !== "string") {
    throw new Error(`Remote worker ${baseUrl} returned no image data`);
  }
  const b64 = rawImg.includes(",") ? rawImg.slice(rawImg.indexOf(",") + 1) : rawImg;
  const buf = Buffer.from(b64, "base64");
  if (buf.length < 1024) {
    throw new Error(`Remote worker ${baseUrl} returned unexpectedly small image (${buf.length} bytes)`);
  }
  return new Uint8Array(buf);
}
