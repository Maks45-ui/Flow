import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import ts from 'typescript';
import {Window} from 'happy-dom';
const flush=()=>new Promise(resolve=>setTimeout(resolve,30));
async function setup(api){
  const window=new Window({url:'http://localhost'});
  for(const key of ['window','document','localStorage'])globalThis[key]=key==='window'?window:window[key];
  document.body.innerHTML='<button id="check-generation-reference"></button><div class="inspector-actions"></div><span id="inspector-file-path">—</span>';
  const source=readFileSync(new URL('../src/reference-check.ts',import.meta.url),'utf8').replace('import "./reference-check.css";','').replace('from "./i18n"',`from "${new URL('../src/i18n.ts',import.meta.url).href}"`);
  const code=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
  const module=await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`);
  module.initializeReferenceCheck(api);return window;
}
test('checks selected source, retains unknown metadata, renders untrusted names as text and compares a generated PNG',async()=>{
  const calls=[];let selected='D:\\reference.png';
  const window=await setup({browseReferencePng:async()=>selected,checkGenerationReference:async(...args)=>{calls.push(args);return {source:args[0],comparison:args[1]??'WebUI',notices:['API unavailable'],rows:[{label:'<script>test</script>',expected:'—',current:'2',status:'unknown',note:'Original value is absent'}]};}});
  document.querySelector('#check-generation-reference').click();await flush();
  assert.deepEqual(calls,[['D:\\reference.png',undefined]]);
  assert.equal(document.querySelector('.reference-check-dialog').open,true);
  assert.equal(document.querySelector('script'),null);
  assert.equal(document.querySelector('tbody tr').dataset.status,'unknown');
  assert.match(document.querySelector('tbody').textContent,/Original value is absent/);
  selected='E:\\output.png';document.querySelector('[data-reference-result]').click();await flush();
  assert.deepEqual(calls[1],['D:\\reference.png','E:\\output.png']);
  await window.happyDOM.close();
});
test('cancelled picker makes no backend request and backend errors remain retryable',async()=>{
  let selected=null,calls=0;
  const window=await setup({browseReferencePng:async()=>selected,checkGenerationReference:async()=>{calls++;throw new Error('PNG has no parameters');}});
  document.querySelector('#check-generation-reference').click();await flush();assert.equal(calls,0);
  selected='D:\\blank.png';document.querySelector('[data-reference-pick]').click();await flush();
  assert.match(document.querySelector('[data-reference-status]').textContent,/no parameters/);
  assert.equal(document.querySelector('[data-reference-pick]').disabled,false);assert.equal(calls,1);
  await window.happyDOM.close();
});
