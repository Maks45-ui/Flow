import type { FlowAPI, PromptBase } from "./types";
import { translate } from "./i18n";

export function initializePromptSource(root: HTMLElement, api: FlowAPI, current: () => PromptBase | null, use: (base: PromptBase, captured: boolean) => void): { capture(text: string): boolean; reset(): void } {
  const button=document.createElement("button");button.type="button";button.className="assistant-tool";button.id="assistant-source";button.textContent=translate("Исходник");
  root.querySelector(".assistant-composer-tools")?.prepend(button);
  const dialog=document.createElement("dialog");dialog.className="assistant-source-dialog";dialog.setAttribute("aria-labelledby","assistant-source-title");
  dialog.innerHTML=`<form method="dialog" class="assistant-source-heading"><h2 id="assistant-source-title">Исходный промпт</h2><button type="submit" aria-label="Закрыть">×</button></form>
    <p>Вставьте исходник целиком, включая авторов, стиль и LoRA. Инструкцию, что изменить, отправьте отдельным сообщением после сохранения.</p>
    <label>Промпт<textarea data-source-positive rows="8" maxlength="16000" translate="no"></textarea></label>
    <label>Negative prompt<textarea data-source-negative rows="3" maxlength="8000" translate="no"></textarea></label>
    <p data-source-status role="status"></p><div class="assistant-source-actions"><button type="button" class="secondary-button" data-source-copy>Копировать исходник</button><button type="button" class="secondary-button" data-source-restore>Восстановить исходник</button><button type="button" class="primary-button" data-source-use>Сохранить без переписывания</button></div>`;
  document.body.append(dialog);
  const positive=dialog.querySelector<HTMLTextAreaElement>("[data-source-positive]")!;
  const negative=dialog.querySelector<HTMLTextAreaElement>("[data-source-negative]")!;
  const status=dialog.querySelector<HTMLElement>("[data-source-status]")!;
  let original:PromptBase|null=null,captured=false;
  const open=(value:PromptBase,fromMessage:boolean):void=>{positive.value=value.prompt;negative.value=value.negative;captured=fromMessage;status.textContent="";if(!dialog.open)dialog.showModal();};
  const allowed=():boolean=>root.getAttribute("aria-busy")!=="true";
  button.addEventListener("click",()=>{if(allowed())open(original??current()??{prompt:"",negative:""},false);});
  dialog.querySelector("[data-source-use]")?.addEventListener("click",()=>{
    const base={prompt:positive.value.trim(),negative:negative.value.trim(),lockStyle:true};
    if(!base.prompt || new TextEncoder().encode(base.prompt).length>16000 || new TextEncoder().encode(base.negative).length>8000){status.textContent=translate("Исходный промпт пустой или слишком большой.");return;}
    if(!allowed())return;
    original={...base};use({...base},captured);dialog.close();
  });
  dialog.querySelector("[data-source-copy]")?.addEventListener("click",()=>{const base=original??current();if(base)void api.copyPromptText(base.prompt).then(()=>{status.textContent=translate("Скопировано.");}).catch(error=>{status.textContent=String(error);});});
  dialog.querySelector("[data-source-restore]")?.addEventListener("click",()=>{if(original&&allowed()){use({...original},false);dialog.close();}});
  return {
    capture(text:string):boolean {
      // A pasted tag prompt must never be silently treated as a request to rewrite it.
      if(text.split(',').length<4 || !/(\bby\s+[a-z]|<lora:|masterpiece|high quality)/i.test(text))return false;
      const settings=text.search(/\nSteps:\s/);const body=settings>=0?text.slice(0,settings):text;
      const split=body.search(/\nNegative prompt:\s*/i);
      open({prompt:(split<0?body:body.slice(0,split)).trim(),negative:split<0?"":body.slice(split).replace(/^\nNegative prompt:\s*/i,"").trim()},true);
      return true;
    },
    reset():void{original=null;}
  };
}
