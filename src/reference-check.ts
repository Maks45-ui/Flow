import type { FlowAPI, ReferenceReport } from "./types";
import { translate } from "./i18n";
import "./reference-check.css";

function element<T extends HTMLElement>(root: ParentNode, selector: string): T {
  const value=root.querySelector<T>(selector);
  if (!value) throw new Error(`Missing reference control ${selector}`);
  return value;
}
const errorText=(error:unknown):string=>error instanceof Error?error.message:String(error);
export function initializeReferenceCheck(api: FlowAPI): void {
  const modal=document.createElement("dialog"); modal.className="reference-check-dialog";
  modal.setAttribute("aria-labelledby","reference-check-title");
  modal.innerHTML=`<header><div><h2 id="reference-check-title">Проверка перед генерацией</h2><p>Сравните образец с WebUI или PNG своей генерации.</p></div><form method="dialog"><button type="submit" class="icon-button" aria-label="Закрыть">×</button></form></header>
    <div class="reference-check-tools"><button class="secondary-button" data-reference-pick type="button">Выбрать образец PNG</button><button class="secondary-button" data-reference-result type="button" disabled>Сравнить с моей генерацией</button><button class="secondary-button" data-reference-live type="button" disabled>Проверить WebUI</button></div>
    <p data-reference-source translate="no"></p><p data-reference-comparison translate="no"></p><p data-reference-status role="status"></p><div data-reference-notices></div>
    <div class="reference-check-scroll"><table><thead><tr><th>Параметр / ресурс</th><th>В образце</th><th>Сейчас / в генерации</th><th>Результат</th></tr></thead><tbody></tbody></table></div>
    <p class="reference-check-note">Проверка не меняет настройки. Неизвестные значения не заменяются предположениями. Генерация из внешнего WebUI этой проверкой не блокируется.</p>`;
  document.body.append(modal);
  const pick=element<HTMLButtonElement>(modal,"[data-reference-pick]");
  const result=element<HTMLButtonElement>(modal,"[data-reference-result]");
  const live=element<HTMLButtonElement>(modal,"[data-reference-live]");
  const status=element<HTMLElement>(modal,"[data-reference-status]");
  let source:string|null=null, busy=false;
  const controls=():void=>{pick.disabled=busy;result.disabled=live.disabled=busy||!source;modal.setAttribute("aria-busy",String(busy));};
  const render=(report:ReferenceReport):void=>{
    element<HTMLElement>(modal,"[data-reference-source]").textContent=report.source;
    element<HTMLElement>(modal,"[data-reference-comparison]").textContent=translate("Сравнение:")+" "+report.comparison;
    const rows=element<HTMLElement>(modal,"tbody"); rows.replaceChildren();
    const labels={match:"Совпадает",different:"Отличается",missing:"Не найден",unknown:"Неизвестно"} as const;
    for (const item of report.rows) {
      const row=document.createElement("tr"); row.dataset.status=item.status;
      for (const [index,text] of [item.label,item.expected,item.current,translate(labels[item.status])].entries()) {
        const cell=document.createElement("td");cell.textContent=text;
        if(index<3)cell.setAttribute("translate","no");
        if(index===3 && item.note){const note=document.createElement("small");note.textContent=translate(item.note);cell.append(note);}
        row.append(cell);
      }
      rows.append(row);
    }
    const notices=element<HTMLElement>(modal,"[data-reference-notices]");notices.replaceChildren();
    for(const text of report.notices){const p=document.createElement("p");p.textContent=translate(text);notices.append(p);}
    const count=report.rows.filter(row=>row.status==="different"||row.status==="missing").length;
    status.textContent=translate(count?"Есть расхождения. Проверьте отмеченные строки.":"Подтверждённых расхождений нет. Обратите внимание на неизвестные параметры.");
  };
  const check=async(generatedPath?:string):Promise<void>=>{
    if(busy||!source)return;busy=true;controls();status.textContent=translate("Проверяем параметры и ресурсы…");
    element<HTMLElement>(modal,"tbody").replaceChildren();element<HTMLElement>(modal,"[data-reference-notices]").replaceChildren();
    try{render(await api.checkGenerationReference(source,generatedPath));}catch(error){status.textContent=errorText(error);}
    finally{busy=false;controls();}
  };
  const choose=async(comparison:boolean):Promise<void>=>{
    if(busy)return;busy=true;controls();let path:string|null=null;
    try{path=await api.browseReferencePng();}catch(error){status.textContent=errorText(error);}
    finally{busy=false;controls();}
    if(!path)return;
    if(!comparison){source=path;element<HTMLElement>(modal,"[data-reference-source]").textContent=path;element<HTMLElement>(modal,"[data-reference-comparison]").textContent="";}
    await check(comparison?path:undefined);
  };
  pick.addEventListener("click",()=>void choose(false));result.addEventListener("click",()=>void choose(true));live.addEventListener("click",()=>void check());
  const open=(path?:string):void=>{if(!modal.open)modal.showModal();if(busy)return;if(path){source=path;void check();}else if(!source)void choose(false);};
  element<HTMLButtonElement>(document,"#check-generation-reference").addEventListener("click",()=>open());
  const actions=document.querySelector(".inspector-actions");
  if(actions){const button=document.createElement("button");button.className="secondary-button";button.type="button";button.textContent=translate("Проверить параметры");
    button.addEventListener("click",()=>{const path=document.querySelector("#inspector-file-path")?.textContent?.trim();open(path&&/\.png$/i.test(path)?path:undefined);});actions.append(button);}
}
