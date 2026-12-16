"use strict";

const archiver = require("archiver");

function buildManifest(entries, createdAt = new Date()) {
  const lines = [
    "node-streams-lab — архив собран на лету",
    `Дата сборки (UTC): ${createdAt.toISOString()}`,
    `Файлов в архиве: ${entries.length}`,
    "",
    ...entries.map((entry, index) => `${index + 1}. ${entry.name} — ${entry.size} байт`),
    "",
  ];
  return lines.join("\n");
}

/**
 * Потоково пишет ZIP прямо в HTTP-ответ. Временные файлы на диске не создаются.
 * Разрешает { aborted } при обрыве клиента, чтобы маршрут не висел.
 */
function streamArchive(req, res, entries, { createdAt = new Date(), level = 9 } = {}) {
  const archive = archiver("zip", { zlib: { level } });
  const manifest = buildManifest(entries, createdAt);

  return new Promise((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      res.off("close", onClose);
      res.off("finish", onFinish);
    };
    const succeed = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!res.headersSent) reject(error);
      else {
        res.destroy(error);
        resolve({ aborted: true, error });
      }
    };

    function onFinish() {
      succeed({ aborted: false, bytes: archive.pointer() });
    }
    function onClose() {
      if (!res.writableEnded) {
        // Клиент закрыл вкладку/соединение до завершения архива.
        archive.abort();
        succeed({ aborted: true });
      }
    }

    archive.on("warning", fail);
    archive.on("error", (error) => {
      if (settled || error.code === "ABORTED") return;
      fail(error);
    });
    res.on("finish", onFinish);
    res.on("close", onClose);

    res.status(200);
    res.set({
      "Content-Type": "application/zip",
      "Content-Disposition": 'attachment; filename="bundle.zip"',
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });

    archive.pipe(res);
    archive.append(manifest, { name: "manifest.txt" });
    for (const entry of entries) archive.file(entry.fullPath, { name: entry.name });

    archive.finalize().catch((error) => {
      if (settled || error.code === "ABORTED" || res.destroyed) return;
      fail(error);
    });
  });
}

module.exports = { buildManifest, streamArchive };
