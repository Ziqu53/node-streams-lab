"use strict";

(() => {
  const video = document.getElementById("videoPlayer");
  const audio = document.getElementById("audioPlayer");
  const mediaList = document.getElementById("mediaList");
  const selectedMediaName = document.getElementById("selectedMediaName");
  const selectedMediaMeta = document.getElementById("selectedMediaMeta");
  const archiveForm = document.getElementById("archiveForm");
  const fileList = document.getElementById("fileList");
  const selectionSummary = document.getElementById("selectionSummary");
  const downloadButton = document.getElementById("downloadButton");
  const formMessage = document.getElementById("formMessage");
  const selectAll = document.getElementById("selectAll");
  const clearSelection = document.getElementById("clearSelection");

  const state = { media: [], files: [], currentMedia: null };

  const offset = document.getElementById("offset");
  const headers = document.getElementById("headers");
  const request = document.getElementById("requestRange");
  const seek = document.getElementById("seek");
  const status = document.getElementById("serverStatus");
  function playerForCurrentItem() {
    return state.currentMedia?.kind === "audio" ? audio : video;
  }

  seek.addEventListener("click", () => {
    const player = playerForCurrentItem();
    if (Number.isFinite(player.duration)) player.currentTime = player.duration / 2;
  });

  request.addEventListener("click", async () => {
    if (!state.currentMedia || !offset.reportValidity()) return;
    const item = state.currentMedia;
    const first = offset.valueAsNumber;
    const last = Math.min(first + 99, item.size - 1);
    request.disabled = true;
    headers.textContent = "Запрашиваем байты…";
    try {
      const result = await fetch("/api/stream/" + encodeURIComponent(item.name), {
        headers: { Range: "bytes=" + first + "-" + last },
        cache: "no-store",
      });
      if (result.status !== 206) {
        await result.body?.cancel();
        throw new Error("HTTP " + result.status);
      }
      const bytes = await result.arrayBuffer();
      if (state.currentMedia !== item) return;
      headers.textContent = [
        "Range: bytes=" + first + "-" + last,
        "",
        "206 Partial Content",
        "Content-Range: " + result.headers.get("Content-Range"),
        "Content-Length: " + result.headers.get("Content-Length"),
        "Получено байт: " + bytes.byteLength,
      ].join("\n");
    } catch (error) {
      if (state.currentMedia === item) headers.textContent = "Запрос не выполнен. " + error.message;
    } finally {
      request.disabled = !state.currentMedia?.size;
    }
  });

  const metrics = {
    delta: [74.12, 11.82, "МБ"],
    peak: [133.80, 71.63, "МБ"],
    time: [2838.3, 3224.5, "мс"],
  };
  document.querySelectorAll("[data-metric]").forEach((button) => {
    button.addEventListener("click", () => {
      const [buffer, stream, unit] = metrics[button.dataset.metric];
      const max = Math.max(buffer, stream);
      const format = (v) => v.toFixed(unit === "мс" ? 1 : 2).replace(".", ",") + " " + unit;
      document.querySelectorAll("[data-metric]").forEach((b) =>
        b.setAttribute("aria-pressed", String(b === button))
      );
      document.getElementById("firstValue").textContent = format(buffer);
      document.getElementById("secondValue").textContent = format(stream);
      document.getElementById("bufferBar").style.width = (buffer / max) * 100 + "%";
      document.getElementById("streamBar").style.width = (stream / max) * 100 + "%";
    });
  });

  const formatSize = (bytes) => {
    if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(2).replace(".", ",")} МБ`;
    const digits = bytes < 10 * 1024 ? 2 : 1;
    return `${(bytes / 1024).toFixed(digits).replace(".", ",")} КБ`;
  };

  const formatDuration = (seconds) => {
    if (!Number.isFinite(seconds)) return "";
    seconds = Math.round(seconds);
    const mins = Math.floor(seconds / 60);
    const secs = Math.round(seconds % 60).toString().padStart(2, "0");
    return `${mins}:${secs}`;
  };

  async function getJson(url) {
    const response = await fetch(url, { headers: { Accept: "application/json" } });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  }

  function updateMediaMeta() {
    if (!state.currentMedia) return;
    const duration = formatDuration(state.currentMedia.kind === "video" ? video.duration : audio.duration);
    seek.disabled = !duration;
    selectedMediaMeta.textContent = [
      state.currentMedia.mime,
      formatSize(state.currentMedia.size),
      duration,
    ]
      .filter(Boolean)
      .join(" · ");
  }

  function selectMedia(item) {
    video.pause();
    audio.pause();
    video.removeAttribute("src");
    audio.removeAttribute("src");
    video.hidden = item.kind !== "video";
    audio.hidden = item.kind !== "audio";

    const player = item.kind === "video" ? video : audio;
    player.src = `/api/stream/${encodeURIComponent(item.name)}`;
    player.load();
    state.currentMedia = item;
    offset.max = Math.max(0, item.size - 1);
    offset.value = 0;
    request.disabled = !item.size;
    headers.textContent = "Пример запроса\nRange: bytes=0-99";
    selectedMediaName.textContent = item.name;
    updateMediaMeta();

    for (const button of mediaList.querySelectorAll(".media-item")) {
      button.setAttribute("aria-pressed", String(button.dataset.name === item.name));
    }
  }

  function renderMedia() {
    mediaList.replaceChildren();
    if (state.media.length === 0) {
      const empty = document.createElement("p");
      empty.className = "loading-line";
      empty.textContent = "В папке media/ пока нет файлов.";
      mediaList.append(empty);
      return;
    }

    for (const item of state.media) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "media-item";
      button.dataset.name = item.name;
      button.setAttribute("aria-pressed", "false");

      const icon = document.createElement("span");
      icon.className = "media-icon";
      icon.setAttribute("aria-hidden", "true");
      icon.textContent = item.kind === "video" ? "▶" : "♪";

      const text = document.createElement("span");
      const name = document.createElement("strong");
      name.textContent = item.name;
      const details = document.createElement("small");
      details.textContent = `${item.mime} · ${formatSize(item.size)} · потоковое воспроизведение`;
      text.append(name, details);
      button.append(icon, text);
      button.addEventListener("click", () => selectMedia(item));
      mediaList.append(button);
    }
    selectMedia(state.media[0]);
  }

  function checkedBoxes() {
    return [...archiveForm.querySelectorAll('input[name="files"]:checked')];
  }

  function updateSelectionSummary() {
    formMessage.textContent = "";
    const selected = checkedBoxes();
    const totalBytes = selected.reduce((sum, input) => sum + Number(input.dataset.size), 0);
    selectionSummary.replaceChildren();
    const strong = document.createElement("b");
    strong.textContent = String(selected.length);
    selectionSummary.append(
      "Выбрано ",
      strong,
      ` из ${state.files.length} файлов · ${formatSize(totalBytes)} + manifest.txt`,
    );
    downloadButton.disabled = selected.length === 0;
    if (selected.length === 0) {
      formMessage.textContent = "Отметьте хотя бы один файл — сервер вернёт 400 при пустом выборе.";
      formMessage.classList.add("error");
    } else if (formMessage.classList.contains("error")) {
      formMessage.textContent = "";
      formMessage.classList.remove("error");
    }
  }

  function renderFiles() {
    fileList.replaceChildren();
    if (state.files.length === 0) {
      const empty = document.createElement("p");
      empty.className = "loading-line";
      empty.textContent = "В папке files/ пока нет файлов для архива.";
      fileList.append(empty);
      return;
    }

    state.files.forEach((file, index) => {
      const row = document.createElement("label");
      row.className = "file-row";
      row.htmlFor = `archive-file-${index}`;

      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.id = `archive-file-${index}`;
      checkbox.name = "files";
      checkbox.value = file.name;
      checkbox.dataset.size = String(file.size);
      checkbox.checked = true;
      checkbox.addEventListener("change", updateSelectionSummary);

      const icon = document.createElement("span");
      icon.className = "file-icon";
      icon.setAttribute("aria-hidden", "true");
      icon.dataset.type = file.name.split(".").pop().toLowerCase();
      icon.textContent = (file.name.split(".").pop() || "FILE").toUpperCase().slice(0, 4);

      const name = document.createElement("span");
      name.className = "file-name";
      name.textContent = file.name;

      const size = document.createElement("span");
      size.className = "file-size";
      size.textContent = formatSize(file.size);
      size.title = `${file.size} байт`;

      row.append(checkbox, icon, name, size);
      fileList.append(row);
    });
    updateSelectionSummary();
  }

  selectAll.addEventListener("click", () => {
    for (const checkbox of archiveForm.querySelectorAll('input[name="files"]')) checkbox.checked = true;
    updateSelectionSummary();
  });

  clearSelection.addEventListener("click", () => {
    for (const checkbox of archiveForm.querySelectorAll('input[name="files"]')) checkbox.checked = false;
    updateSelectionSummary();
  });

  archiveForm.addEventListener("submit", (event) => {
    const selected = checkedBoxes();
    if (selected.length === 0) {
      event.preventDefault();
      formMessage.textContent = "Выберите хотя бы один файл для архива.";
      formMessage.classList.add("error");
      return;
    }
    formMessage.classList.remove("error");
    formMessage.textContent = "Запрос на скачивание bundle.zip отправлен.";
    downloadButton.disabled = true;
    window.setTimeout(() => {
      downloadButton.disabled = checkedBoxes().length === 0;
    }, 1800);
  });

  video.addEventListener("loadedmetadata", updateMediaMeta);
  audio.addEventListener("loadedmetadata", updateMediaMeta);
  video.addEventListener("error", () => {
    if (state.currentMedia?.kind === "video") {
      selectedMediaMeta.textContent = "Не удалось загрузить видео — проверьте MIME и Range";
    }
  });

  Promise.all([getJson("/api/media"), getJson("/api/files")])
    .then(([media, files]) => {
      status.textContent = "Сервер доступен";
      status.dataset.ready = "yes";
      state.media = media;
      state.files = files;
      renderMedia();
      renderFiles();
    })
    .catch((error) => {
      status.textContent = "Нет соединения";
      status.dataset.ready = "no";
      console.error("Не удалось загрузить данные лаборатории:", error);
      selectedMediaName.textContent = "Ошибка загрузки данных";
      selectedMediaMeta.textContent = "Откройте страницу через запущенный Express-сервер.";
      fileList.replaceChildren();
      const message = document.createElement("p");
      message.className = "loading-line";
      message.textContent = "Не удалось получить /api/files. Запустите npm start и обновите страницу.";
      fileList.append(message);
    });
})();
