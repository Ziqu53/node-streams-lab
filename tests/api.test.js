"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const { once } = require("node:events");
const AdmZip = require("adm-zip");
const { createApp } = require("../server");

const ROOT = path.resolve(__dirname, "..");
const MEDIA = path.join(ROOT, "media", "stream-demo.mp4");
const FILES = path.join(ROOT, "files");
let server;
let port;
let base;
let mediaSize;
let mediaHash;
const fileHashes = new Map();

const sha256 = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");

async function request(route, options = {}) {
  const response = await fetch(base + route, options);
  const body = Buffer.from(await response.arrayBuffer());
  return { response, body, status: response.status, headers: response.headers };
}

function rawRequest(rawPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: "GET", path: rawPath }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

before(async () => {
  const app = createApp();
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  port = server.address().port;
  base = `http://127.0.0.1:${port}`;
  const media = await fs.promises.readFile(MEDIA);
  mediaSize = media.length;
  mediaHash = sha256(media);
  for (const name of await fs.promises.readdir(FILES)) {
    const full = path.join(FILES, name);
    const stats = await fs.promises.stat(full);
    if (stats.isFile()) fileHashes.set(name, sha256(await fs.promises.readFile(full)));
  }
});

after(async () => {
  if (server) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("GET /api/files возвращает только файлы {name,size}", async () => {
  const { status, headers, body } = await request("/api/files");
  assert.equal(status, 200);
  assert.match(headers.get("content-type"), /^application\/json/);
  const items = JSON.parse(body.toString("utf8"));
  assert.deepEqual(items.map((item) => item.name), ["catalog.json", "ceramic.jpg", "commands.txt", "stream-notes.txt"]);
  for (const item of items) {
    assert.deepEqual(Object.keys(item).sort(), ["name", "size"]);
    assert.equal(item.size, (await fs.promises.stat(path.join(FILES, item.name))).size);
  }
});

test("GET /api/media возвращает MIME и тип медиа", async () => {
  const { status, body } = await request("/api/media");
  assert.equal(status, 200);
  assert.deepEqual(JSON.parse(body.toString("utf8")), [
    { name: "stream-demo.mp4", size: mediaSize, mime: "video/mp4", kind: "video" },
  ]);
});

test("GET /api/stream: без Range — 200, полный поток и Content-Length", async () => {
  const { status, headers, body } = await request("/api/stream/stream-demo.mp4");
  assert.equal(status, 200);
  assert.equal(headers.get("content-type"), "video/mp4");
  assert.equal(headers.get("accept-ranges"), "bytes");
  assert.equal(headers.get("content-length"), String(mediaSize));
  assert.equal(headers.get("content-range"), null);
  assert.equal(body.length, mediaSize);
  assert.equal(sha256(body), mediaHash);
});

test("GET /api/stream: bytes=0-99 — 206, включительный диапазон 100 байт", async () => {
  const { status, headers, body } = await request("/api/stream/stream-demo.mp4", { headers: { Range: "bytes=0-99" } });
  assert.equal(status, 206);
  assert.equal(headers.get("content-range"), `bytes 0-99/${mediaSize}`);
  assert.equal(headers.get("content-length"), "100");
  assert.equal(headers.get("accept-ranges"), "bytes");
  assert.equal(headers.get("content-type"), "video/mp4");
  assert.equal(body.length, 100);
  assert.deepEqual(body, (await fs.promises.readFile(MEDIA)).subarray(0, 100));
});

test("GET /api/stream: открытый Range bytes=1048576- отдаёт чанк 1 МиБ", async () => {
  const start = 1024 * 1024;
  const expectedEnd = start + 1024 * 1024 - 1;
  const { status, headers, body } = await request("/api/stream/stream-demo.mp4", { headers: { Range: `bytes=${start}-` } });
  assert.equal(status, 206);
  assert.equal(headers.get("content-range"), `bytes ${start}-${expectedEnd}/${mediaSize}`);
  assert.equal(headers.get("content-length"), String(1024 * 1024));
  assert.equal(body.length, 1024 * 1024);
  const source = await fs.promises.readFile(MEDIA);
  assert.deepEqual(body, source.subarray(start, expectedEnd + 1));
});

test("GET /api/stream: хвост и end за пределом файла обрезаются до fileSize-1", async () => {
  const tailStart = mediaSize - 100;
  let result = await request("/api/stream/stream-demo.mp4", { headers: { Range: `bytes=${tailStart}-` } });
  assert.equal(result.status, 206);
  assert.equal(result.headers.get("content-range"), `bytes ${tailStart}-${mediaSize - 1}/${mediaSize}`);
  assert.equal(result.headers.get("content-length"), "100");
  assert.equal(result.body.length, 100);

  const nearEnd = mediaSize - 10;
  result = await request("/api/stream/stream-demo.mp4", { headers: { Range: `bytes=${nearEnd}-999999999` } });
  assert.equal(result.status, 206);
  assert.equal(result.headers.get("content-range"), `bytes ${nearEnd}-${mediaSize - 1}/${mediaSize}`);
  assert.equal(result.headers.get("content-length"), "10");
});

test("GET /api/stream: недопустимые и выходящие за файл Range — 416 с bytes */size", async () => {
  const invalid = ["bytes=abc-def", "bytes=-500", "bytes=100-50", "bytes=0-1,2-3", `bytes=${mediaSize}-`, `bytes=${mediaSize + 99}-`];
  for (const range of invalid) {
    const { status, headers, body } = await request("/api/stream/stream-demo.mp4", { headers: { Range: range } });
    assert.equal(status, 416, `Range ${range}`);
    assert.equal(headers.get("content-range"), `bytes */${mediaSize}`, `Range ${range}`);
    assert.equal(headers.get("accept-ranges"), "bytes");
    assert.ok(JSON.parse(body.toString("utf8")).error);
  }
});

test("GET /api/stream: 404 для несуществующего файла", async () => {
  const { status, headers, body } = await request("/api/stream/not-found.mp4");
  assert.equal(status, 404);
  assert.match(headers.get("content-type"), /^application\/json/);
  assert.equal(JSON.parse(body.toString("utf8")).code, "MEDIA_NOT_FOUND");
});

test("Path Traversal в /api/stream отклоняется с 400", async () => {
  const attacks = ["..%2Fserver.js", "..%2F..%2Fpackage.json", "..%5Cserver.js", "%2E%2E%5Cserver.js", "sub%2Ffile.mp4", "C%3A%5CWindows%5Cwin.ini"];
  for (const attack of attacks) {
    const { status, body } = await rawRequest(`/api/stream/${attack}`);
    assert.equal(status, 400, `attack ${attack}`);
    assert.equal(JSON.parse(body.toString("utf8")).code, "INVALID_PATH", `attack ${attack}`);
  }
});

test("GET /api/archive без files — 400 JSON, ZIP не начинается", async () => {
  for (const route of ["/api/archive", "/api/archive?files="]) {
    const { status, headers, body } = await request(route);
    assert.equal(status, 400, route);
    assert.match(headers.get("content-type"), /^application\/json/);
    assert.equal(headers.get("content-disposition"), null);
    assert.notEqual(body.subarray(0, 2).toString(), "PK");
  }
});

test("GET /api/archive: безопасность и существование проверяются до ZIP-ответа", async () => {
  for (const value of ["../server.js", "..\\server.js", "subdir/file.txt", "C:\\Windows\\win.ini", "..", ""]) {
    const { status, headers, body } = await request(`/api/archive?files=${encodeURIComponent(value)}`);
    assert.equal(status, 400, `selection ${JSON.stringify(value)}`);
    assert.match(headers.get("content-type"), /^application\/json/);
    assert.equal(headers.get("content-disposition"), null);
    assert.ok(JSON.parse(body.toString("utf8")).error);
  }
  const missing = await request("/api/archive?files=stream-notes.txt&files=missing.txt");
  assert.equal(missing.status, 404);
  assert.match(missing.headers.get("content-type"), /^application\/json/);
  assert.equal(missing.headers.get("content-disposition"), null);
  assert.equal(JSON.parse(missing.body.toString("utf8")).code, "FILE_NOT_FOUND");
});

test("GET /api/archive?files=stream-notes.txt (строка) — ZIP содержит файл и manifest.txt", async () => {
  const { status, headers, body } = await request("/api/archive?files=stream-notes.txt");
  assert.equal(status, 200);
  assert.equal(headers.get("content-type"), "application/zip");
  assert.equal(headers.get("content-disposition"), 'attachment; filename="bundle.zip"');
  assert.equal(headers.get("content-length"), null); // chunked-поток, размер архива заранее не задан
  assert.equal(headers.get("transfer-encoding"), "chunked");
  assert.equal(body.subarray(0, 2).toString(), "PK");

  const zip = new AdmZip(body);
  assert.deepEqual(zip.getEntries().map((entry) => entry.entryName).sort(), ["manifest.txt", "stream-notes.txt"]);
  assert.equal(zip.getEntry("manifest.txt").isDirectory, false);
  assert.equal(zip.getEntry("stream-notes.txt").isDirectory, false);
  assert.equal(sha256(zip.getEntry("stream-notes.txt").getData()), fileHashes.get("stream-notes.txt"));
  const manifest = zip.getEntry("manifest.txt").getData().toString("utf8");
  assert.match(manifest, /Дата сборки \(UTC\): \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/);
  assert.match(manifest, /Файлов в архиве: 1/);
  assert.match(manifest, /1\. stream-notes\.txt — 1146 байт/);
  const timestamp = manifest.match(/Дата сборки \(UTC\): (.+)/)[1];
  assert.ok(Math.abs(Date.now() - Date.parse(timestamp)) < 120000);
});

test("GET /api/archive с несколькими files: массив, MIME, байты и manifest", async () => {
  const names = ["stream-notes.txt", "catalog.json", "ceramic.jpg"];
  const query = names.map((name) => `files=${encodeURIComponent(name)}`).join("&");
  const { status, headers, body } = await request(`/api/archive?${query}`);
  assert.equal(status, 200);
  assert.equal(headers.get("content-type"), "application/zip");
  assert.equal(headers.get("content-length"), null);

  const zip = new AdmZip(body);
  assert.deepEqual(zip.getEntries().map((entry) => entry.entryName).sort(), [...names, "manifest.txt"].sort());
  for (const name of names) {
    assert.equal(sha256(zip.getEntry(name).getData()), fileHashes.get(name), name);
  }
  const manifest = zip.getEntry("manifest.txt").getData().toString("utf8");
  assert.match(manifest, /Файлов в архиве: 3/);
  for (const name of names) {
    assert.match(manifest, new RegExp(name.replace(".", "\\.")));
    const size = (await fs.promises.stat(path.join(FILES, name))).size;
    assert.ok(manifest.includes(`${name} — ${size} байт`), `${name} размер в manifest`);
  }
});

test("GET /api/archive: один файл, переданный дважды, не дублируется", async () => {
  const { status, body } = await request("/api/archive?files=commands.txt&files=commands.txt");
  assert.equal(status, 200);
  const zip = new AdmZip(body);
  assert.deepEqual(zip.getEntries().map((entry) => entry.entryName).sort(), ["commands.txt", "manifest.txt"]);
});
