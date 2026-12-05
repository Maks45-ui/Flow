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
  const copied = [];
  const requests = [];
  const api = {
    listPromptModels: async () => ['local:small'],
    assistPrompt: async request => { requests.push(request); return {prompt:'<b>forest</b>',negative:'blur',variants:['forest in sunlight','forest at night','foggy forest']}; },
    copyPromptText: async text => copied.push(text),
    openPromptSetup: async () => {}, ...overrides
  };
  let source = readFileSync(new URL('../src/prompt-assistant.ts',import.meta.url),'utf8')
    .replace('import "./prompt-assistant.css";','')
    .replace('from "./i18n"',`from "${new URL('../src/i18n.ts',import.meta.url).href}"`);
  const compiled = ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
  const {initializePromptAssistant} = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}#${Math.random()}`);
  initializePromptAssistant(api);
  document.querySelector('[data-open-prompt-assistant]').click();
  await flush();
  return {window,copied,requests,dialog:document.getElementById('prompt-assistant-dialog')};
}

test('assistant sends typed choices, displays plain text and copies edited results',async()=>{
  const {window,copied,requests,dialog} = await setup();
  const description = dialog.querySelector('#assistant-description');
  description.value = 'Лес в тумане'; description.dispatchEvent(new window.Event('input'));
  dialog.querySelector('#assistant-action').value = 'variants';
  dialog.querySelector('#assistant-family').value = 'illustrious';
  dialog.querySelector('#assistant-form').dispatchEvent(new window.Event('submit',{cancelable:true}));
  await flush();
  assert.deepEqual(requests,[{model:'local:small',description:'Лес в тумане',action:'variants',family:'illustrious'}]);
  assert.equal(dialog.querySelector('#assistant-positive').value,'<b>forest</b>');
  assert.equal(dialog.querySelector('b'),null);
  assert.equal(dialog.querySelectorAll('.assistant-variant').length,3);
  dialog.querySelector('#assistant-positive').value = 'edited forest';
  dialog.querySelector('[data-copy-assistant="positive"]').click(); await flush();
  assert.deepEqual(copied,['edited forest']);
  await window.happyDOM.close();
});

test('offline assistant offers setup without blocking the rest of Flow',async()=>{
  const {window,dialog,requests} = await setup({listPromptModels:async()=>{throw new Error('Ollama offline');}});
  assert.equal(dialog.querySelector('.assistant-setup').open,true);
  assert.equal(dialog.querySelector('#assistant-generate').disabled,true);
  assert.match(dialog.querySelector('#assistant-status').textContent,/offline/);
  dialog.querySelector('[data-assistant-close]').click();
  assert.equal(dialog.open,false);
  assert.equal(requests.length,0);
  await window.happyDOM.close();
});

test('closing and reopening during a request preserves one task and its result',async()=>{
  let finish;
  let calls = 0;
  const {window,dialog} = await setup({assistPrompt:()=>{calls++; return new Promise(resolve=>{finish=resolve;});}});
  const description = dialog.querySelector('#assistant-description');
  description.value = 'forest'; description.dispatchEvent(new window.Event('input'));
  const form = dialog.querySelector('#assistant-form');
  form.dispatchEvent(new window.Event('submit',{cancelable:true}));
  form.dispatchEvent(new window.Event('submit',{cancelable:true}));
  assert.equal(calls,1);
  dialog.querySelector('[data-assistant-close]').click();
  document.querySelector('[data-open-prompt-assistant]').click();
  assert.equal(dialog.querySelector('#assistant-generate').disabled,true);
  finish({prompt:'forest',negative:'blur',variants:[]}); await flush();
  assert.equal(dialog.querySelector('#assistant-result').hidden,false);
  assert.equal(dialog.querySelector('#assistant-positive').value,'forest');
  assert.equal(dialog.querySelector('#assistant-generate').disabled,false);
  await window.happyDOM.close();
});
