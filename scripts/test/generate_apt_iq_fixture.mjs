#!/usr/bin/env node
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, open, rename, rm, stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const converterPath = path.join(projectRoot, "scripts/convert_wav_iq.mjs");
const sourceUrl = "https://www.sdrangel.org/iq/apt.zip";
const outputFileName = "NOAA-18-APT-2021-11-27.iq";
const centerFrequencyHz = 137_912_500;
const expectedSampleRateHz = 62_500;
const defaultOutputDirectory = path.join(
  projectRoot,
  "node_modules",
  ".cache",
  "apt-iq-fixture",
);

const usage = `Usage: node scripts/test/generate_apt_iq_fixture.mjs [--output-dir path] [--force]

Downloads the public NOAA-18 APT WAV capture, converts it to a NAPT-IQ3 IQ
file with center-frequency metadata, and verifies that the I/Q payload bytes
match the WAV samples. The default output is ignored by Git under node_modules.

Options:
  --output-dir path  Write the generated IQ file to this directory.
  --force            Replace an existing output file after conversion succeeds.
  --help              Show this help.
`;

function parseArgs(args) {
  let outputDirectory = defaultOutputDirectory;
  let force = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--output-dir") {
      const value = args[++i];
      if (!value) throw new Error("--output-dir requires a path.");
      outputDirectory = path.resolve(value);
    } else if (arg === "--force") {
      force = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { outputDirectory, force };
}

async function readExactly(file, length, position) {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await file.read(buffer, 0, length, position);
  if (bytesRead !== length) throw new Error("Unexpected end of file.");
  return buffer;
}

async function inspectWav(wavPath) {
  const file = await open(wavPath, "r");
  try {
    const fileSize = (await file.stat()).size;
    const header = await readExactly(file, 12, 0);
    if (
      header.toString("ascii", 0, 4) !== "RIFF" ||
      header.toString("ascii", 8, 12) !== "WAVE"
    ) {
      throw new Error("The downloaded file is not a RIFF/WAVE file.");
    }

    let format = null;
    let dataRange = null;
    for (let offset = 12; offset + 8 <= fileSize;) {
      const chunkHeader = await readExactly(file, 8, offset);
      const chunkId = chunkHeader.toString("ascii", 0, 4);
      const chunkSize = chunkHeader.readUInt32LE(4);
      const chunkStart = offset + 8;
      const chunkEnd = chunkStart + chunkSize;
      if (chunkEnd > fileSize)
        throw new Error(`Truncated WAV ${chunkId} chunk.`);

      if (chunkId === "fmt ") {
        if (chunkSize < 16)
          throw new Error("The WAV format chunk is too short.");
        const fmt = await readExactly(
          file,
          Math.min(chunkSize, 40),
          chunkStart,
        );
        const tag = fmt.readUInt16LE(0);
        const channels = fmt.readUInt16LE(2);
        const sampleRateHz = fmt.readUInt32LE(4);
        const blockAlign = fmt.readUInt16LE(12);
        const bitsPerSample = fmt.readUInt16LE(14);
        let pcmTag = tag;
        let validBitsPerSample = bitsPerSample;
        if (tag === 0xfffe) {
          if (chunkSize < 40)
            throw new Error("The WAVEFORMATEXTENSIBLE chunk is incomplete.");
          validBitsPerSample = fmt.readUInt16LE(18);
          pcmTag = fmt.readUInt32LE(24);
        }
        format = {
          pcmTag,
          channels,
          sampleRateHz,
          blockAlign,
          bitsPerSample,
          validBitsPerSample,
        };
      } else if (chunkId === "data") {
        dataRange = { offset: chunkStart, length: chunkSize };
      }

      offset = chunkEnd + (chunkSize & 1);
    }

    if (!format || !dataRange)
      throw new Error("The WAV must contain fmt and data chunks.");
    if (
      format.pcmTag !== 1 ||
      format.channels !== 2 ||
      format.sampleRateHz !== expectedSampleRateHz ||
      format.bitsPerSample !== 16 ||
      format.validBitsPerSample !== 16 ||
      format.blockAlign !== 4 ||
      dataRange.length % format.blockAlign !== 0
    ) {
      throw new Error(
        `Unexpected WAV format: ${format.channels} channels, ${format.sampleRateHz} Hz, ${format.bitsPerSample}/${format.validBitsPerSample}-bit PCM.`,
      );
    }
    return { format, dataRange };
  } finally {
    await file.close();
  }
}

async function inspectNaptIq3(iqPath) {
  const file = await open(iqPath, "r");
  try {
    const fileSize = (await file.stat()).size;
    const header = await readExactly(file, 40, 0);
    if (header.toString("ascii", 0, 8) !== "NAPT-IQ3") {
      throw new Error("The converter output is missing the NAPT-IQ3 header.");
    }

    const metadataLength = Number(header.readBigUInt64LE(8));
    const frameUpdatesLength = Number(header.readBigUInt64LE(16));
    const payloadLength = Number(header.readBigUInt64LE(24));
    if (
      !Number.isSafeInteger(metadataLength) ||
      !Number.isSafeInteger(frameUpdatesLength) ||
      !Number.isSafeInteger(payloadLength) ||
      metadataLength > 1024 * 1024
    ) {
      throw new Error(
        "The converter output has invalid NAPT-IQ3 section lengths.",
      );
    }

    const metadataStart = 40;
    const metadataBytes = await readExactly(
      file,
      metadataLength,
      metadataStart,
    );
    const metadata = JSON.parse(metadataBytes.toString("utf8"));
    const payloadStart = metadataStart + metadataLength + frameUpdatesLength;
    const chunkHeader = await readExactly(file, 20, payloadStart);
    const iqDataLength = Number(chunkHeader.readBigUInt64LE(12));
    const iqDataOffset = payloadStart + 20;
    const channels = metadata.channels;

    if (
      fileSize !== payloadStart + payloadLength ||
      payloadLength !== 20 + iqDataLength ||
      metadata.format !== "iq" ||
      metadata.format_version !== 3 ||
      metadata.center_frequency_hz !== centerFrequencyHz ||
      metadata.capture_sample_rate_hz !== expectedSampleRateHz ||
      metadata.sample_encoding?.bits_per_element !== 16 ||
      metadata.sample_encoding?.signed !== true ||
      metadata.iq_sample_count * 4 !== iqDataLength ||
      channels?.[0]?.iq_length !== iqDataLength
    ) {
      throw new Error(
        "The converter output metadata does not match the expected APT I/Q capture.",
      );
    }
    return { iqDataOffset, iqDataLength, metadata };
  } finally {
    await file.close();
  }
}

async function sha256Range(filePath, offset, length) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath, {
    start: offset,
    end: offset + length - 1,
  })) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

async function downloadArchive(archivePath) {
  const response = await fetch(sourceUrl, {
    signal: AbortSignal.timeout(600_000),
    redirect: "follow",
  });
  if (!response.ok || !response.body) {
    throw new Error(
      `Download failed: ${response.status} ${response.statusText}`,
    );
  }
  const totalBytes = Number(response.headers.get("content-length"));
  let downloadedBytes = 0;
  let lastReportedChunk = 0;
  const progress = new Transform({
    transform(chunk, _encoding, callback) {
      downloadedBytes += chunk.length;
      const reportedChunk = Math.floor(downloadedBytes / (5 * 1024 * 1024));
      if (reportedChunk > lastReportedChunk) {
        lastReportedChunk = reportedChunk;
        const downloadedMiB = (downloadedBytes / (1024 * 1024)).toFixed(0);
        const progressText =
          Number.isFinite(totalBytes) && totalBytes > 0
            ? `${Math.min((downloadedBytes / totalBytes) * 100, 100).toFixed(0)}% (${downloadedMiB} MiB)`
            : `${downloadedMiB} MiB`;
        process.stdout.write(`\rDownloaded ${progressText}`);
      }
      callback(null, chunk);
    },
  });
  await pipeline(
    Readable.fromWeb(response.body),
    progress,
    createWriteStream(archivePath, { flags: "wx" }),
  );
  if (lastReportedChunk > 0) process.stdout.write("\n");
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(usage);
    return;
  }

  await mkdir(options.outputDirectory, { recursive: true });
  const outputPath = path.join(options.outputDirectory, outputFileName);
  try {
    await stat(outputPath);
    if (!options.force) {
      throw new Error(
        `Output already exists: ${outputPath}\nRerun with --force to replace it.`,
      );
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }

  const temporaryDirectory = await mkdtemp(
    path.join(options.outputDirectory, ".apt-iq-fixture-"),
  );
  try {
    const archivePath = path.join(temporaryDirectory, "apt.zip");
    process.stdout.write(`Downloading ${sourceUrl}\n`);
    await downloadArchive(archivePath);

    const { stdout: listing } = await execFileAsync(
      "unzip",
      ["-Z1", archivePath],
      {
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
      },
    );
    const wavEntries = listing
      .split(/\r?\n/)
      .filter((entry) => entry.toLowerCase().endsWith(".wav"));
    if (wavEntries.length !== 1) {
      throw new Error(
        `Expected exactly one WAV in apt.zip; found ${wavEntries.length}.`,
      );
    }
    const wavEntry = wavEntries[0];
    const normalizedEntry = wavEntry.replaceAll("\\", "/");
    if (
      normalizedEntry.startsWith("/") ||
      normalizedEntry.split("/").includes("..")
    ) {
      throw new Error("The WAV archive entry has an unsafe path.");
    }

    await execFileAsync("unzip", [
      "-j",
      "-q",
      archivePath,
      wavEntry,
      "-d",
      temporaryDirectory,
    ]);
    const wavPath = path.join(
      temporaryDirectory,
      path.posix.basename(normalizedEntry),
    );
    const { dataRange } = await inspectWav(wavPath);
    const stagedIqPath = path.join(temporaryDirectory, outputFileName);
    await execFileAsync(process.execPath, [
      converterPath,
      wavPath,
      "--output",
      stagedIqPath,
      "--center-frequency-hz",
      String(centerFrequencyHz),
    ]);

    const iq = await inspectNaptIq3(stagedIqPath);
    if (iq.iqDataLength !== dataRange.length) {
      throw new Error(
        "The converted I/Q payload length differs from the WAV sample data.",
      );
    }
    const [wavHash, iqHash] = await Promise.all([
      sha256Range(wavPath, dataRange.offset, dataRange.length),
      sha256Range(stagedIqPath, iq.iqDataOffset, iq.iqDataLength),
    ]);
    if (wavHash !== iqHash) {
      throw new Error(
        "The converted I/Q payload does not preserve the WAV sample bytes.",
      );
    }

    if (options.force) await rm(outputPath, { force: true });
    await rename(stagedIqPath, outputPath);
    process.stdout.write(
      `Verified ${iq.metadata.iq_sample_count.toLocaleString()} complex samples at ${expectedSampleRateHz.toLocaleString()} Hz; source PCM bytes are unchanged.\nWrote ${outputPath}\n`,
    );
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

main().catch((error) => {
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
