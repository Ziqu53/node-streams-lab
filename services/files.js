"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { HttpError, normalizeFileSelection, resolveSafeFile } = require("./safe-path");

async function listFiles(filesDir) {
  const entries = await fs.promises.readdir(filesDir, { withFileTypes: true });
  const files = await Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map(async (entry) => {
        const stats = await fs.promises.stat(path.join(filesDir, entry.name));
        return { name: entry.name, size: stats.size };
      }),
  );
  return files.sort((a, b) => a.name.localeCompare(b.name, "en"));
}

/**
 * ВАЖНО: вызывается до установки заголовков ZIP-ответа.
 * Сначала проверяем каждое имя и существование, только потом начинаем поток.
 */
async function resolveArchiveEntries(filesDir, selection) {
  const names = normalizeFileSelection(selection);
  if (names.length === 0) {
    throw new HttpError(400, "Не выбран ни один файл. Используйте ?files=имя", "EMPTY_SELECTION");
  }

  const entries = [];
  for (const name of names) {
    const fullPath = resolveSafeFile(filesDir, name);
    let stats;
    try {
      stats = await fs.promises.stat(fullPath);
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") {
        throw new HttpError(404, `Файл не найден: ${name}`, "FILE_NOT_FOUND");
      }
      throw error;
    }
    if (!stats.isFile()) throw new HttpError(404, `Файл не найден: ${name}`, "FILE_NOT_FOUND");
    entries.push({ name, fullPath, size: stats.size });
  }
  return entries;
}

module.exports = { listFiles, resolveArchiveEntries };
