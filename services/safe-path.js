"use strict";

const path = require("node:path");

class HttpError extends Error {
  constructor(status, message, code = "HTTP_ERROR") {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

/**
 * Возвращает абсолютный путь только к непосредственному файлу внутри baseDir.
 * Проверяются и имя (basename), и итоговый путь относительно baseDir.
 * Пример атаки: "..%2Fserver.js" или "..\\server.js" — будет 400.
 */
function resolveSafeFile(baseDir, filename) {
  if (
    typeof filename !== "string" ||
    filename.length === 0 ||
    filename === "." ||
    filename === ".." ||
    /[\u0000-\u001f]/.test(filename) ||
    filename.includes("/") ||
    filename.includes("\\") ||
    path.isAbsolute(filename) ||
    path.basename(filename) !== filename ||
    path.win32.basename(filename) !== filename ||
    path.posix.basename(filename) !== filename
  ) {
    throw new HttpError(400, "Недопустимое имя файла", "INVALID_PATH");
  }

  const base = path.resolve(baseDir);
  const candidate = path.resolve(base, filename);
  const relative = path.relative(base, candidate);

  if (
    relative === "" ||
    relative === "." ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative) ||
    relative.includes(path.sep) ||
    relative.includes("/") ||
    relative.includes("\\")
  ) {
    throw new HttpError(400, "Выход за пределы разрешённой папки", "INVALID_PATH");
  }

  return candidate;
}

/**
 * Express передаёт один query-параметр как строку, несколько — как массив.
 * Приводим оба варианта к массиву строк и убираем дубликаты.
 */
function normalizeFileSelection(value) {
  if (value === undefined) return [];
  const raw = Array.isArray(value) ? value : [value];
  if (raw.length === 0 || raw.some((name) => typeof name !== "string" || name.length === 0)) {
    throw new HttpError(400, "Не выбран ни один файл", "EMPTY_SELECTION");
  }
  return [...new Set(raw)];
}

module.exports = { HttpError, resolveSafeFile, normalizeFileSelection };
