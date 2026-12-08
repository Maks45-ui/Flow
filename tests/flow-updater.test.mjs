import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import ts from 'typescript';
import {Window} from 'happy-dom';
const flush=()=>new Promise(resolve=>setTimeout(resolve,20));
async function setup(overrides={}) {
  const window=new Window({url:'http://localhost'});
  globalThis.document=window.document;globalThis.window=window;globalThis.localStorage=window.localStorage;
  localStorage.setItem('flow.language','ru');
  document.body.innerHTML='<button id="check-flow-update">Обновить Flow</button><p id="flow-update-status"></p><progress id="flow-update-progress" max="100" hidden></progress>';
  const calls=[];
  const update={version:'1.2.1',download:async onEvent=>{calls.push('download');onEvent({event:'Started',data:{contentLength:100}});onEvent({event:'Progress',data:{chunkLength:50}});assert.equal(document.querySelector('progress').value,50);onEvent({event:'Finished'});},install:async()=>calls.push('install'),close:async()=>calls.push('close'),...overrides.update};
  const api={blockReason:async()=>null,check:async()=>{calls.push('check');return update;},relaunch:async()=>calls.push('restart'),...overrides.api};
  let source=readFileSync(new URL('../src/flow-updater.ts',import.meta.url),'utf8').replace('from "./i18n"','from "'+new URL('../src/i18n.ts',import.meta.url).href+'"');
  const code=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
  const {initializeFlowUpdater}=await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64')+'#'+Math.random());
  initializeFlowUpdater(document,api);
  return {window,calls,button:document.querySelector('button'),status:document.querySelector('p'),update};
}
test('one click checks, downloads, installs and restarts; duplicate clicks do not duplicate work',async()=>{
  const {window,calls,button}=await setup();button.click();button.click();await flush();
  assert.deepEqual(calls,['check','download','install','restart','close']);
  assert.equal(button.disabled,false);assert.equal(document.querySelector('progress').hidden,true);
  await window.happyDOM.close();
});
test('current version requires no download',async()=>{
  const {window,calls,button,status}=await setup({api:{check:async()=>null}});
  button.click();await flush();assert.deepEqual(calls,[]);assert.match(status.textContent,/актуальная/);await window.happyDOM.close();
});
test('active work blocks updates before checking and again before installation',async()=>{
  for(const blockAt of [1,2,3]) {
    let checks=0;
    const {window,calls,button,status}=await setup({api:{blockReason:async()=>++checks===blockAt?'Остановите WebUI':null}});
    button.click();await flush();
    assert.equal(calls.includes('install'),false);
    assert.equal(calls.includes('download'),blockAt===3);
    assert.equal(calls.includes('close'),blockAt!==1);
    assert.match(status.textContent,/Остановите/);
    await window.happyDOM.close();
  }
});
test('failed download never installs; button and resources allow retry',async()=>{
  let attempts=0;
  const {window,calls,button,status}=await setup({update:{download:async()=>{if(++attempts===1)throw new Error('network offline');}}});
  button.click();await flush();assert.match(status.textContent,/network offline/);assert.equal(calls.includes('install'),false);assert.equal(button.disabled,false);
  button.click();await flush();assert.equal(calls.filter(v=>v==='close').length,2);assert.equal(calls.includes('install'),true);
  await window.happyDOM.close();
});
test('failed restart offers restart without downloading/installing again',async()=>{
  let restarts=0;
  const {window,calls,button}=await setup({api:{relaunch:async()=>{if(++restarts===1)throw new Error('restart failed');}}});
  button.click();await flush();assert.equal(button.textContent,'Перезапустить Flow');
  button.click();await flush();assert.equal(restarts,2);assert.equal(calls.filter(v=>v==='install').length,1);
  await window.happyDOM.close();
});
test('unknown content length uses indeterminate progress',async()=>{
  const {window,button}=await setup({update:{download:async cb=>{cb({event:'Started',data:{}});cb({event:'Progress',data:{chunkLength:20}});assert.equal(document.querySelector('progress').hasAttribute('value'),false);}}});
  button.click();await flush();await window.happyDOM.close();
});
test('release manifest targets the current repository, matching version and a signed exe',()=>{
  const temp=mkdtempSync(join(tmpdir(),'flow-updater-'));
  try {
    const signature=join(temp,'installer.sig'),output=join(temp,'latest.json');
    writeFileSync(signature,'test-signature');
    const version=JSON.parse(readFileSync('package.json','utf8')).version;
    const args=['.github/scripts/update-manifest.mjs','v'+version,'Flow_'+version+'_x64-setup.exe',signature,output];
    execFileSync(process.execPath,args,{env:{...process.env,GITHUB_REPOSITORY:'Maks45-ui/Flow'}});
    const result=JSON.parse(readFileSync(output,'utf8'));
    const config=JSON.parse(readFileSync('src-tauri/tauri.conf.json','utf8'));
    assert.equal(result.version,version);assert.equal(config.version,version);
    assert.match(readFileSync('src-tauri/Cargo.toml','utf8'),new RegExp('version = "'+version.replaceAll('.','\\.')+'"'));
    assert.equal(result.platforms['windows-x86_64'].signature,'test-signature');
    assert.equal(result.platforms['windows-x86_64'].url,'https://github.com/Maks45-ui/Flow/releases/download/v'+version+'/Flow_'+version+'_x64-setup.exe');
    assert.deepEqual(config.plugins.updater.endpoints,['https://github.com/Maks45-ui/Flow/releases/latest/download/latest.json']);
    writeFileSync(signature,'');
    assert.throws(()=>execFileSync(process.execPath,args,{env:{...process.env,GITHUB_REPOSITORY:'Maks45-ui/Flow'},stdio:'pipe'}));
  } finally {rmSync(temp,{recursive:true,force:true});}
});
