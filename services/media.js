"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");
const { HttpError, resolveSafeFile } = require("./safe-path");

const CHUNK_SIZE = 1024 * 1024; // при открытом конце диапазона отдаём не больше 1 МиБ

const MIME_TYPES = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
};

function mimeTypeFor(filename) {
  return MIME_TYPES[path.extname(filename).toLowerCase()] || "application/octet-stream";
}

function mediaKind(mimeType) {
  if (mimeType.startsWith("video/")) return "video";
  if (mimeType.startsWith("audio/")) return "audio";
  return "file";
}

async function listMedia(mediaDir) {
  const entries = await fs.promises.readdir(mediaDir, { withFileTypes: true });
  const files = await Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map(async (entry) => {
        const stats = await fs.promises.stat(path.join(mediaDir, entry.name));
        const mime = mimeTypeFor(entry.name);
        return { name: entry.name, size: stats.size, mime, kind: mediaKind(mime) };
      }),
  );
  return files.sort((a, b) => a.name.localeCompare(b.name, "en"));
}

/**
 * Разбирает только одиночный диапазон bytes=start-[end].
 * Возвращает null для синтаксически неверного/недопустимого диапазона.
 */
function parseRange(rangeHeader, fileSize, chunkSize = CHUNK_SIZE) {
  if (typeof rangeHeader !== "string") return null;
  const match = /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match || !Number.isFinite(fileSize) || fileSize <= 0) return null;

  const start = Number(match[1]);
  const requestedEnd = match[2] === "" ? start + chunkSize - 1 : Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(requestedEnd)) return null;
  if (start >= fileSize || requestedEnd < start) return null;

  const end = Math.min(requestedEnd, fileSize - 1);
  if (start > end) return null;
  return { start, end, length: end - start + 1 };
}

async function streamMedia(req, res, filename, mediaDir) {
  const filePath = resolveSafeFile(mediaDir, filename);

  let stats;
  try {
    stats = await fs.promises.stat(filePath);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      throw new HttpError(404, "Медиафайл не найден", "MEDIA_NOT_FOUND");
    }
    throw error;
  }
  if (!stats.isFile()) {
    throw new HttpError(404, "Медиафайл не найден", "MEDIA_NOT_FOUND");
  }

  const fileSize = stats.size;
  const mime = mimeTypeFor(filename);
  const rangeHeader = req.headers.range;
  let status = 200;
  let range = null;

  if (rangeHeader !== undefined) {
    range = parseRange(rangeHeader, fileSize);
    if (!range) {
      res.status(416);
      res.set({
        "Content-Range": `bytes */${fileSize}`,
        "Accept-Ranges": "bytes",
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.json({ error: "Запрошенный диапазон недопустим или выходит за пределы файла" });
      return;
    }
    status = 206;
  }

  const headers = {
    "Content-Type": mime,
    "Content-Length": range ? range.length : fileSize,
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  };
  if (range) headers["Content-Range"] = `bytes ${range.start}-${range.end}/${fileSize}`;

  res.writeHead(status, headers);
  const streamOptions = range ? { start: range.start, end: range.end } : undefined;

  try {
    // pipeline закрывает файловый дескриптор и уничтожает оба потока при обрыве клиента.
    await pipeline(fs.createReadStream(filePath, streamOptions), res);
  } catch (error) {
    if (res.destroyed || error.code === "ERR_STREAM_PREMATURE_CLOSE") return;
    throw error;
  }
}

module.exports = { CHUNK_SIZE, MIME_TYPES, parseRange, mimeTypeFor, mediaKind, listMedia, streamMedia };
