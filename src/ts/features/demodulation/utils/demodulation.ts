import {
  decodeIqToNormalizedFloat32,
  getIqComponentStorageBytes,
  readNormalizedIqComponent,
  type IqSampleEncoding,
} from "@n-apt/math/iqSamples";

/** Mutable oscillator phase carried between streaming I/Q frames. */
export interface ShiftState {
  phase: number;
}

/**
 * Converts offset-binary interleaved I/Q into normalized complex baseband and
 * rotates it by a frequency offset.
 *
 * @param iqData Interleaved unsigned I/Q samples in `[I, Q, I, Q, ...]` form.
 * @param sampleRateHz Input sample rate in hertz.
 * @param frequencyOffsetHz Desired signal frequency minus frame center in hertz.
 * @param state Stateful oscillator phase used to keep frame boundaries continuous.
 * @returns Interleaved normalized floating-point I/Q samples.
 */
export const shiftIqToBaseband = (
  iqData: Uint8Array,
  sampleRateHz: number,
  frequencyOffsetHz: number,
  state: ShiftState = { phase: 0 },
  encoding?: IqSampleEncoding,
): Float32Array => {
  const componentBytes = getIqComponentStorageBytes(encoding);
  const samples = Math.floor(iqData.length / (2 * componentBytes));
  const shifted = new Float32Array(samples * 2);

  if (!Number.isFinite(sampleRateHz) || sampleRateHz <= 0) {
    return shifted;
  }

  const angularStep = (-2 * Math.PI * frequencyOffsetHz) / sampleRateHz;

  if (frequencyOffsetHz === 0 && state.phase === 0) {
    const componentCount = samples * 2;
    const byteLength = componentCount * componentBytes;
    return decodeIqToNormalizedFloat32(
      iqData.subarray(0, byteLength),
      encoding,
    );
  }

  for (let j = 0; j < samples; j++) {
    const cos = Math.cos(state.phase);
    const sin = Math.sin(state.phase);
    const i = readNormalizedIqComponent(iqData, j * 2, encoding);
    const q = readNormalizedIqComponent(iqData, j * 2 + 1, encoding);

    shifted[j * 2] = i * cos - q * sin;
    shifted[j * 2 + 1] = i * sin + q * cos;

    state.phase += angularStep;
  }

  // Keep phase in [-PI, PI] to prevent precision issues over long runs
  state.phase %= 2 * Math.PI;
  if (state.phase > Math.PI) state.phase -= 2 * Math.PI;
  if (state.phase < -Math.PI) state.phase += 2 * Math.PI;

  return shifted;
};

/** Mutable one-pole filter state carried between streaming I/Q frames. */
export interface LowPassState {
  prevI: number;
  prevQ: number;
}

/**
 * Applies the same first-order low-pass filter independently to I and Q.
 * `bandwidthHz` is treated as the full channel width; the filter cutoff is
 * half of that width.
 */
export const applyComplexLowPass = (
  iqData: Float32Array,
  sampleRateHz: number,
  bandwidthHz: number,
  state: LowPassState = { prevI: 0, prevQ: 0 },
): Float32Array => {
  const samples = Math.floor(iqData.length / 2);
  const filtered = new Float32Array(iqData.length);

  if (!Number.isFinite(sampleRateHz) || sampleRateHz <= 0) {
    filtered.set(iqData);
    return filtered;
  }

  const cutoffHz = Math.max(0, bandwidthHz) / 2;
  const rc =
    cutoffHz > 0 ? 1 / (2 * Math.PI * cutoffHz) : Number.POSITIVE_INFINITY;
  const dt = 1 / sampleRateHz;
  const alpha = rc === Number.POSITIVE_INFINITY ? 0 : dt / (rc + dt);

  for (let j = 0; j < samples; j++) {
    const i = iqData[j * 2];
    const q = iqData[j * 2 + 1];
    state.prevI = state.prevI + alpha * (i - state.prevI);
    state.prevQ = state.prevQ + alpha * (q - state.prevQ);
    filtered[j * 2] = state.prevI;
    filtered[j * 2 + 1] = state.prevQ;
  }

  return filtered;
};

/**
 * Computes the selected channel's offset from the center frequency of an I/Q
 * frame. Missing or invalid metadata produces a safe zero-Hz offset.
 */
export const computeFrequencyOffsetHz = (
  selectedFrequencyHz: number | null | undefined,
  frameCenterFrequencyHz: number | null | undefined,
): number => {
  if (!Number.isFinite(selectedFrequencyHz ?? NaN)) return 0;
  if (!Number.isFinite(frameCenterFrequencyHz ?? NaN)) return 0;
  return (selectedFrequencyHz as number) - (frameCenterFrequencyHz as number);
};
