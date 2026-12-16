"use strict";

const path = require("node:path");
const express = require("express");
const { HttpError } = require("./services/safe-path");
const { listMedia, streamMedia } = require("./services/media");
const { listFiles, resolveArchiveEntries } = require("./services/files");
const { streamArchive } = require("./services/archive");

const ROOT_DIR = __dirname;
const MEDIA_DIR = path.join(ROOT_DIR, "media");
const FILES_DIR = path.join(ROOT_DIR, "files");
const PUBLIC_DIR = path.join(ROOT_DIR, "public");

function createApp() {
  const app = express();
  app.disable("x-powered-by");

  // 1. Метаданные для интерфейса плеера и архиватора.
  app.get("/api/media", async (req, res) => {
    res.json(await listMedia(MEDIA_DIR));
  });

  app.get("/api/files", async (req, res) => {
    res.json(await listFiles(FILES_DIR));
  });

  // 2. Стриминг медиа: 200 целиком либо 206 / 416 для Range.
  app.get("/api/stream/:filename", async (req, res) => {
    await streamMedia(req, res, req.params.filename, MEDIA_DIR);
  });

  // 3. ZIP на лету. Все проверки выполняются до первых байт ответа.
  app.get("/api/archive", async (req, res) => {
    const entries = await resolveArchiveEntries(FILES_DIR, req.query.files);
    await streamArchive(req, res, entries);
  });

  app.use("/api", (req, res) => {
    res.status(404).json({ error: "API-маршрут не найден" });
  });

  app.use(express.static(PUBLIC_DIR, { index: "index.html", extensions: ["html"] }));

  app.use((req, res) => {
    res.status(404).type("text/plain; charset=utf-8").send("404 — страница не найдена");
  });

  // Ошибки до отправки заголовков возвращаем как JSON с нужным статусом.
  app.use((error, req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    const status = error instanceof HttpError ? error.status : Number(error.status) || 500;
    if (status >= 500) console.error("[server error]", error);
    res.status(status).json({
      error: status >= 500 ? "Внутренняя ошибка сервера" : error.message,
      ...(error.code ? { code: error.code } : {}),
    });
  });

  return app;
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || "127.0.0.1";
  const app = createApp();
  const server = app.listen(port, host, () => {
    console.log(`node-streams-lab: http://${host === "127.0.0.1" ? "localhost" : host}:${port}`);
    console.log("API: /api/media · /api/files · /api/stream/:filename · /api/archive?files=...");
  });

  const shutdown = () => server.close(() => process.exit(0));
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

module.exports = { createApp };
