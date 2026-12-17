import type { FlowAPI, PromptAssistantResult, PromptAssistantRequest, PromptChatTurn, PromptBase } from "./types";
import { translate } from "./i18n";
import "./prompt-assistant.css";
import { initializePromptSource } from "./prompt-source";
import { initializeOllamaSetup } from "./ollama-setup";

function required<T extends HTMLElement>(root: ParentNode, selector: string): T {
  const element = root.querySelector<T>(selector);
  if (!element) throw new Error(`Missing prompt assistant control: ${selector}`);
  return element;
}
function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }

export function initializePromptAssistant(api: FlowAPI): { open(): void } {
  const dialog = required<HTMLElement>(document, "#prompt-assistant-workspace");
  dialog.innerHTML = `<header class="assistant-header"><div class="assistant-heading"><span class="assistant-brand">Flow AI</span><details class="assistant-parameters"><summary><span id="assistant-model-name" translate="no">Модель</span><span aria-hidden="true">⌄</span></summary><div class="assistant-parameters-panel"><div class="assistant-controls"><label>Локальная ИИ-модель<select id="assistant-model" required translate="no"></select></label><button class="secondary-button" id="assistant-refresh" type="button">Обновить модели</button><label>Семейство изображений<select id="assistant-family"><option value="sd15">SD 1.5</option><option value="sdxl" selected>SDXL</option><option value="illustrious">Illustrious</option></select></label><label>Действие<select id="assistant-action"><option value="chat" selected>Диалог</option><option value="improve">Улучшить промпт</option><option value="translate">Перевести на английский</option><option value="variants">Создать 3 варианта</option></select></label></div><details class="assistant-setup"><summary>Первоначальная настройка</summary><p>Нажмите «Установить Qwen3.5 9B»: Flow скачает помощника в выбранную папку и заменит старую Qwen3 8B после проверки. Ручная настройка не нужна.</p><button class="secondary-button" data-assistant-setup type="button">Установить Qwen3.5 9B</button><p>Для ручной установки (необязательно):</p><code translate="no">ollama pull huihui_ai/qwen3.5-abliterated:9b</code><button class="secondary-button" data-assistant-command type="button">Копировать команду</button><p>Чтобы хранить ИИ-модели на другом диске, задайте папку в переменной OLLAMA_MODELS и перезапустите Ollama перед загрузкой.</p><p>Модель помощника хранится в Ollama отдельно от моделей WebUI. Flow не добавляет фильтр текста; ограничения ответов зависят от выбранной модели.</p></details><p class="assistant-local-note">Локально · CPU · Модель выгружается после ответа</p></div></details></div><button class="assistant-new-chat" id="assistant-new-chat" type="button" title="Новый чат" aria-label="Новый чат"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M12 5H5v14h14v-7M15 4l5 5M10 14l2-5 7-7 5 5-7 7z"/></svg><span>Новый чат</span></button></header>
    <div id="assistant-messages" class="assistant-messages" role="log" aria-label="Диалог с помощником" aria-live="polite"></div>
    <div class="assistant-composer-area"><form id="assistant-form"><textarea id="assistant-description" rows="1" maxlength="8000" placeholder="Напишите сообщение…" aria-label="Сообщение" required></textarea><div class="assistant-composer-tools"><button class="assistant-tool" id="assistant-options" type="button" aria-label="Модель и параметры" title="Модель и параметры"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M4 7h16M4 17h16M8 4v6M16 14v6"/></svg></button><span id="assistant-edit-status" class="assistant-edit-status"></span><button id="assistant-generate" type="submit" disabled aria-label="Отправить" title="Отправить"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M12 19V5m-6 6 6-6 6 6"/></svg></button><button id="assistant-stop" type="button" hidden title="Остановить ответ" aria-label="Остановить ответ"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg></button></div></form><span id="assistant-status" role="status" aria-live="polite"></span><small class="assistant-chat-hint">Enter — отправить · Shift+Enter — новая строка</small></div>`;
  const model = required<HTMLSelectElement>(dialog, "#assistant-model");
  const family = required<HTMLSelectElement>(dialog, "#assistant-family");
  const action = required<HTMLSelectElement>(dialog, "#assistant-action");
  const description = required<HTMLTextAreaElement>(dialog, "#assistant-description");
  const generate = required<HTMLButtonElement>(dialog, "#assistant-generate");
  const stop = required<HTMLButtonElement>(dialog, "#assistant-stop");
  const refresh = required<HTMLButtonElement>(dialog, "#assistant-refresh");
  const status = required<HTMLElement>(dialog, "#assistant-status");
  const setup = required<HTMLDetailsElement>(dialog, ".assistant-setup");
  const messages = required<HTMLElement>(dialog, "#assistant-messages");
  const clear = required<HTMLButtonElement>(dialog, "#assistant-new-chat");
  const parameters = required<HTMLDetailsElement>(dialog, ".assistant-parameters");
  let history: PromptChatTurn[] = [];
  let basePrompt: PromptBase | null = null;
  let baseRevision = 0;
  let busy = false;
  let stopping = false;
  let activeRequest: { id: string; stopRequested: boolean } | null = null;
  let installing = false;
  let loading = false;
  let loaded = false;
  const update = (): void => {
    generate.hidden = busy; stop.hidden = !busy; stop.disabled = stopping;
    stop.setAttribute("aria-label", translate(stopping ? "Останавливаем ответ…" : "Остановить ответ"));
    generate.disabled = installing || busy || loading || !model.value || !description.value.trim();
    refresh.disabled = installing || busy || loading;
    model.disabled = family.disabled = action.disabled = busy;
    clear.disabled = busy;
    required<HTMLButtonElement>(dialog, "#assistant-source").disabled = busy;
    dialog.querySelectorAll<HTMLTextAreaElement>(".assistant-output textarea").forEach(field => { field.disabled = busy; });
    dialog.querySelectorAll<HTMLButtonElement>("[data-assistant-base]").forEach(button => { button.disabled = busy; });
    required<HTMLElement>(dialog, "#assistant-edit-status").textContent = basePrompt && (basePrompt.lockStyle || action.value === "chat" || action.value === "improve") ? translate("Бережная правка") : "";
    required<HTMLButtonElement>(dialog, "#assistant-install").disabled = busy;
    required<HTMLElement>(dialog, "#assistant-model-name").textContent = model.value || translate("Выберите модель");
    dialog.setAttribute("aria-busy", String(busy));
  };
  const copy = async (text: string): Promise<void> => {
    try { await api.copyPromptText(text); status.textContent = translate("Скопировано."); }
    catch (error) { status.textContent = message(error); }
  };
  const load = async (preferInstalled = false): Promise<void> => {
    if (installing || busy || loading) return;
    loading = true; update(); status.textContent = translate("Проверяем Ollama…");
    try {
      const names = await api.listPromptModels();
      let previous = model.value;
      try { previous ||= localStorage.getItem("flow.promptAssistant.model") ?? ""; } catch { /* Session choice remains usable. */ }
      model.replaceChildren(...names.map(name => { const option = document.createElement("option"); option.value = name; option.textContent = name; return option; }));
      if (preferInstalled && names.includes("huihui_ai/qwen3.5-abliterated:9b")) model.value = "huihui_ai/qwen3.5-abliterated:9b";
      else if (names.includes(previous) && !["huihui_ai/qwen3-abliterated:1.7b", "huihui_ai/qwen3-abliterated:8b"].includes(previous)) model.value = previous;
      else if (names.includes("huihui_ai/qwen3.5-abliterated:9b")) model.value = "huihui_ai/qwen3.5-abliterated:9b";
      else model.value = names[0] ?? "";
      try { if (model.value) localStorage.setItem("flow.promptAssistant.model", model.value); } catch { /* Session only. */ }
      loaded = true;
      setup.open = names.length === 0;

      status.textContent = translate(names.length ? "" : "Локальные модели не найдены. Откройте первоначальную настройку.");
    } catch (error) {
      model.replaceChildren(); loaded = false; setup.open = true; status.textContent = message(error);
    } finally { loading = false; update(); }
  };
  const addMessage = (role: "user" | "assistant" | "error", text?: string): HTMLElement => {
    const bubble = document.createElement("article");
    bubble.className = "assistant-message assistant-message-" + role;
    const author = document.createElement("strong"); author.className = "assistant-message-author";
    author.textContent = role === "user" ? translate("Вы") : "Flow";
    bubble.append(author);
    if (text) { const body = document.createElement("p"); body.textContent = text; body.setAttribute("translate", "no"); bubble.append(body); }
    messages.append(bubble);

    messages.scrollTop = messages.scrollHeight;
    return bubble;
  };
  const reset = (): void => {
    sourceEditor.reset(); history = []; basePrompt = null; baseRevision++; messages.replaceChildren(); description.value = "";
    const empty = document.createElement("div"); empty.className = "assistant-chat-empty";
    const heading = document.createElement("h2"); heading.textContent = translate("С чего начнём?");
    const intro = document.createElement("p"); intro.textContent = translate("Помогу превратить вашу идею в хороший промпт.");
    const suggestions = document.createElement("div"); suggestions.className = "assistant-suggestions";
    for (const text of ["Придумай промпт для портрета", "Помоги улучшить мой промпт", "Переведи промпт на английский"]) {
      const chip = document.createElement("button"); chip.type = "button"; chip.textContent = translate(text);
      chip.addEventListener("click", () => { description.value = translate(text); description.dispatchEvent(new Event("input")); description.focus(); });
      suggestions.append(chip);
    }
    empty.append(heading, intro, suggestions);
    messages.append(empty); update();
  };
  const context = (): PromptChatTurn[] => {
    const turns: PromptChatTurn[] = []; let length = 0;
    for (const turn of history.slice(-6).reverse()) {
      const content = Array.from(turn.content).slice(0, 4000).join("");
      if (length + content.length > Math.min(8000, 12000 - Array.from(description.value.trim()).length)) break;
      turns.unshift({ role: turn.role, content }); length += content.length;
    }
    return turns;
  };
  const render = (output: PromptAssistantResult): void => {
    const bubble = addMessage("assistant", output.reply);
    const turn: PromptChatTurn = { role: "assistant", content: "" };
    history.push(turn); history = history.slice(-6);
    const positive = document.createElement("textarea"); positive.className = "assistant-positive";
    const negative = document.createElement("textarea"); negative.className = "assistant-negative";
    positive.value = output.prompt; negative.value = output.negative;
    let revision = output.prompt ? ++baseRevision : 0;
    const sync = (): void => { if (revision && revision === baseRevision) basePrompt = { ...(basePrompt?.lockStyle ? {lockStyle:true} : {}), prompt: positive.value, negative: negative.value }; turn.content = [output.reply ?? "", "Prompt: " + positive.value, "Negative prompt: " + negative.value, ...output.variants].join("\n"); };
    sync();
    if (output.prompt) {
      const fields = document.createElement("div"); fields.className = "assistant-output";
      for (const [name, field] of [["Промпт",positive],["Negative prompt",negative]] as const) {
        const section = document.createElement(name === "Negative prompt" ? "details" : "section");
        section.className = "assistant-prompt-section";
        const heading = document.createElement(name === "Negative prompt" ? "summary" : "h3");
        heading.textContent = translate(name);
        const preview = document.createElement("p"); preview.textContent = field.value; preview.setAttribute("translate", "no");
        field.rows = 4; field.hidden = true; field.setAttribute("translate", "no"); field.setAttribute("aria-label", translate(name));
        field.addEventListener("input", () => { preview.textContent = field.value; sync(); });
        const actions = document.createElement("div"); actions.className = "assistant-answer-actions";
        const button = document.createElement("button"); button.type = "button";
        button.textContent = translate("Копировать");
        button.setAttribute("aria-label", translate(name === "Промпт" ? "Копировать промпт" : "Копировать negative prompt"));
        button.addEventListener("click", () => void copy(field.value));
        const edit = document.createElement("button"); edit.type = "button"; edit.textContent = translate("Редактировать");
        edit.setAttribute("aria-expanded", "false");
        edit.addEventListener("click", () => { field.hidden = !field.hidden; preview.hidden = !field.hidden; edit.setAttribute("aria-expanded", String(!field.hidden)); if (!field.hidden) field.focus(); });
        actions.append(button, edit);
        if (name === "Промпт") {
          const use = document.createElement("button"); use.type = "button"; use.dataset.assistantBase = "";
          use.textContent = translate("Взять за основу");
          use.addEventListener("click", () => {
            if (busy || !positive.value.trim()) return;
            revision = ++baseRevision; basePrompt = { ...(basePrompt?.lockStyle ? {lockStyle:true} : {}), prompt: positive.value, negative: negative.value };
            action.value = "chat"; status.textContent = translate("Промпт выбран основой. Опишите только нужное изменение."); update(); description.focus();
          });
          actions.append(use);
        }
        section.append(heading, preview, field, actions); fields.append(section);
      }
      bubble.append(fields);
    }
    output.variants.forEach((text,index) => {
      const card = document.createElement("article"); card.className = "assistant-variant";
      const title = document.createElement("strong"); title.textContent = translate("Вариант") + " " + (index+1);
      const body = document.createElement("p"); body.textContent = text; body.setAttribute("translate", "no");
      const button = document.createElement("button"); button.type = "button"; button.className = "secondary-button"; button.textContent = translate("Копировать промпт");
      button.addEventListener("click", () => void copy(text)); card.append(title,body,button); bubble.append(card);
    });
    messages.scrollTop = messages.scrollHeight;
  };
  required<HTMLFormElement>(dialog, "#assistant-form").addEventListener("submit", async event => {
    event.preventDefault();
    if (installing || busy || loading || !model.value || !description.value.trim()) return;
    if (sourceEditor.capture(description.value)) return;
    const request: PromptAssistantRequest = { requestId: crypto.randomUUID(), model: model.value, description: description.value.trim(), action: action.value as PromptAssistantRequest["action"], family: family.value as PromptAssistantRequest["family"], history: context(), ...(basePrompt ? { basePrompt: { ...basePrompt } } : {}) };
    messages.querySelector(".assistant-chat-empty")?.remove();
    addMessage("user", request.description);
    description.value = ""; description.style.height = ""; parameters.open = false;
    const pending = addMessage("assistant"); pending.classList.add("assistant-pending");
    pending.setAttribute("aria-label", translate("Готовим ответ…"));
    const dots = document.createElement("span"); dots.textContent = "•••"; dots.setAttribute("aria-hidden", "true"); pending.append(dots);
    const operation = { id: request.requestId, stopRequested: false }; activeRequest = operation;
    const cancelled = (): void => {
      pending.classList.remove("assistant-pending"); pending.setAttribute("aria-label", translate("Генерация промпта остановлена."));
      dots.remove(); const note = document.createElement("p"); note.textContent = translate("Генерация промпта остановлена."); pending.append(note);
      status.textContent = note.textContent; if (!description.value) { description.value = request.description; description.dispatchEvent(new Event("input")); }
    };
    busy = true; update();
    status.textContent = translate("Готовим ответ на CPU… Можно переключиться на другую вкладку.");
    try {
      const output = await api.assistPrompt(request);
      if (operation.stopRequested) { cancelled(); } else {
        history.push({ role: "user", content: request.description });
        pending.remove(); render(output);
        status.textContent = translate(output.prompt ? "Промпт готов. Его можно отредактировать перед копированием." : "Ответ готов.");
      }
    } catch (error) {
      if (operation.stopRequested || message(error) === "FLOW_PROMPT_CANCELLED") cancelled();
      else { pending.remove(); status.textContent = ""; addMessage("error", message(error)); if (!description.value) description.value = request.description; }
    } finally { activeRequest = null; stopping = false; busy = false; update(); }
  });
  stop.addEventListener("click", () => {
    const operation = activeRequest;
    if (!operation || stopping) return;
    operation.stopRequested = true; stopping = true; update(); status.textContent = translate("Останавливаем ответ…");
    void api.cancelPrompt(operation.id).catch(error => {
      if (activeRequest === operation) { operation.stopRequested = false; status.textContent = translate("Не удалось остановить ответ: ") + message(error); }
    }).finally(() => { if (activeRequest === operation) { stopping = operation.stopRequested; update(); } });
  });
  action.addEventListener("change", update);
  refresh.addEventListener("click", () => void load());
  description.addEventListener("input", () => { description.style.height = "auto"; description.style.height = Math.min(description.scrollHeight, 160) + "px"; update(); });
  required<HTMLButtonElement>(dialog, "#assistant-options").addEventListener("click", () => { parameters.open = !parameters.open; });
  dialog.addEventListener("click", event => { if (event.target instanceof Node && !parameters.contains(event.target) && !required<HTMLElement>(dialog, "#assistant-options").contains(event.target)) parameters.open = false; });
  dialog.addEventListener("keydown", event => { if (event.key === "Escape") parameters.open = false; });
  model.addEventListener("change", () => {
    try { localStorage.setItem("flow.promptAssistant.model", model.value); } catch { /* Session only. */ }
    update();
  });

  required<HTMLButtonElement>(dialog, "[data-assistant-command]").addEventListener("click", () => void copy("ollama pull huihui_ai/qwen3.5-abliterated:9b"));
  clear.addEventListener("click", () => { if (!busy) { reset(); status.textContent = translate("Новый чат начат."); description.focus(); } });
  description.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault(); required<HTMLFormElement>(dialog,"#assistant-form").requestSubmit();
    }
  });
  const sourceEditor = initializePromptSource(dialog, api, () => basePrompt, (base, captured) => {
    baseRevision++; basePrompt = {...base}; history = []; action.value = "chat";
    if (captured) { description.value = ""; description.dispatchEvent(new Event("input")); }
    status.textContent = translate("Исходник сохранён без изменений. Теперь опишите только правку позы или фона.");
    update(); description.focus();
  });
  initializeOllamaSetup(dialog, api, value => { installing = value; update(); }, async () => { loaded = false; await load(true); });
  reset();
  return { open(): void {
    if (!loaded && !busy && !installing) void load();
    messages.scrollTop = messages.scrollHeight;
    if (!busy) description.focus();
  } };
}
