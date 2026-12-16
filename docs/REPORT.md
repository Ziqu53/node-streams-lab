# Практическая работа №4.1. Потоки (Streams), HTTP Range-запросы и архивация на лету

**Проект:** `node-streams-lab`. **Среда:** Node.js 24.22.3, npm 11.19.1, Windows. **Стек:** Express 5.3.0, Archiver 7.0.1, встроенные `node:stream`, `node:stream/promises`, `node:zlib`, `node:fs`.  
**Статус:** benchmark выполнен на 64 МиБ; `npm test` — 14/14; браузерная проверка в реальном Chrome пройдена; три обязательных скриншота и скачанный `bundle.zip` приложены.

## 1. Архитектура и файлы

```text
node-streams-lab/
├── benchmark.js           # три шага: генерация 64 МиБ, буфер, pipeline; worker-процессы
├── server.js              # только Express: маршруты и обработка ошибок
├── services/
│   ├── safe-path.js       # resolveSafeFile(), normalizeFileSelection(), HttpError
│   ├── media.js           # MIME, parseRange(), streamMedia() через pipeline()
│   ├── files.js           # listFiles(), resolveArchiveEntries() до заголовков ZIP
│   └── archive.js         # buildManifest(), streamArchive(): archiver + abort
├── public/index.html, styles.css, app.js  # плеер и архиватор в браузере
├── media/stream-demo.mp4  # 12 с H.264/AAC, 8 133 751 байт
├── files/                 # catalog.json, ceramic.jpg, commands.txt, stream-notes.txt
├── tests/api.test.js      # 14 интеграционных тестов node:test
├── docs/                  # REPORT.md/.pdf, bundle.zip, screenshots/, logs/
├── tmp/                   # в .gitignore; содержит только результаты benchmark
├── package.json / package-lock.json
└── .gitignore             # node_modules/, tmp/, *.log, .env и др.
```

В репозиторий не входят `node_modules/` и `tmp/`. В `files/` лежат четыре небольших тестовых файла; медиафайл — один короткий MP4 около 8 МБ. Логика разнесена по `services/`: `server.js` не содержит реализации разбора Range, проверки путей и архивации.

## 2. Часть 1. Буферизация против потоков — `benchmark.js`

`node benchmark.js` (или `npm run benchmark`) выполняет:

1. **Генерация `tmp/big.log`** через `fs.createWriteStream`: цикл пишет строки лога, пока не набрано 64 МиБ; при `stream.write(line) === false` ожидается событие `drain` через `once(stream, "drain")`, в конце `stream.end()` и `await finished(stream)`.
2. **Буферизация** в отдельном процессе: `await fs.promises.readFile(SOURCE)`, `zlib.gzipSync(input, {level: 9})`, `await fs.promises.writeFile(dest, compressed)`. На каждом этапе фиксируется `process.memoryUsage().rss`.
3. **Потоки** в ещё одном свежем процессе:
   ```js
   await pipeline(
     fs.createReadStream(SOURCE),
     zlib.createGzip({ level: 9 }),
     fs.createWriteStream(STREAM_GZ),
   );
   ```
   `pipeline()` из `node:stream/promises` передаёт ошибки, закрывает потоки и файловые дескрипторы, управляет backpressure.

Буферный и потоковый замеры запускаются в разных дочерних процессах: иначе большой буфер первого замера и поведение аллокатора V8 исказили бы картину второго. В конце скрипт сравнивает размеры и SHA-256 обоих `.gz`.

### Фактический вывод (лог `docs/logs/benchmark.txt`, скриншот `01-benchmark.png`)

| Этап | Время | RSS до | Пик RSS | Прирост пика | Результат |
|---|---:|---:|---:|---:|---:|
| Буферизация: `readFile + gzipSync + writeFile` | **2838.3 мс** | 59.68 МБ | **133.80 МБ** | **+74.12 МБ** | `big-buffer.gz` — 4 572 451 байт |
| Потоки: `createReadStream → createGzip → createWriteStream` | **3224.5 мс** | 59.81 МБ | **71.63 МБ** | **+11.82 МБ** | `big-stream.gz` — 4 572 451 байт |

- Исходный `tmp/big.log`: **67 108 867 байт (64.00 МиБ)**, 500 066 строк, генерация 5426.3 мс.
- В буферном процессе RSS после `readFile`: 124.77 МБ; после `gzipSync`: 133.79 МБ; после записи: 133.80 МБ. В потоковом процессе после `pipeline`: 71.63 МБ. Пик — максимум замеренных RSS на этапах.
- Оба `.gz` имеют одинаковый размер **4 572 451 байт**, SHA-256 совпадает — результат сжатия идентичен.
- Потоковый вариант использовал примерно **в 6.3 раза меньше дополнительной RAM** (+11.82 МБ против +74.12 МБ). По времени буферизация здесь немного быстрее (2838 против 3224 мс) за счёт одного большого синхронного вызова и отсутствия асинхронных переходов; главный выигрыш потоков — предсказуемая память и возможность отдавать данные по мере чтения.

**Почему это важно:** `readFile` держит в памяти весь файл плюс результат сжатия. При 20 одновременных запросах 100‑МБ файла это уже порядка нескольких гигабайт. Поток же использует буферы фиксированного размера (по умолчанию для `fs.createReadStream` — 64 КБ), поэтому рост памяти слабо зависит от размера файла. Скриншот `docs/screenshots/01-benchmark.png` отображает фактический stdout скрипта из `docs/logs/benchmark.txt`.

## 3. Часть 2. HTTP Range и потоковая раздача медиа

Маршрут `GET /api/stream/:filename` вызывает `services/media.js → streamMedia(req, res, filename, mediaDir)`.

1. `resolveSafeFile(mediaDir, filename)` — проверка имени и пути; при попытке выхода из `media/` — `400 INVALID_PATH`.
2. `await fs.promises.stat(filePath)` — нет файла → `404 MEDIA_NOT_FOUND`.
3. `mimeTypeFor(filename)` — `.mp4 → video/mp4`, `.webm → video/webm`, `.mp3 → audio/mpeg`, также `.m4a`, `.ogg`, `.wav`, `.mov`.
4. Без `Range` — `200`, `Content-Length: fileSize`, `Accept-Ranges: bytes`, `Content-Type`, поток `fs.createReadStream(filePath)`.
5. С `Range` — `parseRange()` принимает одиночный диапазон `^bytes=(\d+)-(\d*)$`. `start=Number(match[1])`; если конец не указан, `requestedEnd = start + CHUNK_SIZE - 1`, где `CHUNK_SIZE = 1 МиБ`; `end = Math.min(requestedEnd, fileSize - 1)`; длина **`end - start + 1`**. Если `start >= fileSize`, `requestedEnd < start`, синтаксис неверен или диапазон множественный — `416` с `Content-Range: bytes */<fileSize>`.
6. Для `206`: `res.writeHead(206, {"Content-Range": "bytes start-end/size", "Accept-Ranges":"bytes", "Content-Length": length, "Content-Type": mime, ...})`, затем `await pipeline(fs.createReadStream(filePath, {start,end}), res)`. При обрыве клиента pipeline уничтожает поток чтения; `ERR_STREAM_PREMATURE_CLOSE` не считается ошибкой сервера.

### Фактические ответы (лог `docs/logs/api-range.txt`)

| Запрос | Статус | Content-Range | Content-Length |
|---|---|---|---:|
| `/api/stream/stream-demo.mp4` без Range | 200 OK | — | 8 133 751 |
| `Range: bytes=0-99` | **206 Partial Content** | `bytes 0-99/8133751` | **100** |
| `Range: bytes=1048576-` | **206** | `bytes 1048576-2097151/8133751` | 1 048 576 |
| `Range: bytes=99999999-` | **416 Range Not Satisfiable** | `bytes */8133751` | тело JSON 125 байт |
| `Range: bytes=100-50` | **416** | `bytes */8133751` | тело JSON 125 байт |
| `/api/stream/not-found.mp4` | 404 JSON | — | — |
| `/api/stream/..%2Fserver.js` | 400 JSON `INVALID_PATH` | — | — |

Полный ответ 200 побайтно совпал с файлом по SHA-256. Тело `bytes=0-99` совпало с первыми 100 байтами файла, тело `bytes=1048576-…` — с соответствующим срезом 1 МиБ. Хвостовой диапазон `bytes=8133651-` корректно обрезается до `8133650`, а `end` за пределом файла — до `fileSize-1`.

### Проверка в браузере (реальный Chrome DevTools)

Страница `public/index.html` загружает `/api/media` и создаёт `<video controls preload="metadata" src="/api/stream/stream-demo.mp4">`. После загрузки метаданных `duration = 12 с`. Playwright установил `video.currentTime = 6` — произошёл `seeked`, позиция стала `6.000 с`; затем воспроизведение продолжилось (`currentTime` вырос до ~6.8 с). В DevTools → Network зафиксированы запросы `stream-demo.mp4` со статусом **206**, сначала `bytes=0-`, а после перемотки — новые диапазоны, например:

```text
Range запроса:   bytes=4227072-
206 Partial Content
Content-Range:   bytes 4227072-5275647/8133751
Content-Length:  1048576
Content-Type:    video/mp4
Accept-Ranges:   bytes
```

Скриншот `docs/screenshots/02-network-206.png` — реальное окно headed Chrome с открытой вкладкой Network: видны строки со статусом 206, выбранный запрос и его Response headers, включая `Content-Range`, `Content-Length`, `Accept-Ranges: bytes`, `Content-Type: video/mp4`. Лог браузерной проверки — `docs/logs/browser-check.txt`.

## 4. Часть 3. Потоковая сборка ZIP

`GET /api/archive?files=...`:

1. `normalizeFileSelection(req.query.files)`: `undefined` → `[]` → `400 EMPTY_SELECTION`; строка → `[строка]`; массив → массив; пустые/нестроковые значения → 400; дубликаты убираются.
2. `resolveArchiveEntries(filesDir, selection)` **до установки заголовков ответа** для каждого имени вызывает `resolveSafeFile` (400 при Path Traversal), затем `fs.promises.stat` и проверяет `isFile()` (404 если нет). Валидные записи `{name, fullPath, size}` сохраняются.
3. `streamArchive(req, res, entries)` создаёт `archiver("zip", {zlib:{level:9}})`, формирует `manifest.txt` строкой в памяти:
   ```text
   node-streams-lab — архив собран на лету
   Дата сборки (UTC): 2026-12-16T12:29:31.042Z
   Файлов в архиве: 3

   1. catalog.json — 462 байт
   2. ceramic.jpg — 15108 байт
   3. stream-notes.txt — 1146 байт
   ```
   (в реальном файле дата — момент скачивания). `archive.append(manifest,{name:"manifest.txt"})`, затем для каждого файла `archive.file(fullPath,{name})`, `archive.pipe(res)` и `await archive.finalize()`.
4. Заголовки: `Content-Type: application/zip`, `Content-Disposition: attachment; filename="bundle.zip"`, `Cache-Control: no-store`. `Content-Length` не задаётся — ответ идёт chunked-потоком. Временные ZIP-файлы на диске не создаются.
5. Обработка ошибок: `archive.on("warning", fail)`, `archive.on("error", ...)`; если заголовки ещё не ушли — отклоняем промис и Express отвечает JSON 500; если уже ушли — `res.destroy(error)`, чтобы клиент не получил молча обрезанный «успешный» архив. `res.on("finish")` завершает промис; `res.on("close")` при `!res.writableEnded` вызывает `archive.abort()` и тоже завершает ожидание, чтобы обработчик не висел.

### Подтверждение (Chrome + распакованный ZIP)

- Интерфейс: `/api/files` вернул 4 файла; форма `<form method="GET" action="/api/archive">` с чекбоксами `name="files"`; кнопки «Выбрать все», «Снять все», «Скачать ZIP».
- В Chrome два файла оставлены отмеченными по умолчанию, `commands.txt` снят → выбраны **catalog.json, ceramic.jpg, stream-notes.txt** → кнопка «Скачать ZIP» → браузер скачал **`bundle.zip` (15 163 байт)** как `attachment`. Файл сохранён в `docs/bundle.zip`.
- ZIP открыт и проверен через `adm-zip`: 4 записи — `manifest.txt`, `catalog.json`, `ceramic.jpg`, `stream-notes.txt`; `commands.txt` отсутствует. Байты каждого из трёх файлов совпадают с исходными в `files/` (SHA-256/`Buffer.equals`). `manifest.txt` содержит дату UTC, количество файлов и список с размерами.
- Скриншот `docs/screenshots/03-bundle-zip.png` — просмотр содержимого именно скачанного `docs/bundle.zip`: список из четырёх записей, выбран `manifest.txt`, справа показан его реальный текст; внизу размер 15 163 байт. Это визуализация содержимого ZIP (данные прочитаны из файла), а не публикация чужого архива.
- Автотесты также проверяют одиночный `?files=stream-notes.txt` (ZIP содержит ровно `manifest.txt` и этот файл), массив из трёх файлов, дубликат, пустой список, `../server.js`, `..\\server.js`, вложенный путь, абсолютный путь, отсутствующий файл и смесь валидного с невалидным. Во всех ошибочных случаях ответ — JSON 400/404 без `Content-Disposition: attachment`, то есть ZIP-поток не начинался.
- В браузере: 4 чекбокса, размеры в КБ/МБ, счётчик «Выбрано 3 из 4», кнопка «Снять все» при пустом выборе блокирует отправку и показывает подсказку. Ошибок `console.error`/`pageerror` — 0.

## 5. Интерфейс

`public/index.html` + `styles.css` + `app.js` — учебный медиа- и файловый шлюз «Streams Lab». Блок 01: `<video id="videoPlayer" controls playsinline preload="metadata">`, переключатель на `<audio controls hidden>` для аудио, список `/api/media`, имя/MIME/размер/длительность. Блок 02: чекбоксы из `/api/files` с name/size, кнопки управления выбором, нативная GET-форма. Дизайн адаптивен (две колонки на десктопе, одна на узком экране). Дополнительные скриншоты: `04-web-ui.png` (плеер на 6-й секунде), `05-web-ui-after-download.png`.

## 6. Тесты

`npm test` → `node --test tests/api.test.js`; **14 тестов, 14 pass, 0 fail**, длительность ~1.6 с. Используется встроенный `node:test` + `assert/strict`, для разбора архива — dev-зависимость `adm-zip`. Полный лог: `docs/logs/test.txt`.

Покрыты: `/api/files` (только файлы, `{name,size}`), `/api/media` (MIME/kind), полный 200 и SHA-256, 206 для `0-99`, открытый `1048576-`, хвост и end за пределом файла, 416 для шести некорректных/выходящих Range, 404, Path Traversal в media, пустой архив, Path Traversal и отсутствие файлов в архиве, одиночный/массивный/дублирующийся выбор, заголовки ZIP, manifest с датой и размерами, побайтная целостность извлечённых файлов.

## 7. Ответы на вопросы самопроверки

1. **Почему `fs.readFile` опасен для больших файлов?** Он загружает весь файл в один буфер в памяти процесса до любой обработки. При размере F и N одновременных запросах нужно порядка F×N памяти только на входные буферы (плюс результат сжатия/копии), а сборщик мусора и лимиты V8/контейнера могут быстро привести к OOM. Даже с несколькими гигабайтами RAM пик памяти растёт линейно и может исчерпать память или вызвать свопинг; потоки дают ограниченный буфер и ранний TTFB.
2. **Backpressure и `pipeline()`.** Если `writable.write()` возвращает false (буфер переполнен), источник надо приостановить до `drain`, иначе данные копятся в памяти. `pipeline(readable, transform, writable)` из `stream/promises` сам связывает потоки, приостанавливает/возобновляет чтение по обратному давлению, передаёт ошибки вниз и уничтожает все звенья при ошибке или обрыве, возвращая управляемый Promise. В `benchmark.js` для генерации вручную ожидается `drain`; в сжатии и HTTP-ответе используется `pipeline`.
3. **Почему `end - start + 1`?** Байтовые диапазоны HTTP включительные с обеих сторон: `bytes=0-99` означает 100 байт (0…99). Длина `end − start + 1`; ошибка на единицу обрежет последний байт или заставит браузер ждать лишний байт.
4. **Когда 416?** Если Range синтаксически неверный/неподдерживаемый, `start >= fileSize`, `end < start`, либо после ограничения сверху диапазон не содержит ни одного байта. Ответ содержит `Content-Range: bytes */<fileSize>`. В проекте так же обрабатываются суффиксный `bytes=-500` и множественный Range — они не поддержаны и получают 416.
5. **Чем `path.resolve` + `path.relative` лучше `includes('..')`?** `includes('..')` даёт ложные срабатывания на безобидных именах вроде `report..txt` и легко обходится разными формами путей, encodes, mixed separators, абсолютными путями, Windows drive-нотацией. `resolve` нормализует путь, `relative(base, candidate)` показывает фактическое отношение; проверка `..`, абсолютности и разделителя надёжнее. Дополнительно нужно запрещать не-`basename`, оба вида `/\`, NUL/control-символы и учитывать Windows/POSIX-базы.
6. **Почему проверки файлов до `archive.pipe(res)`?** После первых записанных байтов заголовки уже ушли; сменить статус на 400/404 или `Content-Type` на JSON нельзя (ERR_HTTP_HEADERS_SENT), а клиент уже начал получать ZIP. Поэтому `normalizeFileSelection`, `resolveSafeFile`, `stat` и `isFile` выполняются полностью до `res.set(...)`, `pipe` и `finalize`. Ошибки после начала потока приводят к `res.destroy`, а не к подмене статуса.

## 8. Соответствие критериям

| Критерий | Реализация и доказательство |
|---|---|
| benchmark.js: генерация 50+ МБ, RAM/время буфера и pipeline | 64 МиБ, drain, 3 worker-процесса; таблица и `01-benchmark.png`, `logs/benchmark.txt` |
| `GET /api/stream/:filename`: 206, 200, 404, 416; перемотка в Chrome | `services/media.js`; 14 тестов; `02-network-206.png`; `logs/api-range.txt` |
| Потоковый ZIP: проверки до старта, manifest, 1/N файлов | `services/files.js`, `services/archive.js`; 1 файл строкой, 3 файла массивом, дубликаты; `docs/bundle.zip`, `03-bundle-zip.png` |
| Path Traversal и вынос логики из server.js | `services/safe-path.js` + `services/media.js`, `files.js`, `archive.js`; тесты 400 на media/archive |
| Рабочая страница public/index.html, аккуратный репозиторий, 3 скриншота | UI проверен Playwright/Chrome; .gitignore; скриншоты 01–03 в docs/screenshots |

**Ограничения и примечания.** Проверялся одиночный Range; множественные диапазоны намеренно возвращают 416. MP4 — сгенерированный учебный тест-ролик 12 с (H.264/AAC, 8.13 МБ), не пользовательское видео. `npm audit` может сообщать умеренные предупреждения транзитивных зависимостей archiver (glob/minimatch), не связанные с используемой здесь файловой архивацией контролируемых имён; для распаковки в тестах используется adm-zip. Временные `tmp/*.gz` и `tmp/big.log` в Git не входят, скрипт создаёт их заново. Скриншоты 01 и 03 — визуализация фактического stdout и реального содержимого скачанного ZIP; 02 — снимок реального окна Chrome DevTools.
