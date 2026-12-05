import type { FlowAPI, PromptAssistantResult, PromptAssistantRequest } from "./types";
import { translate } from "./i18n";
import "./prompt-assistant.css";

function required<T extends HTMLElement>(root: ParentNode, selector: string): T {
  const element = root.querySelector<T>(selector);
  if (!element) throw new Error(`Missing prompt assistant control: ${selector}`);
  return element;
}
function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }

export function initializePromptAssistant(api: FlowAPI): void {
  if (document.getElementById("prompt-assistant-dialog")) return;
  const dialog = document.createElement("dialog");
  dialog.id = "prompt-assistant-dialog";
  dialog.className = "modal glass-surface prompt-assistant-dialog";
  dialog.setAttribute("aria-labelledby", "prompt-assistant-title");
  dialog.innerHTML = `<div class="modal-header"><div><span class="eyebrow">LOCAL AI · CPU</span><h2 id="prompt-assistant-title">Помощник промптов</h2></div><button class="icon-button" data-assistant-close type="button" aria-label="Закрыть">×</button></div>
    <p>Опишите идею на русском — получите промпт на английском. Вычисления выполняются локально на CPU через Ollama.</p>
    <details class="assistant-setup"><summary>Первоначальная настройка</summary><p>Установите и запустите Ollama. Загрузите локальную модель, затем обновите список.</p><button class="secondary-button" data-assistant-setup type="button">Скачать Ollama</button><p>Небольшая модель с минимумом ограничений:</p><code translate="no">ollama pull huihui_ai/qwen3-abliterated:1.7b</code><button class="secondary-button" data-assistant-command type="button">Копировать команду</button><p>Чтобы хранить ИИ-модели на другом диске, задайте папку в переменной OLLAMA_MODELS и перезапустите Ollama перед загрузкой.</p><p>Модель помощника хранится в Ollama отдельно от моделей WebUI. Flow не добавляет фильтр текста; ограничения ответов зависят от выбранной модели.</p></details>
    <form id="assistant-form"><div class="assistant-controls"><label>Локальная ИИ-модель<select id="assistant-model" required translate="no"></select></label><button class="secondary-button" id="assistant-refresh" type="button">Обновить модели</button><label>Семейство изображений<select id="assistant-family"><option value="sd15">SD 1.5</option><option value="sdxl" selected>SDXL</option><option value="illustrious">Illustrious</option></select></label><label>Действие<select id="assistant-action"><option value="improve">Улучшить промпт</option><option value="translate">Перевести на английский</option><option value="variants">Создать 3 варианта</option></select></label></div><label class="assistant-description">Ваша идея<textarea id="assistant-description" rows="4" maxlength="8000" placeholder="Опишите персонажа, окружение, стиль и настроение…" required></textarea></label><div class="assistant-submit"><span id="assistant-status" role="status" aria-live="polite"></span><button class="primary-button" id="assistant-generate" type="submit" disabled>Подготовить промпт</button></div></form>
    <section id="assistant-result" hidden><div class="assistant-output"><label>Промпт<textarea id="assistant-positive" rows="5" translate="no"></textarea><button class="secondary-button" data-copy-assistant="positive" type="button">Копировать промпт</button></label><label>Negative prompt<textarea id="assistant-negative" rows="5" translate="no"></textarea><button class="secondary-button" data-copy-assistant="negative" type="button">Копировать negative prompt</button></label></div><div id="assistant-variants"></div></section>`;
  document.body.append(dialog);
  const model = required<HTMLSelectElement>(dialog, "#assistant-model");
  const family = required<HTMLSelectElement>(dialog, "#assistant-family");
  const action = required<HTMLSelectElement>(dialog, "#assistant-action");
  const description = required<HTMLTextAreaElement>(dialog, "#assistant-description");
  const generate = required<HTMLButtonElement>(dialog, "#assistant-generate");
  const refresh = required<HTMLButtonElement>(dialog, "#assistant-refresh");
  const status = required<HTMLElement>(dialog, "#assistant-status");
  const setup = required<HTMLDetailsElement>(dialog, ".assistant-setup");
  const result = required<HTMLElement>(dialog, "#assistant-result");
  const positive = required<HTMLTextAreaElement>(dialog, "#assistant-positive");
  const negative = required<HTMLTextAreaElement>(dialog, "#assistant-negative");
  const variants = required<HTMLElement>(dialog, "#assistant-variants");
  let busy = false;
  let loading = false;
  let loaded = false;
  const update = (): void => {
    generate.disabled = busy || loading || !model.value || !description.value.trim();
    refresh.disabled = busy || loading;
    model.disabled = family.disabled = action.disabled = description.disabled = busy;
    dialog.setAttribute("aria-busy", String(busy));
  };
  const copy = async (text: string): Promise<void> => {
    try { await api.copyPromptText(text); status.textContent = translate("Скопировано."); }
    catch (error) { status.textContent = message(error); }
  };
  const load = async (): Promise<void> => {
    if (busy || loading) return;
    loading = true; update(); status.textContent = translate("Проверяем Ollama…");
    try {
      const names = await api.listPromptModels();
      let previous = model.value;
      try { previous ||= localStorage.getItem("flow.promptAssistant.model") ?? ""; } catch { /* Session choice remains usable. */ }
      model.replaceChildren(...names.map(name => { const option = document.createElement("option"); option.value = name; option.textContent = name; return option; }));
      if (names.includes(previous)) model.value = previous;
      else if (names.includes("huihui_ai/qwen3-abliterated:1.7b")) model.value = "huihui_ai/qwen3-abliterated:1.7b";
      else model.value = names[0] ?? "";
      loaded = true;
      setup.open = names.length === 0;
      status.textContent = translate(names.length ? "Готово. Модель работает на CPU и выгружается после ответа." : "Локальные модели не найдены. Откройте первоначальную настройку.");
    } catch (error) {
      model.replaceChildren(); loaded = false; setup.open = true; status.textContent = message(error);
    } finally { loading = false; update(); }
  };
  const render = (output: PromptAssistantResult): void => {
    positive.value = output.prompt;
    negative.value = output.negative;
    variants.replaceChildren();
    output.variants.forEach((text, index) => {
      const card = document.createElement("article"); card.className = "assistant-variant";
      const title = document.createElement("strong"); title.textContent = `${translate("Вариант")} ${index + 1}`;
      const body = document.createElement("p"); body.textContent = text; body.setAttribute("translate", "no");
      const button = document.createElement("button"); button.type = "button"; button.className = "secondary-button"; button.textContent = translate("Копировать промпт");
      button.addEventListener("click", () => void copy(text));
      card.append(title, body, button); variants.append(card);
    });
    result.hidden = false;
  };
  required<HTMLFormElement>(dialog, "#assistant-form").addEventListener("submit", async event => {
    event.preventDefault();
    if (busy || loading || !model.value || !description.value.trim()) return;
    const request: PromptAssistantRequest = { model: model.value, description: description.value.trim(), action: action.value as PromptAssistantRequest["action"], family: family.value as PromptAssistantRequest["family"] };
    busy = true; update(); result.hidden = true;
    status.textContent = translate("Готовим промпт на CPU… Это может занять несколько минут. Окно можно закрыть.");
    try {
      render(await api.assistPrompt(request));
      status.textContent = translate("Промпт готов. Его можно отредактировать перед копированием.");
    } catch (error) { status.textContent = message(error); }
    finally { busy = false; update(); }
  });
  refresh.addEventListener("click", () => void load());
  description.addEventListener("input", update);
  model.addEventListener("change", () => {
    try { localStorage.setItem("flow.promptAssistant.model", model.value); } catch { /* Session only. */ }
    update();
  });
  required<HTMLButtonElement>(dialog, "[data-assistant-close]").addEventListener("click", () => dialog.close());
  required<HTMLButtonElement>(dialog, "[data-assistant-setup]").addEventListener("click", () => { void api.openPromptSetup().catch(error => { status.textContent = message(error); }); });
  required<HTMLButtonElement>(dialog, "[data-assistant-command]").addEventListener("click", () => void copy("ollama pull huihui_ai/qwen3-abliterated:1.7b"));
  dialog.querySelectorAll<HTMLButtonElement>("[data-copy-assistant]").forEach(button => button.addEventListener("click", () => void copy(button.dataset.copyAssistant === "positive" ? positive.value : negative.value)));
  document.querySelectorAll<HTMLButtonElement>("[data-open-prompt-assistant]").forEach(button => button.addEventListener("click", () => {
    if (!dialog.open) dialog.showModal();
    if (!loaded && !busy) void load();
    if (!busy) description.focus();
  }));
  update();
}
