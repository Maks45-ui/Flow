import type { FlowAPI } from "./types";
import { translate } from "./i18n";
import "./ollama-setup.css";

function control<T extends HTMLElement>(root: ParentNode, selector: string): T {
  const element = root.querySelector<T>(selector);
  if (!element) throw new Error(`Missing Ollama control: ${selector}`);
  return element;
}
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** Closing the dialog never stops the download. Reopen it from the same button. */
export function initializeOllamaSetup(root: HTMLElement, api: FlowAPI, onBusy: (busy: boolean) => void, onReady: () => Promise<void>): void {
  const trigger = document.createElement("button");
  trigger.type = "button"; trigger.id = "assistant-install"; trigger.className = "secondary-button assistant-install-trigger";
  control<HTMLElement>(root, ".assistant-header").append(trigger);
  const dialog = document.createElement("dialog"); dialog.className = "assistant-install-dialog";
  dialog.setAttribute("aria-labelledby", "ollama-install-title");
  dialog.innerHTML = `<form method="dialog" class="assistant-install-heading"><h2 id="ollama-install-title">Установить Qwen3.5 9B</h2><button class="assistant-tool" aria-label="Закрыть" type="submit">×</button></form>
    <p>Flow установит Qwen3.5 Abliterated 9B (около 6,6 ГБ). Если Ollama уже установлена в этой папке, повторно скачивать её не нужно.</p>
    <label for="ollama-directory">Папка установки</label><div class="assistant-directory-row"><input id="ollama-directory" readonly placeholder="Выберите папку…" /><button class="secondary-button" id="ollama-browse" type="button">Обзор…</button></div>
    <p class="assistant-install-location" translate="no"></p><p>Программа и модели хранятся в подпапке Flow-Ollama на выбранном диске. Рекомендуется не менее 16 ГБ свободного места. Старые модели Qwen3 8B и 1.7B удалятся только после проверки 9B.</p>
    <div class="assistant-install-progress" hidden><progress aria-label="Прогресс установки Ollama"></progress><p role="status" id="ollama-install-status"></p></div>
    <div class="assistant-install-actions"><button class="secondary-button" id="ollama-cancel" type="button" hidden>Отменить установку</button><button class="primary-button" id="ollama-start" type="button" disabled>Установить</button></div>`;
  document.body.append(dialog);
  const path = control<HTMLInputElement>(dialog, "#ollama-directory");
  const browse = control<HTMLButtonElement>(dialog, "#ollama-browse");
  const start = control<HTMLButtonElement>(dialog, "#ollama-start");
  const cancel = control<HTMLButtonElement>(dialog, "#ollama-cancel");
  const status = control<HTMLElement>(dialog, "#ollama-install-status");
  const panel = control<HTMLElement>(dialog, ".assistant-install-progress");
  const bar = control<HTMLProgressElement>(dialog, "progress");
  const location = control<HTMLElement>(dialog, ".assistant-install-location");
  const chatStatus = control<HTMLElement>(root, "#assistant-status");
  let busy = false, polling = false, choosing = false;
  let session = 0;
  try { path.value = localStorage.getItem("flow.ollama.directory") ?? ""; } catch { /* Session only. */ }
  const update = (): void => {
    start.disabled = busy || choosing || !path.value; browse.disabled = busy || choosing;
    cancel.hidden = !busy;
    trigger.textContent = translate(busy ? "Установка Qwen3.5 9B…" : "Установить Qwen3.5 9B");
    location.textContent = path.value ? path.value.replace(/[\\/]$/, "") + "/Flow-Ollama" : "";
  };
  // Use the backend path when localStorage was cleared or the app was reinstalled.
  void api.getOllamaInstallStatus().then(info => {
    if (!path.value && !choosing && !busy && info.directory) {
      path.value = info.directory.replace(/[\\/]Flow-Ollama[\\/]?$/i, "");
      update();
    }
  }).catch(() => { /* Folder selection remains available. */ });
  const showError = (error: unknown): void => { panel.hidden = false; status.textContent = errorText(error); };
  trigger.addEventListener("click", () => { if (!dialog.open) dialog.showModal(); });
  control<HTMLButtonElement>(root, "[data-assistant-setup]").addEventListener("click", () => trigger.click());
  browse.addEventListener("click", () => {
    if (choosing || busy) return;
    choosing = true; update();
    void api.browseInstallationDirectory(path.value).then(selected => { if (selected) path.value = selected; })
      .catch(showError).finally(() => { choosing = false; update(); });
  });
  const poll = async (current: number): Promise<void> => {
    if (polling) return; polling = true;
    try {
      const info = await api.getOllamaInstallStatus();
      if (!busy || session !== current) return;
      const percent = info.total > 0 ? Math.min(100, Math.floor(info.completed / info.total * 100)) : null;
      bar.max = 100;
      if (percent === null) bar.removeAttribute("value"); else bar.value = percent;
      status.textContent = info.error ?? translate(info.stage) + (percent === null ? "" : " · " + percent + "%");
      chatStatus.textContent = status.textContent;
    } catch (error) { if (busy && session === current) showError(error); }
    finally { polling = false; }
  };
  start.addEventListener("click", () => {
    if (busy || !path.value) return;
    busy = true; const current = ++session; onBusy(true); update();
    panel.hidden = false; status.textContent = translate("Подготовка"); bar.removeAttribute("value");
    try { localStorage.setItem("flow.ollama.directory", path.value); } catch { /* Session only. */ }
    const timer = window.setInterval(() => void poll(current), 700);
    void api.installOllama(path.value).then(async () => {
      let warning: string | null = null;
      try { warning = (await api.getOllamaInstallStatus()).warning ?? null; } catch { /* The install result is already confirmed. */ }
      busy = false; onBusy(false); dialog.close();
      await onReady(); chatStatus.textContent = translate(warning ?? "Qwen3.5 Abliterated 9B установлена. Можно начинать общение.");
    }).catch(error => { showError(error); chatStatus.textContent = errorText(error); })
      .finally(() => { window.clearInterval(timer); busy = false; onBusy(false); update(); });
  });
  cancel.addEventListener("click", () => {
    cancel.disabled = true;
    void api.cancelOllamaInstall().then(() => { if (busy) status.textContent = translate("Отмена установки…"); })
      .catch(showError).finally(() => { cancel.disabled = false; });
  });
  update();
}
