//! Read-only PNG reproducibility checks. Unknown metadata never becomes an invented default.
use std::{collections::BTreeMap, path::Path, time::Duration};
use serde::Serialize;
use serde_json::Value;
use tauri::State;
use crate::installer::WebuiControl;

#[derive(Default)]
struct Reference { fields: BTreeMap<String,String>, text: String }
#[derive(Serialize)]
#[serde(rename_all="camelCase")]
pub(crate) struct CheckRow { label: String, expected: String, current: String, status: &'static str, note: String }
#[derive(Serialize)]
#[serde(rename_all="camelCase")]
pub(crate) struct ReferenceReport { source: String, comparison: String, rows: Vec<CheckRow>, notices: Vec<String> }
fn row(label: &str, expected: &str, current: &str, status: &'static str, note: &str) -> CheckRow {
    CheckRow { label:label.into(),expected:expected.into(),current:current.into(),status,note:note.into() }
}
// Split settings at unquoted commas, including JSON/hash dictionaries in newer infotext.
fn settings(text: &str) -> BTreeMap<String,String> {
    let mut quoted=false; let mut escaped=false; let mut depth=0; let mut start=0; let mut parts=Vec::new();
    for (i,c) in text.char_indices() {
        if escaped { escaped=false; continue; }
        if c=='\\' && quoted { escaped=true; continue; }
        if c=='"' { quoted=!quoted; }
        if !quoted {
            if c=='{' || c=='[' { depth+=1; }
            if c=='}' || c==']' { depth-=1; }
            if c==',' && depth==0 { parts.push(&text[start..i]); start=i+1; }
        }
    }
    parts.push(&text[start..]);
    parts.into_iter().filter_map(|part| part.trim().split_once(':')).map(|(k,v)| {
        let v=v.trim(); (k.trim().to_owned(), serde_json::from_str::<String>(v).unwrap_or_else(|_|v.to_owned()))
    }).collect()
}
fn parse(text: &str) -> Reference {
    let start=text.rfind("\nSteps:").map(|i|i+1).or_else(||text.starts_with("Steps:").then_some(0));
    let mut result=Reference { fields:start.map(|i| settings(text[i..].lines().next().unwrap_or_default())).unwrap_or_default(), text:text.into() };
    if let Some(sampler)=result.fields.get("Sampler").cloned() {
        if let Some(name)=sampler.strip_suffix(" Karras") {
            result.fields.insert("Sampler".into(),name.into()); result.fields.entry("Schedule type".into()).or_insert_with(||"Karras".into());
        }
    }
    result
}
fn read(path: &str) -> Result<Reference,String> {
    let path=Path::new(path);
    if !path.extension().is_some_and(|v|v.eq_ignore_ascii_case("png")) { return Err("Выберите PNG с параметрами генерации.".into()); }
    let meta=std::fs::metadata(path).map_err(|e|e.to_string())?;
    if !meta.is_file() || meta.len()>64*1024*1024 { return Err("PNG должен быть файлом размером не более 64 МБ.".into()); }
    let text=crate::gallery::png_parameters(path)?.ok_or("В PNG нет параметров генерации. Нужен исходный PNG из WebUI или Civitai.")?;
    if text.len()>128*1024 { return Err("Параметры PNG слишком большие.".into()); }
    let result=parse(&text);
    if result.fields.is_empty() { return Err("Формат параметров PNG не распознан (нужен infotext WebUI).".into()); }
    Ok(result)
}
fn name(value: &str) -> String {
    let value=value.split(" [").next().unwrap_or(value).rsplit(['/', '\\']).next().unwrap_or(value);
    value.trim().to_lowercase().trim_end_matches(".safetensors").trim_end_matches(".ckpt").to_owned()
}
fn same_hash(a: &str,b: &str) -> bool {
    a.len()>=8 && b.len()>=8 && a.bytes().all(|c|c.is_ascii_hexdigit()) && b.bytes().all(|c|c.is_ascii_hexdigit())
        && (a.to_lowercase().starts_with(&b.to_lowercase()) || b.to_lowercase().starts_with(&a.to_lowercase()))
}
fn compare(reference: &Reference, actual: &BTreeMap<String,String>, live: bool) -> Vec<CheckRow> {
    let mut rows=Vec::new();
    for key in ["Model","Model hash","Clip skip","RNG","VAE","Steps","Sampler","Schedule type","CFG scale","Seed","Size"] {
        let expected=reference.fields.get(key).map(String::as_str);
        let current=actual.get(key).map(String::as_str);
        let (status,note)=match (expected,current) {
            (Some(a),Some(b))=>{
                let equal=if key=="Model hash" { same_hash(a,b) } else if key=="Model" { name(a)==name(b) } else { a.trim().eq_ignore_ascii_case(b.trim()) };
                (if equal {"match"} else {"different"}, if equal {""} else {"Параметры отличаются."})
            },
            (None,_) => ("unknown","В образце параметр не записан. Значение автора неизвестно."),
            (_,None) => ("unknown",if live {"Текущее поле txt2img недоступно через API. Сравните с PNG своей генерации."} else {"В сравниваемом PNG параметр не записан."}),
        };
        rows.push(row(key,expected.unwrap_or("—"),current.unwrap_or("—"),status,note));
    }
    rows
}
async fn api(client: &reqwest::Client,base:&str,path:&str) -> Option<Value> {
    let mut response=client.get(format!("{base}{path}")).send().await.ok()?.error_for_status().ok()?;
    if response.content_length().is_some_and(|n|n>2*1024*1024) { return None; }
    let mut bytes=Vec::new();
    while let Some(chunk)=response.chunk().await.ok()? { if bytes.len()+chunk.len()>2*1024*1024 { return None; } bytes.extend_from_slice(&chunk); }
    serde_json::from_slice(&bytes).ok()
}
fn dependencies(reference: &Reference) -> Vec<(String,String,bool)> {
    let mut list=Vec::new();
    for (field,kind) in [("TI hashes","Embedding"),("Lora hashes","LoRA")] {
        if let Some(value)=reference.fields.get(field) {
            if let Ok(map)=serde_json::from_str::<BTreeMap<String,String>>(value) {
                for name in map.keys() { list.push((kind.into(),name.clone(),true)); }
            } else { for item in value.split(',') { if let Some((name,_))=item.rsplit_once(':') { list.push((kind.into(),name.trim().into(),true)); } } }
        }
    }
    let mut rest=reference.text.as_str();
    while let Some(start)=rest.find("<lora:") {
        rest=&rest[start+6..]; let Some(end)=rest.find('>') else { break; };
        if let Some((name,_))=rest[..end].rsplit_once(':') { list.push(("LoRA".into(),name.into(),true)); }
        rest=&rest[end+1..];
    }
    // Legacy PNGs do not identify TI resources. These are hints, not confirmed dependencies.
    for token in ["boring_e621","EasyNegative","deformityv6","bad-image-v2"] {
        if reference.text.contains(token) && !list.iter().any(|(_,n,_)|n.eq_ignore_ascii_case(token)) { list.push(("Embedding".into(),token.into(),false)); }
    }
    list.sort(); list.dedup_by(|a,b|a.0==b.0 && a.1.eq_ignore_ascii_case(&b.1)); list.truncate(100); list
}
#[tauri::command]
pub(crate) async fn check_generation_reference(webui: State<'_,WebuiControl>, path:String, generated_path:Option<String>) -> Result<ReferenceReport,String> {
    let source=path.clone(); let compared=generated_path.clone();
    let (reference,generated)=tauri::async_runtime::spawn_blocking(move || -> Result<_,String> {
        Ok((read(&path)?,generated_path.as_deref().map(read).transpose()?))
    }).await.map_err(|e|e.to_string())??;
    let mut actual=generated.as_ref().map(|v|v.fields.clone()).unwrap_or_default();
    let mut notices=vec!["Проверка ничего не меняет и не запускает генерацию. Совпадение параметров не гарантирует идентичные пиксели в разных версиях WebUI.".into(),"Size берётся из параметров генерации, а не из размера увеличенного PNG.".into()];
    let client=reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).timeout(Duration::from_secs(4)).build().map_err(|e|e.to_string())?;
    let base=webui.ready_url(); let mut models=None; let mut embeddings=None; let mut loras=None;
    if let Some(base)=base {
        if let Some(options)=api(&client,&base,"/sdapi/v1/options").await {
            models=api(&client,&base,"/sdapi/v1/sd-models").await;
            embeddings=api(&client,&base,"/sdapi/v1/embeddings").await;
            loras=api(&client,&base,"/sdapi/v1/loras").await;
            if generated.is_none() {
                for (key,option) in [("Model","sd_model_checkpoint"),("Clip skip","CLIP_stop_at_last_layers"),("RNG","randn_source"),("VAE","sd_vae")] {
                    if let Some(value)=options.get(option).filter(|v|!v.is_null()) { actual.insert(key.into(),value.as_str().map(str::to_owned).unwrap_or_else(||value.to_string())); }
                }
                if let Some(model)=models.as_ref().and_then(Value::as_array).and_then(|list|list.iter().find(|m|m["title"]==options["sd_model_checkpoint"] || m["model_name"]==options["sd_model_checkpoint"])) {
                    if let Some(hash)=model["sha256"].as_str().or_else(||model["hash"].as_str()) { actual.insert("Model hash".into(),hash.into()); }
                }
            }
        } else { notices.push("API WebUI недоступен. Запустите пакет с --api. Наличие ресурсов сейчас не проверено.".into()); }
    } else { notices.push("WebUI не запущен. Для проверки установленных ресурсов запустите пакет с --api.".into()); }
    let mut rows=compare(&reference,&actual,generated.is_none());
    if let Some(expected)=reference.fields.get("Model") {
        let hash=reference.fields.get("Model hash");
        let installed=models.as_ref().and_then(Value::as_array).and_then(|list| {
            let found=list.iter().any(|m| {
            if let Some(hash)=hash { m["sha256"].as_str().or_else(||m["hash"].as_str()).is_some_and(|h|same_hash(hash,h)) }
            else { ["title","model_name","filename"].iter().any(|key|m[*key].as_str().is_some_and(|v|name(v)==name(expected))) }
            });
            if found { Some(true) } else if hash.is_some() && list.iter().any(|m|m["sha256"].as_str().or_else(||m["hash"].as_str()).is_none()) { None } else { Some(false) }
        });
        rows.push(row("Чекпоинт установлен",expected,match installed {Some(true)=>"Найден",Some(false)=>"Не найден",None=>"Не проверено"},match installed {Some(true)=>"match",Some(false)=>"missing",None=>"unknown"},"При наличии хеша проверяется версия чекпоинта, а не только название."));
    }
    for (kind,token,explicit) in dependencies(&reference) {
        let found=if kind=="Embedding" {
            embeddings.as_ref().and_then(|v|v["loaded"].as_object()).map(|list|list.keys().any(|k|name(k)==name(&token)))
        } else { loras.as_ref().and_then(Value::as_array).map(|list|list.iter().any(|v|["name","alias"].iter().any(|key|v[*key].as_str().is_some_and(|n|name(n)==name(&token))))) };
        let skipped=kind=="Embedding" && embeddings.as_ref().and_then(|v|v["skipped"].as_object()).is_some_and(|v|v.keys().any(|k|name(k)==name(&token)));
        let status=if skipped {"different"} else {match found {Some(true)=>"match",Some(false) if explicit=>"missing",_=>"unknown"}};
        rows.push(row(&format!("{kind}: {token}"),&token,if skipped {"Пропущен WebUI"} else {match found {Some(true)=>"Загружен",Some(false)=>"Не найден среди загруженных",None=>"Не проверено"}},status,
            if !explicit {"Возможный embedding по тексту промпта. Без TI hashes зависимость нельзя подтвердить."} else {"Проверяется список ресурсов активного WebUI. Обновите его после установки файлов; совместимость и содержимое ресурса не подтверждены."}));
    }
    Ok(ReferenceReport {source,comparison:compared.unwrap_or_else(||"Текущие настройки WebUI".into()),rows,notices})
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn parses_legacy_sampler_and_quoted_hashes_without_inventing_defaults() {
        let r=parse("portrait\nNegative prompt: (EasyNegative:0.8)\nSteps: 40, Sampler: DPM++ 2M Karras, Seed: 5, Model: cat, TI hashes: \"foo: abc, bar: def\"");
        assert_eq!(r.fields["Sampler"],"DPM++ 2M"); assert_eq!(r.fields["Schedule type"],"Karras");
        assert!(!r.fields.contains_key("RNG")); assert_eq!(dependencies(&r).len(),3);
        let rows=compare(&r,&BTreeMap::from([("Seed".into(),"6".into()),("Clip skip".into(),"2".into())]),false);
        assert_eq!(rows.iter().find(|r|r.label=="Seed").unwrap().status,"different");
        assert_eq!(rows.iter().find(|r|r.label=="Clip skip").unwrap().status,"unknown");
    }
    #[test] fn hashes_use_a_prefix_and_model_paths_are_normalized() {
        assert!(same_hash("167e5bcb37","167e5bcb3700000000")); assert!(!same_hash("123","12345678"));
        assert_eq!(name(r"D:\models\Crosskemono2.5.safetensors [167e5bcb37]"),"crosskemono2.5");
    }
}
