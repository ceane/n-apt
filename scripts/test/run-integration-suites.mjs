#!/usr/bin/env node

import { readdirSync } from "node:fs";
import { resolve, relative, sep } from "node:path";
import { spawnSync } from "node:child_process";

const repositoryRoot = process.cwd();
const integrationRoot = resolve(repositoryRoot, "test/integration");
const jestCli = resolve(repositoryRoot, "node_modules/jest/bin/jest.js");
const forwardedArgs = process.argv.slice(2);

const collectSuites = (directory) =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) return collectSuites(path);
    if (!/\.test\.tsx?$/.test(entry.name)) return [];
    return [relative(repositoryRoot, path).split(sep).join("/")];
  });

const runJest = (args) => {
  const result = spawnSync(
    process.execPath,
    ["--expose-gc", jestCli, ...args, "--runInBand", "--verbose", "--logHeapUsage"],
    { cwd: repositoryRoot, env: process.env, stdio: "inherit" },
  );

  if (result.error) {
    console.error(`Could not start Jest: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
};

// Preserve the usual targeted invocation, such as
// `npm run test:integration -- test/integration/EncryptionLifecycle.test.tsx`.
if (forwardedArgs.some((arg) => /\.test\.tsx?$/.test(arg))) {
  runJest(forwardedArgs);
} else {
  const suites = collectSuites(integrationRoot).sort();
  if (suites.length === 0) {
    console.error(`No Jest integration suites found under ${integrationRoot}`);
    process.exit(1);
  }

  // Keep backend integration suites sequential because they share fixed local
  // ports, while using a fresh Jest process for each suite to release its heap.
  for (const suite of suites) {
    console.log(`\nRunning integration suite in an isolated process: ${suite}`);
    runJest([suite, ...forwardedArgs]);
  }
}
