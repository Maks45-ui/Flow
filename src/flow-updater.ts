import type { Update } from "@tauri-apps/plugin-updater";
import { translate } from "./i18n";

type UpdateHandle = Pick<Update, "version" | "download" | "install" | "close">;
interface UpdaterDependencies {
  check(): Promise<UpdateHandle | null>;
  relaunch(): Promise<void>;
  blockReason(): Promise<string | null>;
}

/** A single click checks, downloads, verifies and installs a signed release. */
export function initializeFlowUpdater(root: ParentNode, api: UpdaterDependencies): void {
  const button = root.querySelector<HTMLButtonElement>("#check-flow-update");
  const status = root.querySelector<HTMLElement>("#flow-update-status");
  const progress = root.querySelector<HTMLProgressElement>("#flow-update-progress");
  if (!button || !status || !progress) throw new Error("Missing Flow update controls");
  let busy = false;
  let restartPending = false;
  const text = (value: string): void => { status.textContent = translate(value); };
  button.addEventListener("click", () => {
    if (busy) return;
    busy = true; button.disabled = true; progress.hidden = true;
    void (async () => {
      let update: UpdateHandle | null = null;
      try {
        const blocked = await api.blockReason();
        if (blocked) { text(blocked); return; }
        if (restartPending) { await api.relaunch(); return; }
        text("Проверяю подписанные обновления…");
        update = await api.check();
        if (!update) { text("Установлена актуальная версия Flow."); return; }
        const blockedAfterCheck = await api.blockReason();
        if (blockedAfterCheck) { text(blockedAfterCheck); return; }
        let received = 0, total = 0;
        progress.hidden = false; progress.removeAttribute("value");
        text("Скачивание подписанного обновления…");
        await update.download(event => {
          if (event.event === "Started") { total = event.data.contentLength ?? 0; received = 0; }
          if (event.event === "Progress") received += event.data.chunkLength;
          if (total > 0) {
            progress.value = Math.min(100, Math.floor(received / total * 100));
            text("Скачивание обновления: " + progress.value + "%");
          }
          if (event.event === "Finished") text("Обновление скачано. Подготовка установки…");
        });
        // A package may have started while the update was downloading.
        const blockedBeforeInstall = await api.blockReason();
        if (blockedBeforeInstall) { text(blockedBeforeInstall); return; }
        text("Установка обновления. Flow будет перезапущен…");
        await update.install();
        restartPending = true;
        text("Обновление проверено и установлено. Перезапускаю Flow…");
        await api.relaunch();
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        text((restartPending ? "Обновление установлено. Не удалось перезапустить Flow: " : "Обновление не удалось: ") + detail);
      } finally {
        if (update) { try { await update.close(); } catch { /* The installer may have closed the app. */ } }
        busy = false; button.disabled = false; progress.hidden = true;
        button.textContent = translate(restartPending ? "Перезапустить Flow" : "Обновить Flow");
      }
    })();
  });
}
