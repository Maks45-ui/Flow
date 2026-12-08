import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { Window } from 'happy-dom';
const flush = () => new Promise(resolve => setTimeout(resolve,20));

async function setup(overrides = {}) {
  const window = new Window({url:'http://localhost'});
  for (const key of ['window','document','localStorage','Text','Element','Node','NodeFilter','MutationObserver','CustomEvent']) globalThis[key] = key === 'window' ? window : window[key];
  document.write(readFileSync(new URL('../index.html',import.meta.url),'utf8').replace(/<script[^>]*>[\s\S]*?<\/script>/g,''));
  localStorage.setItem('flow.language','ru');
  const copied = [], requests = [];
  const api = {
    listPromptModels: async () => ['local:small'],
    getOllamaInstallStatus:async()=>({running:false,stage:"",completed:0,total:0,directory:"",error:null}),
    assistPrompt: async request => { requests.push(request); return {reply:'Готово',prompt:'<b>forest</b>',negative:'blur',variants:['forest in sunlight','forest at night','foggy forest']}; },
    copyPromptText: async text => copied.push(text), openPromptSetup: async () => {}, ...overrides
  };
  const ollamaSource = readFileSync(new URL('../src/ollama-setup.ts',import.meta.url),'utf8')
    .replace('import "./ollama-setup.css";','')
    .replace('from "./i18n"',`from "${new URL('../src/i18n.ts',import.meta.url).href}"`);
  const ollamaCompiled = ts.transpileModule(ollamaSource,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
  const ollamaUrl = `data:text/javascript;base64,${Buffer.from(ollamaCompiled).toString('base64')}#${Math.random()}`;
  const sourceEditorText = readFileSync(new URL('../src/prompt-source.ts',import.meta.url),'utf8').replace('from "./i18n"',`from "${new URL('../src/i18n.ts',import.meta.url).href}"`);
  const sourceEditorCode = ts.transpileModule(sourceEditorText,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
  const sourceEditorUrl = `data:text/javascript;base64,${Buffer.from(sourceEditorCode).toString('base64')}#${Math.random()}`;
  const source = readFileSync(new URL('../src/prompt-assistant.ts',import.meta.url),'utf8')
    .replace('from "./prompt-source"','from "'+sourceEditorUrl+'"')
    .replace('from "./ollama-setup"',`from "${ollamaUrl}"`)
    .replace('import "./prompt-assistant.css";','')
    .replace('from "./i18n"',`from "${new URL('../src/i18n.ts',import.meta.url).href}"`);
  const compiled = ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
  const {initializePromptAssistant} = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}#${Math.random()}`);
  const controller = initializePromptAssistant(api);
  controller.open(); await flush();
  const root = document.getElementById('prompt-assistant-workspace');
  const submit = async text => {
    const description = root.querySelector('#assistant-description'); description.value = text;
    description.dispatchEvent(new window.Event('input'));
    root.querySelector('#assistant-form').dispatchEvent(new window.Event('submit',{cancelable:true}));
    await flush();
  };
  return {window,copied,requests,root,controller,submit};
}

test('assistant is below model management and copies editable results safely',async()=>{
  const {window,copied,requests,root,submit} = await setup();
  assert.equal(document.querySelector('[data-page="manage-models"]').nextElementSibling.dataset.page,'prompt-assistant');
  assert.equal(document.querySelector('#prompt-assistant-dialog'),null);
  root.querySelector('#assistant-action').value = 'variants';
  root.querySelector('#assistant-family').value = 'illustrious';
  await submit('Лес в тумане');
  assert.match(requests[0].requestId,/^[a-f0-9-]{36}$/);
  assert.deepEqual(requests,[{requestId:requests[0].requestId,model:'local:small',description:'Лес в тумане',action:'variants',family:'illustrious',history:[]}]);
  assert.equal(root.querySelector('.assistant-positive').value,'<b>forest</b>');
  assert.equal(root.querySelector('b'),null);
  assert.equal(root.querySelectorAll('.assistant-variant').length,3);
  root.querySelector('.assistant-positive').value = 'edited forest';
  root.querySelector('.assistant-positive').dispatchEvent(new window.Event('input'));
  root.querySelector('.assistant-output button').click(); await flush();
  assert.deepEqual(copied,['edited forest']);
  await window.happyDOM.close();
});

test('offline chat offers setup without blocking navigation',async()=>{
  const {window,root,requests} = await setup({listPromptModels:async()=>{throw new Error('Ollama offline');}});
  assert.equal(root.querySelector('.assistant-setup').open,true);
  assert.equal(root.querySelector('.assistant-parameters').open,false);
  assert.equal(root.querySelector('#assistant-generate').disabled,true);
  assert.match(root.querySelector('#assistant-status').textContent,/offline/);
  assert.equal(document.querySelector('dialog[open]'),null);
  assert.equal(requests.length,0);
  await window.happyDOM.close();
});

test('switching sections preserves the pending request and prevents duplicate tasks',async()=>{
  let finish, calls = 0;
  const {window,root,controller} = await setup({assistPrompt:()=>{calls++; return new Promise(resolve=>{finish=resolve;});}});
  const description = root.querySelector('#assistant-description');
  description.value = 'forest'; description.dispatchEvent(new window.Event('input'));
  const form = root.querySelector('#assistant-form');
  form.dispatchEvent(new window.Event('submit',{cancelable:true}));
  form.dispatchEvent(new window.Event('submit',{cancelable:true}));
  assert.equal(calls,1);
  assert.equal(root.querySelector('#assistant-new-chat').disabled,true);
  document.body.dataset.page = 'gallery';
  controller.open();
  finish({reply:'Done',prompt:'forest',negative:'blur',variants:[]}); await flush();
  assert.equal(root.querySelectorAll('.assistant-message').length,2);
  assert.equal(root.querySelector('.assistant-positive').value,'forest');
  assert.equal(root.querySelector('#assistant-new-chat').disabled,false);
  await window.happyDOM.close();
});

test('follow-ups include previous turns and new chat clears context',async()=>{
  const {window,root,requests,submit} = await setup();
  await submit('Лес');
  await submit('Сделай ночью');
  assert.equal(requests[1].history.length,2);
  assert.deepEqual(requests[1].history[0],{role:'user',content:'Лес'});
  assert.equal(requests[1].history[1].role,'assistant');
  assert.match(requests[1].history[1].content,/forest/);
  assert.equal(root.querySelectorAll('.assistant-message').length,4);
  root.querySelector('#assistant-new-chat').click();
  await submit('Новая идея');
  assert.deepEqual(requests[2].history,[]);
  assert.equal(root.querySelectorAll('.assistant-message').length,2);
  await window.happyDOM.close();
});

test('chat displays questions and explanations without requiring a generated prompt',async()=>{
  const {window,root,submit} = await setup({assistPrompt:async()=>({reply:'Какой стиль вы хотите?',prompt:'',negative:'',variants:[]})});
  await submit('Помоги выбрать стиль');
  assert.match(root.querySelector('.assistant-message-assistant').textContent,/Какой стиль/);
  assert.equal(root.querySelector('.assistant-positive'),null);
  await window.happyDOM.close();
});

test('chat context keeps complete Unicode characters at its size boundary',async()=>{
  const {window,requests,submit} = await setup();
  const text = 'x'.repeat(3999) + '🌙';
  await submit(text);
  await submit('Продолжи');
  assert.equal(requests[1].history[0].content,text);
  assert.equal(Array.from(requests[1].history[0].content).length,4000);
  await window.happyDOM.close();
});

test('chat keeps drafts while waiting and closes the settings popover with Escape',async()=>{
  let finish;
  const {window,root,submit} = await setup({assistPrompt:()=>new Promise(resolve=>{finish=resolve;})});
  const parameters=root.querySelector('.assistant-parameters');
  root.querySelector('#assistant-options').click();
  assert.equal(parameters.open,true);
  root.dispatchEvent(new window.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
  assert.equal(parameters.open,false);
  root.querySelector('.assistant-suggestions button').click();
  assert.ok(root.querySelector('#assistant-description').value.length>0);
  await submit('First');
  const input=root.querySelector('#assistant-description');
  assert.equal(input.disabled,false);
  assert.ok(root.querySelector('.assistant-pending'));
  input.value='My next message';
  finish({reply:'Answer',prompt:'',negative:'',variants:[]}); await flush();
  assert.equal(input.value,'My next message');
  assert.equal(root.querySelector('.assistant-pending'),null);
  await window.happyDOM.close();
});
test('prompt is readable by default and editing is optional',async()=>{
  const {window,root,submit}=await setup();
  await submit('Forest');
  const field=root.querySelector('.assistant-positive');
  assert.equal(field.hidden,true);
  root.querySelector('.assistant-answer-actions button:nth-child(2)').click();
  assert.equal(field.hidden,false);
  assert.equal(root.querySelector('.assistant-prompt-section p').hidden,true);
  await window.happyDOM.close();
});

test('Ollama installs to the selected drive, prevents duplicate starts and refreshes models',async()=>{
  let finish, installs = [], cancelled = 0;
  const {window,root} = await setup({
    browseInstallationDirectory:async()=> 'D:\\AI tools',
    installOllama:path=>{ installs.push(path); return new Promise(resolve=>{finish=resolve;}); },
    getOllamaInstallStatus:async()=>({running:true,stage:'Скачивание Ollama',completed:50,total:100,directory:'D:\\AI tools\\Flow-Ollama',error:null}),
    cancelOllamaInstall:async()=>{cancelled++;}
  });
  root.querySelector('#assistant-install').click();
  const modal=document.querySelector('.assistant-install-dialog');
  assert.equal(modal.open,true);
  assert.equal(modal.querySelector('#ollama-start').disabled,false);
  modal.querySelector('#ollama-browse').click(); await flush();
  assert.match(modal.querySelector('.assistant-install-location').textContent,/D:.*AI tools.*Flow-Ollama/);
  modal.querySelector('#ollama-start').click();
  modal.querySelector('#ollama-start').click();
  assert.deepEqual(installs,['D:\\AI tools']);
  assert.equal(root.querySelector('#assistant-refresh').disabled,true);
  assert.equal(modal.querySelector('#ollama-browse').disabled,true);
  modal.close(); root.querySelector('#assistant-install').click();
  assert.equal(modal.open,true);
  await new Promise(resolve=>setTimeout(resolve,760));
  assert.equal(modal.querySelector('progress').value,50);
  modal.querySelector('#ollama-cancel').click(); await flush(); assert.equal(cancelled,1);
  finish(); await flush();
  assert.equal(modal.open,false);
  assert.equal(root.querySelector('#assistant-model').value,'local:small');
  assert.equal(root.querySelector('#assistant-refresh').disabled,false);
  assert.equal(localStorage.getItem('flow.ollama.directory'),'D:\\AI tools');
  await window.happyDOM.close();
});

test('cancelling folder selection downloads nothing; installation failures allow retry',async()=>{
  let choice=null, calls=0;
  const {window,root}=await setup({
    browseInstallationDirectory:async()=>choice,
    installOllama:async()=>{calls++;throw new Error('Not enough disk space');}
  });
  root.querySelector('#assistant-install').click();
  const modal=document.querySelector('.assistant-install-dialog');
  modal.querySelector('#ollama-browse').click(); await flush();
  assert.equal(modal.querySelector('#ollama-start').disabled,true); assert.equal(calls,0);
  choice='E:\\Models'; modal.querySelector('#ollama-browse').click(); await flush();
  modal.querySelector('#ollama-start').click(); await flush();
  assert.match(modal.querySelector('#ollama-install-status').textContent,/disk space/);
  assert.equal(modal.querySelector('#ollama-start').disabled,false);
  assert.equal(modal.querySelector('#ollama-browse').disabled,false);
  assert.equal(modal.open,true); assert.equal(calls,1);
  await window.happyDOM.close();
});

test('follow-up edits send the full manually edited base even after a discussion-only answer',async()=>{
  const calls=[];
  const original='Alice, watercolor, '+ 'detailed texture, '.repeat(260) + 'front view';
  const {window,root,submit}=await setup({assistPrompt:async request=>{
    calls.push(request);
    return calls.length===1 ? {reply:'Готово',prompt:original,negative:'bad anatomy',variants:[]} : {reply:'Какой ракурс нужен?',prompt:'',negative:'',variants:[]};
  }});
  await submit('Создай персонажа');
  const positive=root.querySelector('.assistant-positive');
  positive.value=original.replace('Alice','My character'); positive.dispatchEvent(new window.Event('input'));
  const negative=root.querySelector('.assistant-negative');
  negative.value='bad anatomy, blur'; negative.dispatchEvent(new window.Event('input'));
  await submit('Поменяй положение камеры');
  assert.deepEqual(calls[1].basePrompt,{prompt:positive.value,negative:negative.value});
  assert.ok(calls[1].basePrompt.prompt.length>4000);
  assert.match(root.querySelector('#assistant-edit-status').textContent,/Бережная/);
  await submit('Снизу');
  assert.deepEqual(calls[2].basePrompt,calls[1].basePrompt);
  root.querySelector('#assistant-action').value='improve';
  await submit('Поменяй только ракурс'); assert.deepEqual(calls[3].basePrompt,calls[1].basePrompt);
  root.querySelector('#assistant-new-chat').click();
  await submit('Другая идея'); assert.equal(calls[4].basePrompt,undefined);
  await window.happyDOM.close();
});

test('old answers cannot silently replace the current base; selecting them explicitly restores it',async()=>{
  const calls=[];
  const {window,root,submit}=await setup({assistPrompt:async request=>{
    calls.push(request); return {reply:'Готово',prompt:calls.length===1?'Alice, watercolor, front view':'Alice, watercolor, side view',negative:'blur',variants:[]};
  }});
  await submit('Портрет'); await submit('Камера сбоку');
  const older=root.querySelector('.assistant-positive');
  older.value='Alice, ink style, front view'; older.dispatchEvent(new window.Event('input'));
  await submit('Что дальше?');
  assert.equal(calls[2].basePrompt.prompt,'Alice, watercolor, side view');
  root.querySelector('[data-assistant-base]').click();
  await submit('Камера снизу');
  assert.equal(calls[3].basePrompt.prompt,'Alice, ink style, front view');
  await window.happyDOM.close();
});

test('stopping cancels the active request, keeps the draft and base, and excludes cancelled turns from context',async()=>{
  let reject; const calls=[],cancelled=[];
  const {window,root,submit}=await setup({
    assistPrompt:request=>{calls.push(request);return calls.length===2?new Promise((_,no)=>{reject=no;}):Promise.resolve({reply:'Done',prompt:'Alice, watercolor, front view',negative:'blur',variants:[]});},
    cancelPrompt:async id=>{cancelled.push(id);reject('FLOW_PROMPT_CANCELLED');}
  });
  assert.equal(root.querySelector('#assistant-stop').hidden,true);
  await submit('Create Alice');await submit('Change the camera');
  const input=root.querySelector('#assistant-description');input.value='My next draft';
  assert.equal(root.querySelector('#assistant-stop').hidden,false);
  root.querySelector('#assistant-stop').click();root.querySelector('#assistant-stop').click();await flush();
  assert.deepEqual(cancelled,[calls[1].requestId]);
  assert.equal(input.value,'My next draft');
  assert.equal(root.querySelector('.assistant-pending'),null);
  assert.equal(root.querySelector('.assistant-message-error'),null);
  assert.equal(root.querySelector('#assistant-stop').hidden,true);
  assert.equal(root.querySelector('#assistant-generate').hidden,false);
  await submit('New camera request');
  assert.equal(calls[2].basePrompt.prompt,'Alice, watercolor, front view');
  assert.equal(calls[2].history.length,2);
  assert.notEqual(calls[2].requestId,calls[1].requestId);
  await window.happyDOM.close();
});
test('a late successful answer after Stop never becomes the base prompt',async()=>{
  let finish;
  const {window,root,submit}=await setup({assistPrompt:()=>new Promise(resolve=>{finish=resolve;}),cancelPrompt:async()=>{}});
  await submit('forest');root.querySelector('#assistant-stop').click();await flush();
  assert.equal(root.querySelector('#assistant-stop').disabled,true);
  finish({reply:'Late answer',prompt:'must not appear',negative:'',variants:[]});await flush();
  assert.equal(root.querySelector('.assistant-positive'),null);
  assert.equal(root.querySelector('#assistant-description').value,'forest');
  assert.equal(root.querySelector('#assistant-new-chat').disabled,false);
  await window.happyDOM.close();
});
test('failed cancellation leaves Stop available for a retry',async()=>{
  let reject,cancels=0;
  const {window,root,submit}=await setup({assistPrompt:()=>new Promise((_,no)=>{reject=no;}),cancelPrompt:async()=>{if(++cancels===1)throw new Error('IPC unavailable');reject('FLOW_PROMPT_CANCELLED');}});
  await submit('forest');root.querySelector('#assistant-stop').click();await flush();
  assert.match(root.querySelector('#assistant-status').textContent,/IPC unavailable/);
  assert.equal(root.querySelector('#assistant-stop').disabled,false);
  root.querySelector('#assistant-stop').click();await flush();
  assert.equal(cancels,2);assert.equal(root.querySelector('#assistant-stop').hidden,true);
  await window.happyDOM.close();
});

test('a pasted original is saved byte-for-byte without an AI rewrite, and can be restored after edits',async()=>{
  const {window,root,requests,copied,submit}=await setup();
  const original='(by dagasi:1.2), yupa, kiyosan, male cat, white fur, masterpiece, standing, forest, <lora:test:0.8>';
  await submit(original+'\nNegative prompt: blur, low quality\nSteps: 40, Seed: 1');
  assert.equal(requests.length,0);
  const source=document.querySelector('.assistant-source-dialog');assert.equal(source.open,true);
  assert.equal(source.querySelector('[data-source-positive]').value,original);
  assert.equal(source.querySelector('[data-source-negative]').value,'blur, low quality');
  source.querySelector('[data-source-use]').click();
  assert.equal(root.querySelector('#assistant-description').value,'');
  await submit('Поменяй только позу и фон');
  assert.equal(requests[0].basePrompt.prompt,original);
  assert.equal(requests[0].basePrompt.negative,'blur, low quality');
  assert.equal(requests[0].basePrompt.lockStyle,true);
  root.querySelector('#assistant-source').click();
  source.querySelector('[data-source-copy]').click();await flush();assert.deepEqual(copied,[original]);
  source.querySelector('[data-source-restore]').click();
  await submit('Поменяй позу');assert.equal(requests[1].basePrompt.prompt,original);
  assert.equal(requests[1].basePrompt.lockStyle,true);
  await window.happyDOM.close();
});

test('pose/background requests keep the source even when another action is selected',async()=>{
  const {window,root,requests,submit}=await setup();
  root.querySelector('#assistant-source').click();
  document.querySelector('[data-source-positive]').value='by dagasi, kiyosan, watercolor, standing, forest';
  document.querySelector('[data-source-use]').click();
  root.querySelector('#assistant-action').value='variants';
  await submit('Поменяй только позу и фон');
  assert.equal(requests[0].basePrompt.prompt,'by dagasi, kiyosan, watercolor, standing, forest');
  assert.equal(requests[0].action,'variants');
  await window.happyDOM.close();
});

test('8B upgrade reuses the configured directory and selects 8B over a saved 1.7B choice',async()=>{
  const old='huihui_ai/qwen3-abliterated:1.7b', current='huihui_ai/qwen3-abliterated:8b';
  let installed=false, calls=[];
  const {window,root}=await setup({
    listPromptModels:async()=>installed?[old,current]:[old],
    getOllamaInstallStatus:async()=>({running:false,stage:'Готово',completed:1,total:1,directory:'D:/AI/Flow-Ollama',error:null}),
    installOllama:async path=>{calls.push(path);installed=true;}
  });
  assert.equal(root.querySelector('#assistant-model').value,old);
  root.querySelector('#assistant-install').click();
  const modal=document.querySelector('.assistant-install-dialog');
  assert.equal(modal.querySelector('#ollama-directory').value,'D:/AI');
  assert.match(modal.textContent,/около 5 ГБ/);
  modal.querySelector('#ollama-start').click();await flush();
  assert.deepEqual(calls,['D:/AI']);
  assert.equal(root.querySelector('#assistant-model').value,current);
  assert.equal(localStorage.getItem('flow.promptAssistant.model'),current);
  assert.match(root.querySelector('#assistant-status').textContent,/8B установлена/);
  assert.equal(modal.open,false);
  await window.happyDOM.close();
});

test('a cleanup warning remains visible after a successful 8B installation',async()=>{
  const warning='8B установлена, но старую модель 1.7B удалить не удалось.';
  const {window,root}=await setup({
    listPromptModels:async()=>['huihui_ai/qwen3-abliterated:8b'],
    getOllamaInstallStatus:async()=>({running:false,stage:'Готово',completed:1,total:1,directory:'E:/AI/Flow-Ollama',error:null,warning}),
    installOllama:async()=>{}
  });
  root.querySelector('#assistant-install').click();
  document.querySelector('#ollama-start').click();await flush();
  assert.equal(root.querySelector('#assistant-status').textContent,warning);
  assert.equal(root.querySelector('#assistant-generate').disabled,true); // Empty composer, not a broken model.
  await window.happyDOM.close();
});
