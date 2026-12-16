"use strict";

/**
 * Практическая работа №4.1.
 * Запуск: npm run benchmark  (или node benchmark.js)
 *
 * Родительский процесс генерирует tmp/big.log (64 МиБ) через write stream
 * с учётом drain, затем запускает каждый замер в отдельном дочернем процессе.
 * Разные процессы нужны, чтобы большой буфер буферизации не искажал замер потоков.
 */

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const crypto = require("node:crypto");
const { once } = require("node:events");
const { finished, pipeline } = require("node:stream/promises");
const { performance } = require("node:perf_hooks");
const { execFile } = require("node:child_process");

const TMP_DIR = path.join(__dirname, "tmp");
const SOURCE = path.join(TMP_DIR, "big.log");
const BUFFERED_GZ = path.join(TMP_DIR, "big-buffer.gz");
const STREAM_GZ = path.join(TMP_DIR, "big-stream.gz");
const TARGET_BYTES = 64 * 1024 * 1024; // 64 МиБ > обязательных 50 МБ
const GZIP_LEVEL = 9;

const toMb = (bytes) => (bytes / 1024 / 1024).toFixed(2);
const formatNumber = (value, digits = 0) =>
  new Intl.NumberFormat("ru-RU", { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value);
const sha256 = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");

async function generateBigLog(filePath, targetBytes) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const stream = fs.createWriteStream(filePath);
  // Заранее подписываемся на ошибки, чтобы finished() гарантированно их увидел.
  const completed = finished(stream);
  completed.catch(() => {});

  const startedAt = performance.now();
  let lines = 0;
  let bytesPlanned = 0;
  const components = ["api", "stream", "media", "archive", "worker"];
  const messages = [
    'GET /api/stream/stream-demo.mp4 status=206 bytes=1048576 range=ok',
    'GET /api/files status=200 items=4 cache=no-store',
    'GET /api/archive status=200 encoder=zip mode=streaming',
    'pipeline completed chunks=16 peak_rss_mb=stable',
    'Range bytes=1048576-2097151 Content-Length=1048576',
  ];

  while (bytesPlanned < targetBytes) {
    const line =
      `2026-12-16T09:00:00.000Z INFO component=${components[lines % components.length]} ` +
      `event=${String(lines).padStart(7, "0")} ${messages[lines % messages.length]} ` +
      `request_id=${(lines * 2654435761 >>> 0).toString(16).padStart(8, "0")}\n`;
    bytesPlanned += Buffer.byteLength(line);
    lines += 1;
    if (!stream.write(line)) {
      // Backpressure: ждём, пока внутренний буфер записи освободится.
      await once(stream, "drain");
    }
  }

  stream.end();
  await completed;
  const stats = await fs.promises.stat(filePath);
  return {
    bytes: stats.size,
    lines,
    generationMs: performance.now() - startedAt,
  };
}

async function runBufferedWorker() {
  const rssBefore = process.memoryUsage().rss;
  const startedAt = performance.now();

  const input = await fs.promises.readFile(SOURCE);
  const rssAfterRead = process.memoryUsage().rss;
  const compressed = zlib.gzipSync(input, { level: GZIP_LEVEL });
  const rssAfterCompress = process.memoryUsage().rss;
  await fs.promises.writeFile(BUFFERED_GZ, compressed);
  const rssAfterWrite = process.memoryUsage().rss;

  return {
    mode: "buffer",
    elapsedMs: performance.now() - startedAt,
    rssBefore,
    rssAfterRead,
    rssAfterCompress,
    rssAfterWrite,
    peakRss: Math.max(rssBefore, rssAfterRead, rssAfterCompress, rssAfterWrite),
    osMaxRss: process.resourceUsage().maxRSS,
    outputBytes: compressed.length,
    inputBytes: input.length,
  };
}

async function runStreamWorker() {
  const rssBefore = process.memoryUsage().rss;
  const startedAt = performance.now();

  await pipeline(
    fs.createReadStream(SOURCE),
    zlib.createGzip({ level: GZIP_LEVEL }),
    fs.createWriteStream(STREAM_GZ),
  );

  const rssAfter = process.memoryUsage().rss;
  const outputBytes = (await fs.promises.stat(STREAM_GZ)).size;
  return {
    mode: "stream",
    elapsedMs: performance.now() - startedAt,
    rssBefore,
    rssAfter,
    peakRss: Math.max(rssBefore, rssAfter),
    osMaxRss: process.resourceUsage().maxRSS,
    outputBytes,
  };
}

async function runWorker(mode) {
  let result;
  if (mode === "buffer") result = await runBufferedWorker();
  else if (mode === "stream") result = await runStreamWorker();
  else throw new Error(`Неизвестный режим: ${mode}`);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

function runChild(mode) {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [__filename, "--worker", mode],
      { cwd: __dirname, maxBuffer: 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`Замер ${mode} завершился с ошибкой: ${stderr || error.message}`));
          return;
        }
        try {
          resolve(JSON.parse(stdout.trim().split(/\r?\n/).at(-1)));
        } catch (parseError) {
          reject(new Error(`Не удалось разобрать вывод замера ${mode}: ${parseError.message}\n${stdout}`));
        }
      },
    );
  });
}

async function main() {
  console.log("node-streams-lab · benchmark.js");
  console.log("Сравнение буферизации и потокового gzip-сжатия (level 9)\n");

  const generated = await generateBigLog(SOURCE, TARGET_BYTES);
  console.log("1. Генерация tmp/big.log через fs.createWriteStream + drain");
  console.log(`   Размер: ${formatNumber(generated.bytes)} байт (${toMb(generated.bytes)} МиБ), строк: ${formatNumber(generated.lines)}`);
  console.log(`   Время генерации: ${generated.generationMs.toFixed(1)} мс\n`);

  const buffered = await runChild("buffer");
  console.log("2. Буферизация: fs.promises.readFile → zlib.gzipSync → fs.promises.writeFile");
  console.log(`   Время: ${buffered.elapsedMs.toFixed(1)} мс`);
  console.log(`   RSS до: ${toMb(buffered.rssBefore)} МБ`);
  console.log(`   RSS после readFile: ${toMb(buffered.rssAfterRead)} МБ`);
  console.log(`   RSS после gzipSync: ${toMb(buffered.rssAfterCompress)} МБ`);
  console.log(`   RSS после записи: ${toMb(buffered.rssAfterWrite)} МБ`);
  console.log(`   Пиковый RSS процесса: ${toMb(buffered.peakRss)} МБ (прирост ${toMb(buffered.peakRss - buffered.rssBefore)} МБ)`);
  console.log(`   tmp/big-buffer.gz: ${formatNumber(buffered.outputBytes)} байт\n`);

  const stream = await runChild("stream");
  console.log("3. Потоки: createReadStream → createGzip → createWriteStream через pipeline()");
  console.log(`   Время: ${stream.elapsedMs.toFixed(1)} мс`);
  console.log(`   RSS до: ${toMb(stream.rssBefore)} МБ`);
  console.log(`   RSS после: ${toMb(stream.rssAfter)} МБ`);
  console.log(`   Пиковый RSS процесса: ${toMb(stream.peakRss)} МБ (прирост ${toMb(stream.peakRss - stream.rssBefore)} МБ)`);
  console.log(`   tmp/big-stream.gz: ${formatNumber(stream.outputBytes)} байт\n`);

  const bufferedGz = await fs.promises.readFile(BUFFERED_GZ);
  const streamGz = await fs.promises.readFile(STREAM_GZ);
  const sizesMatch = bufferedGz.length === streamGz.length;
  const hashesMatch = sizesMatch && sha256(bufferedGz) === sha256(streamGz);
  if (!sizesMatch) throw new Error("Размеры .gz файлов не совпадают");
  if (!hashesMatch) throw new Error("Содержимое .gz файлов различается");

  console.log("ИТОГ");
  console.log(`   Размер обоих .gz одинаков: ${formatNumber(bufferedGz.length)} байт, SHA-256 совпадает.`);
  console.log(`   Время: буфер ${buffered.elapsedMs.toFixed(1)} мс, потоки ${stream.elapsedMs.toFixed(1)} мс.`);
  console.log(`   Пиковый RSS: буфер ${toMb(buffered.peakRss)} МБ, потоки ${toMb(stream.peakRss)} МБ.`);
  console.log(`   Прирост пикового RSS: буфер +${toMb(buffered.peakRss - buffered.rssBefore)} МБ, потоки +${toMb(stream.peakRss - stream.rssBefore)} МБ.`);
  console.log(`   Потоковый вариант использовал примерно в ${((buffered.peakRss - buffered.rssBefore) / Math.max(1, stream.peakRss - stream.rssBefore)).toFixed(1)} раза меньше дополнительной RAM.`);
  console.log("\nГОТОВО: tmp/big-buffer.gz и tmp/big-stream.gz созданы и идентичны.");
}

if (process.argv[2] === "--worker") {
  runWorker(process.argv[3]).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
} else {
  main().catch((error) => {
    console.error("Ошибка benchmark.js:", error.message);
    process.exitCode = 1;
  });
}
