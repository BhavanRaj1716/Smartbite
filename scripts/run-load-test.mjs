import { spawn } from "node:child_process";
import { accessSync, constants, copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const PROJECT_ID = process.env.LOADTEST_PROJECT_ID || "demo-smartbite-loadtest";
if (!PROJECT_ID.startsWith("demo-")) {
  throw new Error(`LOADTEST_PROJECT_ID must start with "demo-" for emulator-only safety (got ${PROJECT_ID}).`);
}
const DEFAULT_EMULATOR_PORTS = new Set([4000, 4400, 4500, 5001, 8080, 8085, 9099, 9150]);

const authPort = parsePort(process.env.LOADTEST_AUTH_PORT, 19099, "LOADTEST_AUTH_PORT");
const firestorePort = parsePort(process.env.LOADTEST_FIRESTORE_PORT, 18080, "LOADTEST_FIRESTORE_PORT");
const websocketPort = parsePort(process.env.LOADTEST_WEBSOCKET_PORT, 19150, "LOADTEST_WEBSOCKET_PORT");
const hubPort = parsePort(process.env.LOADTEST_HUB_PORT, 14400, "LOADTEST_HUB_PORT");
const loggingPort = parsePort(process.env.LOADTEST_LOGGING_PORT, 14500, "LOADTEST_LOGGING_PORT");

const configuredPorts = [
  ["auth", authPort],
  ["firestore", firestorePort],
  ["websocket", websocketPort],
  ["hub", hubPort],
  ["logging", loggingPort],
];

const seen = new Set();
for (const [name, port] of configuredPorts) {
  if (DEFAULT_EMULATOR_PORTS.has(port) && process.env.LOADTEST_ALLOW_DEFAULT_PORTS !== "true") {
    throw new Error(
      `Refusing to use default emulator port ${port} for ${name}. Choose a separate port or override LOADTEST_ALLOW_DEFAULT_PORTS=true.`,
    );
  }
  if (seen.has(port)) {
    throw new Error(`Duplicate port ${port} configured for load test emulators.`);
  }
  seen.add(port);
}

function parsePort(raw, fallback, envName) {
  if (raw === undefined || raw === "") return fallback;
  const port = Number.parseInt(raw, 10);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`${envName} must be an integer between 1024 and 65535 (got ${raw}).`);
  }
  return port;
}

function checkPortFree(host, port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", (err) => {
      if (err.code === "EADDRINUSE") {
        reject(new Error(`Port ${host}:${port} is already in use. Set LOADTEST_*_PORT env vars to free ports.`));
      } else {
        reject(err);
      }
    });
    server.once("listening", () => {
      server.close(() => resolve());
    });
    server.listen(port, host);
  });
}

function canWriteDir(dirPath) {
  try {
    accessSync(dirPath, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

for (const [, port] of configuredPorts) {
  await checkPortFree("127.0.0.1", port);
}

const repoRoot = process.cwd();
// Write a self-contained temp config (with copied rules & indexes) so Firebase CLI
// accepts relative paths without touching firebase.json or creating root config files.
const tempDir = mkdtempSync(path.join(os.tmpdir(), "smartbite-loadtest-"));
copyFileSync(path.join(repoRoot, "firestore.rules"), path.join(tempDir, "firestore.rules"));
copyFileSync(path.join(repoRoot, "firestore.indexes.json"), path.join(tempDir, "firestore.indexes.json"));
const configPath = path.join(tempDir, "firebase.loadtest.json");
writeFileSync(
  configPath,
  JSON.stringify(
    {
      firestore: {
        rules: "firestore.rules",
        indexes: "firestore.indexes.json",
      },
      emulators: {
        auth: { host: "127.0.0.1", port: authPort },
        firestore: { host: "127.0.0.1", port: firestorePort, websocketPort },
        hub: { host: "127.0.0.1", port: hubPort },
        logging: { host: "127.0.0.1", port: loggingPort },
        ui: { enabled: false },
        singleProjectMode: true,
      },
    },
    null,
    2,
  ),
  "utf8",
);

const childEnv = {
  ...process.env,
  LOADTEST_PROJECT_ID: PROJECT_ID,
  ...(process.env.JAVA_TOOL_OPTIONS ? {} : { JAVA_TOOL_OPTIONS: "-Xmx512m" }),
};
if (!childEnv.XDG_CONFIG_HOME) {
  const defaultXdg = path.join(os.homedir(), ".config");
  if (!canWriteDir(defaultXdg)) {
    childEnv.XDG_CONFIG_HOME = path.join(os.tmpdir(), "firebase-cli-config");
  }
}

const firebaseBin = path.join(repoRoot, "node_modules", ".bin", "firebase");
const testFilePath = path.join(repoRoot, "test", "load.test.mjs");
const args = [
  "emulators:exec",
  "--config",
  configPath,
  "--project",
  PROJECT_ID,
  "--only",
  "auth,firestore",
  `node --test --test-isolation=none ${JSON.stringify(testFilePath)}`,
];

const preExistingLogs = new Set();
for (const logName of ["firestore-debug.log", "firebase-debug.log", "ui-debug.log"]) {
  try {
    accessSync(path.join(repoRoot, logName), constants.F_OK);
    preExistingLogs.add(logName);
  } catch {
    // Log does not exist yet.
  }
}

console.log(
  `Starting isolated emulators (auth:${authPort}, firestore:${firestorePort}, ws:${websocketPort}, hub:${hubPort}, logging:${loggingPort})...`,
);

const exitCode = await new Promise((resolve) => {
  const child = spawn(firebaseBin, args, {
    cwd: repoRoot,
    env: childEnv,
    stdio: "inherit",
  });
  child.on("exit", (code, signal) => {
    resolve(code ?? (signal ? 1 : 0));
  });
});

if (tempDir) {
  rmSync(tempDir, { recursive: true, force: true });
}
for (const logName of ["firestore-debug.log", "firebase-debug.log", "ui-debug.log"]) {
  if (!preExistingLogs.has(logName)) {
    rmSync(path.join(repoRoot, logName), { force: true });
  }
}

process.exit(exitCode);
