import type { FlowAPI, PromptAssistantResult, PromptAssistantRequest, PromptChatTurn } from "./types";
import { translate } from "./i18n";
import "./prompt-assistant.css";

function required<T extends HTMLElement>(root: ParentNode, selector: string): T {
  const element = root.querySelector<T>(selector);
  if (!element) throw new Error(`Missing prompt assistant control: ${selector}`);
  return element;
}
function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }

export function initializePromptAssistant(api: FlowAPI): { open(): void } {
  const dialog = required<HTMLElement>(document, "#prompt-assistant-workspace");
  dialog.innerHTML = `<div class="modal-header"><div><span class="eyebrow">LOCAL AI · CPU</span><h2 id="prompt-assistant-title">Помощник промптов</h2></div><button class="secondary-button" id="assistant-new-chat" type="button">Новый чат</button></div>
    <p>Опишите идею на русском — получите промпт на английском. Вычисления выполняются локально на CPU через Ollama.</p>
    <details class="assistant-parameters"><summary>Модель и параметры · CPU</summary><div class="assistant-controls"><label>Локальная ИИ-модель<select id="assistant-model" required translate="no"></select></label><button class="secondary-button" id="assistant-refresh" type="button">Обновить модели</button><label>Семейство изображений<select id="assistant-family"><option value="sd15">SD 1.5</option><option value="sdxl" selected>SDXL</option><option value="illustrious">Illustrious</option></select></label><label>Действие<select id="assistant-action"><option value="chat" selected>Диалог</option><option value="improve">Улучшить промпт</option><option value="translate">Перевести на английский</option><option value="variants">Создать 3 варианта</option></select></label></div><details class="assistant-setup"><summary>Первоначальная настройка</summary><p>Установите и запустите Ollama. Загрузите локальную модель, затем обновите список.</p><button class="secondary-button" data-assistant-setup type="button">Скачать Ollama</button><p>Небольшая модель с минимумом ограничений:</p><code translate="no">ollama pull huihui_ai/qwen3-abliterated:1.7b</code><button class="secondary-button" data-assistant-command type="button">Копировать команду</button><p>Чтобы хранить ИИ-модели на другом диске, задайте папку в переменной OLLAMA_MODELS и перезапустите Ollama перед загрузкой.</p><p>Модель помощника хранится в Ollama отдельно от моделей WebUI. Flow не добавляет фильтр текста; ограничения ответов зависят от выбранной модели.</p></details>
    </details><div id="assistant-messages" class="assistant-messages" role="log" aria-label="Диалог с помощником" aria-live="polite"></div><form id="assistant-form"><label class="assistant-description">Сообщение<textarea id="assistant-description" rows="2" maxlength="8000" placeholder="Опишите персонажа, окружение, стиль и настроение…" required></textarea></label><div class="assistant-submit"><span id="assistant-status" role="status" aria-live="polite"></span><button class="primary-button" id="assistant-generate" type="submit" disabled>Отправить</button></div><small class="assistant-chat-hint">Enter — отправить, Shift+Enter — новая строка. История хранится только в текущем сеансе.</small></form>`;
  const model = required<HTMLSelectElement>(dialog, "#assistant-model");
  const family = required<HTMLSelectElement>(dialog, "#assistant-family");
  const action = required<HTMLSelectElement>(dialog, "#assistant-action");
  const description = required<HTMLTextAreaElement>(dialog, "#assistant-description");
  const generate = required<HTMLButtonElement>(dialog, "#assistant-generate");
  const refresh = required<HTMLButtonElement>(dialog, "#assistant-refresh");
  const status = required<HTMLElement>(dialog, "#assistant-status");
  const setup = required<HTMLDetailsElement>(dialog, ".assistant-setup");
  const messages = required<HTMLElement>(dialog, "#assistant-messages");
  const clear = required<HTMLButtonElement>(dialog, "#assistant-new-chat");
  const parameters = required<HTMLDetailsElement>(dialog, ".assistant-parameters");
  let history: PromptChatTurn[] = [];
  let busy = false;
  let loading = false;
  let loaded = false;
  const update = (): void => {
    generate.disabled = busy || loading || !model.value || !description.value.trim();
    refresh.disabled = busy || loading;
    model.disabled = family.disabled = action.disabled = description.disabled = busy;
    clear.disabled = busy;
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
      if (!names.length) parameters.open = true;
      status.textContent = translate(names.length ? "Готово. Модель работает на CPU и выгружается после ответа." : "Локальные модели не найдены. Откройте первоначальную настройку.");
    } catch (error) {
      model.replaceChildren(); loaded = false; setup.open = true; parameters.open = true; status.textContent = message(error);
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
    while (messages.childElementCount > 40) messages.firstElementChild?.remove();
    messages.scrollTop = messages.scrollHeight;
    return bubble;
  };
  const reset = (): void => {
    history = []; messages.replaceChildren(); description.value = "";
    const empty = document.createElement("p"); empty.className = "assistant-chat-empty";
    empty.textContent = translate("Опишите идею или задайте вопрос о промптах. Можно уточнять предыдущие ответы.");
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
    const sync = (): void => { turn.content = [output.reply ?? "", "Prompt: " + positive.value, "Negative prompt: " + negative.value, ...output.variants].join("\n"); };
    sync();
    if (output.prompt) {
      const fields = document.createElement("div"); fields.className = "assistant-output";
      for (const [name, field] of [["Промпт",positive],["Negative prompt",negative]] as const) {
        const label = document.createElement("label"); label.append(document.createTextNode(translate(name)));
        field.rows = 3; field.setAttribute("translate", "no"); field.addEventListener("input", sync);
        const button = document.createElement("button"); button.type = "button"; button.className = "secondary-button";
        button.textContent = translate(name === "Промпт" ? "Копировать промпт" : "Копировать negative prompt");
        button.addEventListener("click", () => void copy(field.value)); label.append(field,button); fields.append(label);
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
    if (busy || loading || !model.value || !description.value.trim()) return;
    const request: PromptAssistantRequest = { model: model.value, description: description.value.trim(), action: action.value as PromptAssistantRequest["action"], family: family.value as PromptAssistantRequest["family"], history: context() };
    messages.querySelector(".assistant-chat-empty")?.remove();
    addMessage("user", request.description);
    description.value = "";
    busy = true; update();
    status.textContent = translate("Готовим ответ на CPU… Можно переключиться на другую вкладку.");
    try {
      const output = await api.assistPrompt(request);
      history.push({ role: "user", content: request.description });
      render(output);
      status.textContent = translate(output.prompt ? "Промпт готов. Его можно отредактировать перед копированием." : "Ответ готов.");
    } catch (error) { status.textContent = message(error); addMessage("error", message(error)); description.value = request.description; }
    finally { busy = false; update(); }
  });
  refresh.addEventListener("click", () => void load());
  description.addEventListener("input", update);
  model.addEventListener("change", () => {
    try { localStorage.setItem("flow.promptAssistant.model", model.value); } catch { /* Session only. */ }
    update();
  });
  required<HTMLButtonElement>(dialog, "[data-assistant-setup]").addEventListener("click", () => { void api.openPromptSetup().catch(error => { status.textContent = message(error); }); });
  required<HTMLButtonElement>(dialog, "[data-assistant-command]").addEventListener("click", () => void copy("ollama pull huihui_ai/qwen3-abliterated:1.7b"));
  clear.addEventListener("click", () => { if (!busy) { reset(); status.textContent = translate("Новый чат начат."); description.focus(); } });
  description.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault(); required<HTMLFormElement>(dialog,"#assistant-form").requestSubmit();
    }
  });
  reset();
  return { open(): void {
    if (!loaded && !busy) void load();
    messages.scrollTop = messages.scrollHeight;
    if (!busy) description.focus();
  } };
}
