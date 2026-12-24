import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("../", import.meta.url)));
const port = Number(process.env.PORT || 5500);
const host = process.env.HOST || "0.0.0.0";
const projectId = "demo-smartbite";
const emulatorPorts = { auth: 9099, firestore: 8080, functions: 5001 };
const contentTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
};

function serviceForPath(pathname) {
  if (/^\/(?:identitytoolkit\.googleapis\.com|securetoken\.googleapis\.com|emulator\/action)(?:\/|$)/.test(pathname)) {
    return "auth";
  }
  if (/^\/(?:google\.firestore\.v1\.Firestore\/|v1\/projects\/)/.test(pathname)) {
    return "firestore";
  }
  if (new RegExp(`^/${projectId}/us-central1/[^/]+/?$`).test(pathname)) {
    return "functions";
  }
  return null;
}

function requestEmulator(service, path, method = "GET", body) {
  return new Promise((resolveRequest, rejectRequest) => {
    const request = httpRequest({
      hostname: "127.0.0.1",
      port: emulatorPorts[service],
      path,
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      timeout: 5000,
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolveRequest({
        status: response.statusCode || 0,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    request.on("timeout", () => request.destroy(new Error(`${service} emulator timed out.`)));
    request.on("error", rejectRequest);
    if (body !== undefined) request.write(body);
    request.end();
  });
}

async function checkEmulators() {
  const [auth, firestore, functions] = await Promise.all([
    requestEmulator("auth", `/emulator/v1/projects/${projectId}/config`),
    requestEmulator(
      "firestore",
      `/v1/projects/${projectId}/databases/(default)/documents/shops`,
    ),
    requestEmulator(
      "functions",
      `/${projectId}/us-central1/createCashfreeOrder`,
      "POST",
      JSON.stringify({ data: {} }),
    ),
  ]);
  if (auth.status !== 200) throw new Error("Auth emulator is not ready for demo-smartbite.");
  JSON.parse(auth.body);

  const firestoreResult = JSON.parse(firestore.body);
  if (firestore.status !== 200 || (firestoreResult.documents !== undefined
      && !Array.isArray(firestoreResult.documents))) {
    throw new Error("Firestore emulator is not ready for demo-smartbite.");
  }

  const functionsError = JSON.parse(functions.body).error;
  if (functions.status !== 401 || functionsError?.status !== "UNAUTHENTICATED") {
    throw new Error("Functions emulator is not ready for demo-smartbite.");
  }
}

function sendJson(response, status, value) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(value));
}

async function handleRequest(request, response) {
  const url = new URL(request.url || "/", "http://localhost");
  if (url.pathname === "/__emulator-health") {
    try {
      await checkEmulators();
      sendJson(response, 200, {
        projectId,
        auth: "ready",
        firestore: "ready",
        functions: "ready",
      });
    } catch (error) {
      console.error("Firebase emulator readiness check failed:", error);
      sendJson(response, 503, {
        error: "Start the Auth, Firestore, and Functions emulators with project demo-smartbite.",
      });
    }
    return;
  }

  const service = serviceForPath(url.pathname);
  if (service) {
    const upstream = httpRequest({
      hostname: "127.0.0.1",
      port: emulatorPorts[service],
      path: `${url.pathname}${url.search}`,
      method: request.method,
      headers: { ...request.headers, host: `127.0.0.1:${emulatorPorts[service]}` },
    }, (upstreamResponse) => {
      response.writeHead(upstreamResponse.statusCode || 502, upstreamResponse.headers);
      upstreamResponse.pipe(response);
    });
    upstream.on("error", () => {
      if (!response.headersSent) sendJson(response, 502, { error: "Local emulator proxy failed." });
      else response.destroy();
    });
    request.pipe(upstream);
    return;
  }

  if (!["GET", "HEAD"].includes(request.method || "")) {
    response.writeHead(405, { allow: "GET, HEAD" }).end("Method not allowed");
    return;
  }

  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    response.writeHead(400).end("Bad request");
    return;
  }
  const requestedPath = pathname === "/" ? "index.html" : pathname.slice(1);
  const firstSegment = requestedPath.split(/[\\/]/, 1)[0];
  if (requestedPath.split(/[\\/]/).some((segment) => segment.startsWith("."))
      || ["__", "functions", "node_modules", "scripts", "smartbite", "test"].includes(firstSegment)
      || ["firebase-messaging-sw.js", "firebase.json", "firestore.indexes.json", "firestore.rules", "package.json", "package-lock.json", "README.md"].includes(requestedPath)) {
    response.writeHead(404).end("Not found");
    return;
  }
  const filePath = resolve(root, requestedPath);
  if (filePath !== root && !filePath.startsWith(`${root}${sep}`)) {
    response.writeHead(403).end("Forbidden");
    return;
  }
  try {
    const file = await stat(filePath);
    const target = file.isDirectory() ? resolve(filePath, "index.html") : filePath;
    response.writeHead(200, {
      "content-type": contentTypes[extname(target)] || "application/octet-stream",
      "content-length": (await stat(target)).size,
    });
    if (request.method === "HEAD") response.end();
    else createReadStream(target).pipe(response);
  } catch {
    response.writeHead(404).end("Not found");
  }
}

createServer((request, response) => {
  void handleRequest(request, response);
}).listen(port, host, () => {
  console.log(`SmartBite emulator app listening on http://${host}:${port}`);
});
