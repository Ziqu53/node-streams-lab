# Streams Lab · Потоки в Node.js

Практическая работа №4.1: **Node.js Streams, HTTP Range, потоковая архивация и Path Traversal**.

Express-приложение объединяет три вещи: бенчмарк буферизации против потоков, медиаплеер с перемоткой по HTTP Range (`206 Partial Content`) и веб-интерфейс сборки ZIP на лету из выбранных файлов.

![Плеер, выбор файлов, HTTP Range и замеры](docs/screenshots/06-dashboard.png)

## Интерфейс

- **Медиаплеер.** Откройте медиатеку и выберите файл. Кнопка «К середине» переводит тестовое видео на шестую секунду.
- **Сборка ZIP.** Отметьте нужные файлы и нажмите «Скачать ZIP». Размер в сводке относится к выбранным исходным файлам до сжатия. Сервер дополнительно вкладывает `manifest.txt`.
- **HTTP Range.** Задайте начальный байт выбранного файла и отправьте запрос. Интерфейс запросит до 100 байт и покажет статус, заголовки и фактическую длину ответа.
- **Сжатие 64 МиБ.** Переключайте прирост RSS, пиковый RSS и время. Визуализация использует цифры из [исходного замера](docs/logs/benchmark.txt). Собственный запуск бенчмарка выводит новые результаты в терминал.

[Мобильный интерфейс](docs/screenshots/07-mobile.png) · [Отчёт](docs/REPORT.pdf)

## Быстрый старт

Требуется Node.js 18+ (проверено на Node.js 24.22.3, npm 11.19.1).

```bash
npm install
npm run benchmark   # создаст tmp/big.log (64 МиБ) и сравнит RAM/время
npm start           # http://localhost:3000
npm test            # 14 интеграционных тестов API
```

`npm run dev` запускает nodemon. Порт можно переопределить: `PORT=4000 npm start` (PowerShell: `$env:PORT=4000; npm start`).

## Структура

```text
node-streams-lab/
├── benchmark.js                 # генерация big.log, буфер vs pipeline, 64 МиБ
├── server.js                    # только маршруты Express и сборка приложения
├── services/
│   ├── safe-path.js             # resolveSafeFile, normalizeFileSelection, HttpError
│   ├── media.js                 # MIME, parseRange, listMedia, streamMedia + pipeline
│   ├── files.js                 # listFiles, resolveArchiveEntries (до заголовков!)
│   └── archive.js               # archiver, manifest.txt, abort при обрыве клиента
├── public/
│   ├── index.html               # плеер + форма <form method="GET" action="/api/archive">
│   ├── styles.css               # адаптивный интерфейс шлюза
│   └── app.js                   # загрузка /api/media и /api/files, <video>/<audio>, чекбоксы
├── media/stream-demo.mp4        # 12 с, H.264 + AAC, 8 133 751 байт
├── files/                       # 4 небольших файла: txt, json, jpg
│   ├── catalog.json
│   ├── ceramic.jpg
│   ├── commands.txt
│   └── stream-notes.txt
├── tests/api.test.js            # node:test + adm-zip, 14 тестов
├── docs/
│   ├── REPORT.md / REPORT.pdf
│   ├── bundle.zip              # реально скачанный через UI архив (3 файла + manifest.txt)
│   ├── screenshots/            # 01-benchmark, 02-network-206, 03-bundle-zip, 04-web-ui, 05-…
│   └── logs/                   # benchmark.txt, test.txt, api-range.txt, browser-check.txt
├── tmp/                         # игнорируется Git: big.log, big-buffer.gz, big-stream.gz
└── .gitignore                   # node_modules/, tmp/, …
```

## API

| Метод и путь | Результат |
|---|---|
| `GET /api/media` | `[{ name, size, mime, kind }]` — только файлы `media/`, для плеера |
| `GET /api/files` | `[{ name, size }]` — только файлы `files/`, без подпапок |
| `GET /api/stream/:filename` | без `Range` — `200`, полный файл, `Content-Length`, `Accept-Ranges: bytes` |
| `GET /api/stream/:filename` + `Range: bytes=start-[end]` | `206`, `Content-Range`, точный `Content-Length`; при открытом конце — не более 1 МиБ |
| `GET /api/stream/:filename` + неверный/выходящий за файл Range | `416`, `Content-Range: bytes */<size>` |
| `GET /api/archive?files=one&files=two` | `200 application/zip`, chunked-поток, `Content-Disposition: attachment; filename="bundle.zip"`, внутри выбранные файлы и `manifest.txt` |
| `/api/archive` без `files` | `400` JSON до отправки ZIP-потока |
| `/api/archive?files=../server.js` | `400` JSON (Path Traversal) |
| `/api/archive?files=missing.txt` | `404` JSON до отправки ZIP-потока |

Одиночный `?files=stream-notes.txt` приходит строкой, несколько параметров — массивом; `normalizeFileSelection` приводит оба варианта к массиву и убирает дубликаты. `archive.append(manifest, {name:'manifest.txt'})` создаёт виртуальный файл с датой UTC и списком упакованных файлов с размерами. Никакие временные ZIP-файлы не создаются. При `res.close` до завершения вызывается `archive.abort()`.

### Безопасность

`resolveSafeFile(baseDir, filename)` одновременно проверяет `basename` (Windows/POSIX), отвергает `/`, `\\`, абсолютные пути, управляющие символы, `.`/`..`, затем проверяет `path.relative(base, candidate)` — путь не может быть `..` или содержать разделитель. В `server.js` ошибки `HttpError(400)` возвращаются как JSON. Для `/api/stream/:filename` Express декодирует `%2F`/`%5C` в параметре, поэтому `..%2Fserver.js`, `..%5Cserver.js` отклоняются с 400; обычное отсутствующее имя даёт 404.

## Результаты исходного запуска

- **Benchmark 64 МиБ:** буферизация — 133.80 МБ пиковый RSS (+74.12 МБ), 2838.3 мс; потоки — 71.63 МБ (+11.82 МБ), 3224.5 мс. Оба `.gz` по 4 572 451 байт, SHA-256 совпадает; потоковый вариант примерно в 6.3 раза меньше по приросту RAM.
- **HTTP:** `bytes=0-99` → 206, `Content-Range: bytes 0-99/8133751`, `Content-Length: 100`. `bytes=1048576-` → 206, `bytes 1048576-2097151/8133751`, длина 1 МиБ. `bytes=99999999-` и `bytes=100-50` → 416, `bytes */8133751`. 404 для отсутствующего медиа.
- **Chrome:** при перемотке на 6.000 с из 12.000 с появились Range-запросы `bytes=4227072-`, `bytes=4489216-`, … и ответы 206 с `Content-Range`; воспроизведение продолжилось с 6.0 с. Скриншот DevTools Network: `docs/screenshots/02-network-206.png`.
- **Архив из UI:** выбраны `catalog.json`, `ceramic.jpg`, `stream-notes.txt`; скачан `bundle.zip` 15 163 байт, внутри ровно эти 3 файла + `manifest.txt`; байты совпали с исходниками. `docs/bundle.zip`.
- **Тесты:** `npm test` — 14/14 pass (список файлов, MIME, 200/206/416/404, Path Traversal, пустой/одиночный/массивный выбор, manifest, целостность ZIP).
- **Браузер:** Playwright/Chrome — без `console.error`/`pageerror`, `object` плеера работает, UI-чекбоксы и скачивание формы работают.

## Документы

- [docs/REPORT.pdf](docs/REPORT.pdf) — отчёт с пояснениями, таблицами и ответами на вопросы самопроверки.
- [docs/REPORT.md](docs/REPORT.md) — исходный текст отчёта.
- [docs/logs/benchmark.txt](docs/logs/benchmark.txt) — фактический вывод `node benchmark.js`.
- [docs/logs/api-range.txt](docs/logs/api-range.txt) — фактические HTTP-заголовки; [docs/logs/test.txt](docs/logs/test.txt) — вывод тестов; [docs/logs/browser-check.txt](docs/logs/browser-check.txt) — браузерная проверка.

Исходный проект и материалы — [oen23/later](https://github.com/oen23/later), коммит `fb4cc8a`. В этой версии обновлены интерфейс, отчёт и скриншоты 04–07. Для текстовых файлов в `files/` зафиксированы переводы строк LF, чтобы сохранять размеры данных при скачивании на Windows.
