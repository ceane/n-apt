import type { CaptureMetadata } from "@n-apt/types/captureMetadata";
export type { CaptureMetadata } from "@n-apt/types/captureMetadata";

export interface IqCaptureChunk {
  /** Complex-sample offset within this channel (one I byte and one Q byte per sample). */
  sample_offset: number;
  channel: number;
  data: Uint8Array;
}

export interface IqCaptureFrameUpdate {
  /** Byte offset within this channel's raw interleaved I/Q stream. */
  sample_offset: number;
  timestamp_us: number;
  patch: Record<string, unknown>;
  channel?: number;
  kind?: "PatchOptionsApplied" | "Frame" | string;
  source_id?: string;
  job_id?: string;
  frame_sequence?: number;
  next_frame_sequence?: number;
}

export interface IqCaptureFrameOptions {
  centerFrequencyHz: number;
  sampleRateHz: number;
  fftSize: number;
  fftWindow: string;
  gainDb: number;
  ppm: number;
}

/** Build the frame timestamp and any options patch at one V6/V7 frame boundary. */
export const buildIqCaptureFrameUpdates = ({
  sampleOffset,
  timestampUs,
  frameSequence,
  options,
  previousSignature,
}: {
  sampleOffset: number;
  timestampUs: number;
  frameSequence: number;
  options: IqCaptureFrameOptions;
  previousSignature: string | null;
}): { updates: IqCaptureFrameUpdate[]; signature: string } => {
  const signature = JSON.stringify([
    options.centerFrequencyHz,
    options.sampleRateHz,
    options.fftSize,
    options.fftWindow,
    options.gainDb,
    options.ppm,
  ]);
  const updates: IqCaptureFrameUpdate[] = [
    {
      sample_offset: sampleOffset,
      timestamp_us: timestampUs,
      kind: "Frame",
      frame_sequence: frameSequence,
      patch: {},
    },
  ];
  if (previousSignature !== signature) {
    updates.push({
      sample_offset: sampleOffset,
      timestamp_us: timestampUs,
      kind: "PatchOptionsApplied",
      frame_sequence: frameSequence,
      patch: {
        center_frequency_hz: options.centerFrequencyHz,
        capture_sample_rate_hz: options.sampleRateHz,
        fft_size: options.fftSize,
        fft_window: options.fftWindow,
        gain: options.gainDb,
        ppm: options.ppm,
      },
    });
  }
  return { updates, signature };
};

export interface NaptCaptureChannel {
  center_freq_hz: number;
  sample_rate_hz: number;
  requested_min_freq_hz?: number | null;
  requested_max_freq_hz?: number | null;
  bins_per_frame: number;
  label?: string | null;
  /** Byte length of this channel's contiguous IQ region in the NAPT payload. */
  iq_length?: number;
}

const IQ_MAGIC = new TextEncoder().encode("NAPT-IQ3");
const IQ_HEADER_SIZE = 40;
const TRAILER_MAGIC = new TextEncoder().encode("NAPTTRLR");
const TRAILER_HEADER_SIZE = 24;
const PBKDF2_ITERATIONS = 100_000;
const PBKDF2_SALT = new TextEncoder().encode("n-apt-aes-salt-v1");
import {
  NAPT_FORMAT_VERSION,
  NAPT_TRAILER_VERSION,
  INTEGRITY_SCOPE,
  integrityPlaceholder,
  stampIntegrity,
  captureAdditionalData,
} from "./iqIntegrity";
type CaptureBytes = Uint8Array<ArrayBuffer>;

const copyBytes = (bytes: Uint8Array): CaptureBytes => {
  const result = new Uint8Array(bytes.byteLength);
  result.set(bytes);
  return result;
};

const concatBytes = (...parts: Uint8Array[]): CaptureBytes => {
  const total = parts.reduce((length, part) => length + part.byteLength, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
};

export const advanceIqCaptureByteOffset = (
  offset: number,
  data: Uint8Array,
): number => offset + data.byteLength;

export const advanceIqCaptureSampleOffset = (
  offset: number,
  data: Uint8Array,
): number => {
  if (data.byteLength % 2 !== 0) {
    throw new Error(
      "Interleaved I/Q data must contain complete I/Q sample pairs.",
    );
  }
  return offset + data.byteLength / 2;
};

const utf8 = (value: string): CaptureBytes =>
  copyBytes(new TextEncoder().encode(value));

const writeU32 = (value: number): CaptureBytes => {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
};

const writeU64 = (value: number): CaptureBytes => {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(value), true);
  return bytes;
};

const readU64 = (bytes: Uint8Array, offset: number): number => {
  const value = new DataView(
    bytes.buffer,
    bytes.byteOffset + offset,
    8,
  ).getBigUint64(0, true);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("Capture size exceeds JavaScript precision");
  }
  return Number(value);
};

const base64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

const createIqMetadata = (metadata: CaptureMetadata): CaptureMetadata => ({
  ...metadata,
  format: "iq",
  format_version: NAPT_FORMAT_VERSION,
  interleaving: "IQ",
  sample_encoding: {
    element_type: "integer",
    bits_per_element: 8,
    signed: false,
    byte_order: "little",
    normalization: "(value - 128) / 127",
  },
});

const encodeIqPayload = (
  chunks: IqCaptureChunk[],
  privateMetadata?: Record<string, unknown>,
): Uint8Array => {
  const parts: Uint8Array[] = [];
  if (privateMetadata) {
    const bytes = utf8(JSON.stringify(privateMetadata));
    parts.push(utf8("PMD3"), writeU64(bytes.byteLength), bytes);
  }
  for (const chunk of chunks) {
    parts.push(
      writeU64(chunk.sample_offset),
      writeU32(chunk.channel),
      writeU64(chunk.data.byteLength),
      chunk.data,
    );
  }
  return concatBytes(...parts);
};

/**
 * I/Q format history: v1-v2 are legacy/undated; v3 (2026-07-18),
 * v4 (2026-08-05), v5 (2026-09-14), v6 (2026-09-23), and v7 (guest-mode
 * local file playback).
 * `format_version` names the current schema; `originalVersion` is only set
 * when an older capture is upgraded into v7.
 */
export const encodeIqCaptureV4 = async ({
  metadata,
  originalVersion,
  frameUpdates,
  chunks,
  privateMetadata,
}: {
  metadata: CaptureMetadata;
  /** Source format version when this V7 container was produced by an upgrade. */
  originalVersion?: number;
  frameUpdates: IqCaptureFrameUpdate[];
  chunks: IqCaptureChunk[];
  privateMetadata?: Record<string, unknown>;
}): Promise<Uint8Array> => {
  if (
    originalVersion !== undefined &&
    (!Number.isInteger(originalVersion) ||
      originalVersion < 1 ||
      originalVersion >= NAPT_FORMAT_VERSION)
  ) {
    throw new Error(
      `originalVersion must be an integer from 1 to ${NAPT_FORMAT_VERSION - 1}`,
    );
  }
  const metadataObject = createIqMetadata({ ...metadata, encrypted: false });
  if (originalVersion !== undefined)
    metadataObject.originalVersion = originalVersion;
  const framesBytes = utf8(JSON.stringify(frameUpdates));
  const payload = encodeIqPayload(chunks, privateMetadata);
  const sectionMetadata = metadataObject;
  sectionMetadata.format_version = NAPT_FORMAT_VERSION;
  let binaryOffset = 0;
  let trailerOffset = 0;
  let metadataBytes = new Uint8Array(0);
  const trailerBytes = utf8(
    JSON.stringify({
      integrity: {
        algorithm: "SHA-256",
        scope: INTEGRITY_SCOPE,
        digest: integrityPlaceholder(),
      },
    }),
  );

  for (let attempt = 0; attempt < 8; attempt += 1) {
    sectionMetadata.sections = {
      binary: {
        offset_bytes: binaryOffset,
        length_bytes: payload.byteLength,
        encoding: "iq_u8_interleaved",
        encrypted: false,
      },
      trailer: {
        offset_bytes: trailerOffset,
        length_bytes: TRAILER_HEADER_SIZE + trailerBytes.byteLength,
        encoding: "utf8_json",
        version: NAPT_TRAILER_VERSION,
      },
    };
    metadataBytes = utf8(JSON.stringify(sectionMetadata));
    const nextBinaryOffset =
      IQ_HEADER_SIZE + metadataBytes.byteLength + framesBytes.byteLength;
    const nextTrailerOffset = nextBinaryOffset + payload.byteLength;
    if (
      nextBinaryOffset === binaryOffset &&
      nextTrailerOffset === trailerOffset
    ) {
      break;
    }
    binaryOffset = nextBinaryOffset;
    trailerOffset = nextTrailerOffset;
  }

  const header = concatBytes(
    IQ_MAGIC,
    writeU64(metadataBytes.byteLength),
    writeU64(framesBytes.byteLength),
    writeU64(payload.byteLength),
    Uint8Array.of(0),
    new Uint8Array(7),
    metadataBytes,
    framesBytes,
    payload,
    TRAILER_MAGIC,
    Uint8Array.of(NAPT_TRAILER_VERSION),
    new Uint8Array(7),
    writeU64(trailerBytes.byteLength),
    trailerBytes,
  );
  return stampIntegrity(header);
};

export const decodeIqCaptureHeader = (
  bytes: Uint8Array,
): {
  metadata: CaptureMetadata;
  frameUpdates: IqCaptureFrameUpdate[];
  payload: Uint8Array;
} => {
  if (
    bytes.byteLength < IQ_HEADER_SIZE ||
    !IQ_MAGIC.every((value, index) => bytes[index] === value)
  ) {
    throw new Error("Invalid NAPT-IQ3 header");
  }
  const metadataLength = readU64(bytes, 8);
  const framesLength = readU64(bytes, 16);
  const payloadLength = readU64(bytes, 24);
  const metadataStart = IQ_HEADER_SIZE;
  const framesStart = metadataStart + metadataLength;
  const payloadStart = framesStart + framesLength;
  if (payloadStart + payloadLength > bytes.byteLength) {
    throw new Error("Truncated NAPT-IQ3 capture");
  }
  const metadata = JSON.parse(
    new TextDecoder().decode(bytes.subarray(metadataStart, framesStart)),
  ) as CaptureMetadata;
  const frameUpdates = JSON.parse(
    new TextDecoder().decode(bytes.subarray(framesStart, payloadStart)),
  ) as IqCaptureFrameUpdate[];
  return {
    metadata,
    frameUpdates,
    payload: bytes.subarray(payloadStart, payloadStart + payloadLength),
  };
};

/** Read the declared SHA-256 identity from a validated V6 or V7 IQ trailer. */
export const readIqCaptureTrailerDigest = (bytes: Uint8Array): string => {
  const { metadata } = decodeIqCaptureHeader(bytes);
  const version = metadata.format_version;
  if (
    metadata.format !== "iq" ||
    typeof version !== "number" ||
    version < 6 ||
    version > NAPT_FORMAT_VERSION
  ) {
    throw new Error("Capture is not a supported V6 or V7 IQ file");
  }
  const sections = metadata.sections as
    | {
        trailer?: {
          offset_bytes?: unknown;
          length_bytes?: unknown;
          version?: unknown;
        };
      }
    | undefined;
  const offset = sections?.trailer?.offset_bytes;
  const length = sections?.trailer?.length_bytes;
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(length) ||
    (offset as number) < 0 ||
    (length as number) < TRAILER_HEADER_SIZE ||
    (offset as number) + (length as number) !== bytes.byteLength
  ) {
    throw new Error("V6/V7 IQ capture has an invalid integrity trailer range");
  }
  const trailerOffset = offset as number;
  const trailerLength = length as number;
  const trailer = bytes.subarray(trailerOffset, trailerOffset + trailerLength);
  if (
    !TRAILER_MAGIC.every((value, index) => trailer[index] === value) ||
    trailer[8] !== NAPT_TRAILER_VERSION ||
    sections?.trailer?.version !== NAPT_TRAILER_VERSION ||
    readU64(trailer, 16) + TRAILER_HEADER_SIZE !== trailerLength
  ) {
    throw new Error("V6/V7 IQ capture has an invalid integrity trailer");
  }
  const parsed = JSON.parse(
    new TextDecoder().decode(trailer.subarray(TRAILER_HEADER_SIZE)),
  ) as {
    integrity?: { algorithm?: unknown; scope?: unknown; digest?: unknown };
  };
  const integrity = parsed?.integrity;
  if (
    integrity?.algorithm !== "SHA-256" ||
    integrity.scope !== INTEGRITY_SCOPE ||
    typeof integrity.digest !== "string" ||
    !/^[\da-f]{64}$/i.test(integrity.digest)
  ) {
    throw new Error("V6/V7 IQ capture has incomplete trailer integrity metadata");
  }
  return integrity.digest.toLowerCase();
};

const deriveVaultKey = async (passphrase: string): Promise<CryptoKey> => {
  const material = await crypto.subtle.importKey(
    "raw",
    utf8(passphrase.trim()),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: PBKDF2_SALT,
      iterations: PBKDF2_ITERATIONS,
      hash: "SHA-256",
    },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
};

const encryptPayload = async (
  key: CryptoKey,
  plaintext: CaptureBytes,
  additionalData?: ArrayBuffer,
): Promise<CaptureBytes> => {
  const iv = copyBytes(crypto.getRandomValues(new Uint8Array(12)));
  const ciphertext = copyBytes(
    new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData },
        key,
        plaintext,
      ),
    ),
  );
  return concatBytes(iv, ciphertext);
};

export const encodeNaptCaptureV4 = async ({
  metadata,
  frameUpdates,
  channels,
  data,
  passphrase,
}: {
  metadata: CaptureMetadata;
  frameUpdates?: IqCaptureFrameUpdate[];
  channels: NaptCaptureChannel[];
  data: Uint8Array;
  passphrase: string;
}): Promise<Uint8Array> => {
  if (!passphrase.trim())
    throw new Error("A passphrase is required for .napt captures.");
  const vaultKey = await deriveVaultKey(passphrase);
  const dekBytes = crypto.getRandomValues(new Uint8Array(32));
  const dekKey = await crypto.subtle.importKey(
    "raw",
    dekBytes,
    { name: "AES-GCM" },
    false,
    ["encrypt"],
  );
  const encryptedData = new Uint8Array(data.length + 28);
  const wrappedDek = await encryptPayload(vaultKey, copyBytes(dekBytes));
  const channelMetadata = channels.map((channel, index) => ({
    ...channel,
    offset_iq: channels.slice(0, index).reduce((offset, previous) => {
      if (previous.iq_length === undefined) {
        throw new Error(
          "Multi-channel .napt captures require an iq_length for every channel.",
        );
      }
      return offset + previous.iq_length;
    }, 0),
    iq_length:
      channel.iq_length ??
      (channels.length === 1
        ? data.byteLength
        : (() => {
            throw new Error(
              "Multi-channel .napt captures require an iq_length for every channel.",
            );
          })()),
  }));
  const indexedDataLength = channelMetadata.reduce(
    (length, channel) => length + channel.iq_length,
    0,
  );
  if (indexedDataLength !== data.byteLength) {
    throw new Error(".napt channel indexes do not cover the IQ payload.");
  }
  const metadataObject: CaptureMetadata = {
    ...metadata,
    format: "napt",
    format_version: NAPT_FORMAT_VERSION,
    encrypted: true,
    interleaving: "IQ",
    frame_updates: frameUpdates ?? [],
    channels: channelMetadata,
    wrapped_dek: base64(wrappedDek),
    payload_authentication: "public-sections-v1",
  };
  const trailerJson = utf8(
    JSON.stringify({
      processing: { operation: "capture" },
      tool_version: "0.5.0",
      integrity: {
        algorithm: "SHA-256",
        scope: INTEGRITY_SCOPE,
        digest: integrityPlaceholder(),
      },
    }),
  );
  let headerSize = Math.max(
    4096,
    Math.ceil(
      (utf8(JSON.stringify({ metadata: metadataObject })).byteLength + 513) /
        1024,
    ) * 1024,
  );
  let completeJson = "";
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const trailerOffset = headerSize + encryptedData.byteLength;
    metadataObject.sections = {
      binary: {
        offset_bytes: headerSize,
        length_bytes: encryptedData.byteLength,
        encoding: "iq_u8_interleaved",
        encrypted: true,
      },
      trailer: {
        offset_bytes: trailerOffset,
        length_bytes: TRAILER_HEADER_SIZE + trailerJson.byteLength,
        encoding: "utf8_json",
        version: NAPT_TRAILER_VERSION,
      },
    };
    completeJson = JSON.stringify({ metadata: metadataObject });
    const needed = Math.max(
      4096,
      Math.ceil((utf8(completeJson).byteLength + 1) / 1024) * 1024,
    );
    if (needed <= headerSize) break;
    headerSize = needed;
  }
  const headerBytes = utf8(completeJson);
  const padding = new Uint8Array(
    Math.max(0, headerSize - headerBytes.byteLength - 1),
  );
  padding.fill(0x20);
  const output = concatBytes(
    headerBytes,
    Uint8Array.of(0x0a),
    padding,
    encryptedData,
    TRAILER_MAGIC,
    Uint8Array.of(NAPT_TRAILER_VERSION),
    new Uint8Array(7),
    writeU64(trailerJson.byteLength),
    trailerJson,
  );
  output.set(
    await encryptPayload(
      dekKey,
      copyBytes(data),
      await captureAdditionalData(output, headerSize, encryptedData.length),
    ),
    headerSize,
  );
  return stampIntegrity(output);
};
