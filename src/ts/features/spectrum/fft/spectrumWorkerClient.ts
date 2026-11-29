import type { LiveFrameData } from "@n-apt/consts/schemas/websocket";
import { browserPipelineMetrics } from "@n-apt/app/infrastructure/performance/pipelineMetrics";
import {
  prepareSpectrumIqWindow,
  withSpectrumPpmCorrection,
} from "./spectrumPpmInput";

export type SpectrumWorkerConfig = {
  fftSize: number;
  offsetDb: number;
  windowType?: string;
  ppm: number;
  applyPpmCorrection: boolean;
  ppmCorrectionHz?: number;
  ppmInputPerOutput?: number;
  ppmSourceOffset?: number;
};
export type SpectrumWorkerRequest = SpectrumWorkerConfig & {
  id: number;
  iq: Uint8Array;
  centerFrequencyHz: number;
  sampleRateHz: number;
};
export type SpectrumWorkerResponse = {
  id: number;
  stage?: "preview" | "complete";
  spectrum?: Float32Array;
  computeDurationMs?: number;
  backend?: "webgpu" | "wasm" | "scalar";
  error?: string;
};
export type SpectrumWorkerResult = {
  frame: LiveFrameData;
  spectrum: Float32Array;
  isPreview: boolean;
  backend: "webgpu" | "wasm" | "scalar";
};
type Job = {
  id: number;
  frame: LiveFrameData;
  scope: string;
  signature: string;
  config: SpectrumWorkerConfig;
  queuedAt: number | null;
  startedAt: number | null;
};

const scopeFor = (
  frame: LiveFrameData,
  config: SpectrumWorkerConfig,
): string =>
  JSON.stringify([
    frame.source_id,
    frame.stream_epoch,
    frame.options_revision,
    frame.center_frequency_hz,
    frame.sample_rate,
    frame.spectrum_ppm_correction,
    config.fftSize,
    config.offsetDb,
    config.windowType,
    config.ppm,
    config.applyPpmCorrection,
  ]);

/** One FFT in flight and one replaceable pending frame. The original IQ stays
 * with its owner; only a copy of the selected FFT window crosses the worker. */
export class SpectrumWorkerClient {
  private sequence = 0;
  private inFlight: Job | null = null;
  private pending: Job | null = null;
  private completed: (Job & {
    spectrum: Float32Array;
    isPreview: boolean;
    backend: "webgpu" | "wasm" | "scalar";
  }) | null = null;
  private hasUnreadComplete = false;
  private failed = false;
  private disposed = false;

  constructor(
    private readonly worker: Worker,
    private readonly onResult?: (result: SpectrumWorkerResult) => void,
    private readonly onFailure?: () => void,
  ) {
    worker.onmessage = ({ data }: MessageEvent<SpectrumWorkerResponse>) => {
      const job = this.inFlight;
      if (this.disposed) return;
      if (!job || data.id !== job.id) {
        browserPipelineMetrics.workerResultRejectedAsStale();
        return;
      }
      browserPipelineMetrics.finishTiming("workerRoundTrip", job.startedAt);
      if (typeof data.computeDurationMs === "number") {
        browserPipelineMetrics.recordTiming("workerCompute", data.computeDurationMs);
      }
      if (data.error || !data.spectrum) { this.fail(); return; }
      const backend = data.backend ?? "wasm";
      const isPreview = data.stage === "preview";
      if (!isPreview) {
        this.inFlight = null;
      }
      const completed = { ...job, spectrum: data.spectrum, isPreview, backend };
      const pending = this.pending;
      // Publish every frame that can still be displayed in the active scope.
      // A newer same-scope frame may be pending, but waiting for it freezes the
      // spectrum on slower workers. Different-scope results are already stale.
      const shouldPublish =
        (!pending || pending.scope === completed.scope) &&
        !(isPreview && this.hasUnreadComplete &&
          this.completed?.scope === completed.scope);
      if (shouldPublish) {
        // A following preview can arrive before RAF consumes the full FFT.
        // Preserve that completion so waterfall/history ingestion cannot starve.
        this.completed = completed;
        this.hasUnreadComplete = !isPreview;
        this.onResult?.({
          frame: completed.frame,
          spectrum: completed.spectrum,
          isPreview,
          backend,
        });
      } else {
        browserPipelineMetrics.workerResultRejectedAsStale();
      }
      if (!isPreview) {
        this.pending = null;
        if (pending) this.start(pending);
      }
    };
    worker.onerror = () => this.fail();
    worker.onmessageerror = () => this.fail();
  }

  private fail() {
    if (this.failed || this.disposed) return;
    this.failed = true;
    this.inFlight = this.pending = this.completed = null;
    this.worker.terminate();
    this.onFailure?.();
  }

  private start(job: Job) {
    job.startedAt = browserPipelineMetrics.startTiming();
    browserPipelineMetrics.finishTiming("workerQueueWait", job.queuedAt);
    this.inFlight = job;
    const prepared = prepareSpectrumIqWindow(job.frame, job.config.fftSize);
    const options = withSpectrumPpmCorrection(job.config, prepared.correction);
    // The worker owns a transferable copy; frame IQ remains available to
    // demodulation and capture consumers on the main thread.
    let iq = prepared.iq.slice();
    if (iq.byteLength % 4 !== 0 && iq.byteLength >= 2) {
      const aligned = new Uint8Array(iq.byteLength + 2);
      aligned.set(iq);
      aligned.set(iq.subarray(iq.byteLength - 2), iq.byteLength);
      iq = aligned;
    }
    try {
      this.worker.postMessage({
        ...options,
        id: job.id,
        iq,
        centerFrequencyHz: job.frame.center_frequency_hz ?? 0,
        sampleRateHz: job.frame.sample_rate ?? 0,
      } satisfies SpectrumWorkerRequest, [iq.buffer]);
    } catch { this.fail(); }
  }

  /** Submit on frame arrival; a newer pending frame replaces the older one. */
  submit(frame: LiveFrameData, config: SpectrumWorkerConfig): void {
    if (this.failed || this.disposed) return;
    const scope = scopeFor(frame, config);
    const signature = `${scope}:${frame.sequence}:${frame.timestamp}`;
    const matches = (job: Job | null) =>
      job?.signature === signature &&
      job.frame.iq_data === frame.iq_data &&
      job.frame.spectrum_iq_data === frame.spectrum_iq_data;
    if (matches(this.inFlight) || matches(this.pending) || matches(this.completed)) return;
    const job = {
      id: ++this.sequence,
      frame,
      config,
      scope,
      signature,
      queuedAt: browserPipelineMetrics.startTiming(),
      startedAt: null,
    };
    if (this.inFlight) {
      if (this.pending) browserPipelineMetrics.frameReplaced();
      this.pending = job;
    } else {
      this.start(job);
    }
  }

  /** undefined selects the caller's synchronous fallback after a worker failure. */
  read(frame: LiveFrameData, config: SpectrumWorkerConfig): SpectrumWorkerResult | null | undefined {
    if (this.failed || this.disposed) return undefined;
    const scope = scopeFor(frame, config);
    // The canvas should show the newest completed result from this source and
    // configuration while newer FFT work is pending. The result carries its
    // own frame so frequency axes remain aligned to the processed IQ data.
    if (this.completed?.scope === scope && !this.completed.isPreview) {
      this.hasUnreadComplete = false;
    }
    return this.completed?.scope === scope
      ? {
          frame: this.completed.frame,
          spectrum: this.completed.spectrum,
          isPreview: this.completed.isPreview,
          backend: this.completed.backend,
        }
      : null;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.worker.terminate();
    this.inFlight = this.pending = this.completed = null;
  }
}
