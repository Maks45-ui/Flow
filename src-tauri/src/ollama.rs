//! Private portable Ollama: binaries, downloads and models stay on the chosen disk.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs, io::{BufRead, BufReader, Read, Write}, net::TcpListener, path::{Path, PathBuf},
    process::{Child, Command, Stdio}, sync::{Arc, Mutex, atomic::{AtomicBool, Ordering}}, time::Duration};
use tauri::{AppHandle, Manager, State};

const MODEL: &str = "huihui_ai/qwen3-abliterated:1.7b";
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InstallStatus {
    running: bool, stage: String, completed: u64, total: u64, directory: String, error: Option<String>,
}
#[derive(Default)]
pub(crate) struct OllamaControl {
    installing: AtomicBool, cancel: AtomicBool,
    status: Mutex<InstallStatus>, server: Mutex<Option<Server>>,
}
struct Server { child: Child, endpoint: String, directory: PathBuf }
impl Drop for Server {
    fn drop(&mut self) {
        if self.child.try_wait().is_ok_and(|status| status.is_some()) { return; }
        #[cfg(windows)]
        {
            let mut command = Command::new("taskkill"); hidden(&mut command);
            let _ = command.args(["/F", "/T", "/PID", &self.child.id().to_string()])
                .stdout(Stdio::null()).stderr(Stdio::null()).status();
        }
        let _ = self.child.kill(); let _ = self.child.wait();
    }
}
#[derive(Deserialize, Serialize)]
struct Config { directory: PathBuf }
fn err(error: impl std::fmt::Display) -> String { error.to_string() }
fn hidden(command: &mut Command) {
    #[cfg(windows)]
    { use std::os::windows::process::CommandExt; command.creation_flags(0x08000000); }
    #[cfg(not(windows))]
    let _ = command;
}
fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(err)?.join("ollama.json"))
}
fn read_config(app: &AppHandle) -> Result<Option<Config>, String> {
    let path = config_path(app)?;
    if !path.exists() { return Ok(None); }
    serde_json::from_slice(&fs::read(path).map_err(err)?).map(Some).map_err(err)
}
fn local_client(timeout: u64) -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(2)).timeout(Duration::from_secs(timeout)).build().map_err(err)
}
fn progress(control: &OllamaControl, stage: &str, completed: u64, total: u64) {
    if let Ok(mut status) = control.status.lock() {
        status.stage = stage.into(); status.completed = completed; status.total = total;
    }
}
fn check_cancel(control: &OllamaControl) -> Result<(), String> {
    if control.cancel.load(Ordering::SeqCst) { Err("Установка отменена. Повторите установку для продолжения.".into()) } else { Ok(()) }
}

/// Uses a private loopback port, so an existing system Ollama keeps its own settings/models.
pub(crate) fn endpoint(app: &AppHandle) -> Result<String, String> {
    let Some(config) = read_config(app)? else { return Ok("http://127.0.0.1:11434".into()); };
    let control = app.state::<Arc<OllamaControl>>();
    let mut server = control.server.lock().map_err(err)?;
    if let Some(current) = server.as_mut() {
        if current.directory == config.directory && current.child.try_wait().map_err(err)?.is_none() { return Ok(current.endpoint.clone()); }
    }
    *server = None;
    let executable = config.directory.join("runtime/ollama.exe");
    if !executable.is_file() { return Err("Файлы Ollama не найдены. Повторите установку в ту же папку.".into()); }
    let listener = TcpListener::bind("127.0.0.1:0").map_err(err)?;
    let port = listener.local_addr().map_err(err)?.port(); drop(listener);
    let address = format!("127.0.0.1:{port}"); let url = format!("http://{address}");
    let logs = fs::OpenOptions::new().create(true).append(true).open(config.directory.join("ollama.log")).map_err(err)?;
    let mut command = Command::new(crate::paths::subprocess_path(&executable)); hidden(&mut command);
    let child = command.arg("serve").current_dir(&config.directory)
        .env("OLLAMA_HOST", &address).env("OLLAMA_MODELS", config.directory.join("models"))
        .env("OLLAMA_NO_CLOUD", "1").env("OLLAMA_KEEP_ALIVE", "0")
        .stdin(Stdio::null()).stdout(logs.try_clone().map_err(err)?).stderr(logs).spawn().map_err(err)?;
    let mut managed = Server { child, endpoint: url.clone(), directory: config.directory }; let probe = local_client(1)?;
    for _ in 0..60 {
        if managed.child.try_wait().map_err(err)?.is_some() { return Err("Ollama завершилась при запуске. Подробности в ollama.log выбранной папки.".into()); }
        if probe.get(format!("{url}/api/version")).send().is_ok_and(|r| r.status().is_success()) {
            *server = Some(managed); return Ok(url);
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    Err("Ollama не запустилась за отведённое время. Подробности в ollama.log.".into())
}
pub(crate) async fn ready_endpoint(app: AppHandle) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if app.state::<Arc<OllamaControl>>().installing.load(Ordering::SeqCst) {
            return Err("Дождитесь завершения установки Ollama.".into());
        }
        endpoint(&app)
    }).await.map_err(err)?
}
fn safe_entry(name: &Path) -> bool {
    !name.is_absolute() && name.components().all(|c| matches!(c, std::path::Component::Normal(_)))
}
fn pull_record(line: &str) -> Result<(bool, u64, u64), String> {
    let value: Value = serde_json::from_str(line).map_err(err)?;
    if let Some(error) = value["error"].as_str() { return Err(error.into()); }
    if value["status"].as_str().is_none() { return Err("Некорректный ответ Ollama.".into()); }
    Ok((value["status"] == "success", value["completed"].as_u64().unwrap_or(0), value["total"].as_u64().unwrap_or(0)))
}
fn download_runtime(root: &Path, control: &OllamaControl) -> Result<(), String> {
    progress(control, "Скачивание Ollama", 0, 0);
    let http = reqwest::blocking::Client::builder().user_agent("Flow-Ollama-Installer")
        .connect_timeout(Duration::from_secs(20)).timeout(Duration::from_secs(7200)).build().map_err(err)?;
    let release: Value = http.get("https://api.github.com/repos/ollama/ollama/releases/latest")
        .send().map_err(err)?.error_for_status().map_err(err)?.json().map_err(err)?;
    let asset = release["assets"].as_array().and_then(|assets| assets.iter().find(|a| a["name"] == "ollama-windows-amd64.zip"))
        .ok_or("В официальном релизе Ollama не найден Windows-архив.")?;
    let url = asset["browser_download_url"].as_str().filter(|url| url.starts_with("https://github.com/ollama/ollama/releases/download/"))
        .ok_or("Недопустимый адрес архива Ollama.")?;
    let digest = asset["digest"].as_str().and_then(|v| v.strip_prefix("sha256:"))
        .filter(|v| v.len() == 64 && v.bytes().all(|c| c.is_ascii_hexdigit()))
        .ok_or("У архива Ollama отсутствует SHA-256. Установка остановлена.")?;
    let archive = root.join("ollama.download.zip");
    let mut response = http.get(url).send().map_err(err)?.error_for_status().map_err(err)?;
    let total = response.content_length().unwrap_or(0); let mut file = fs::File::create(&archive).map_err(err)?;
    let mut hash = Sha256::new(); let mut buffer = [0_u8; 256 * 1024]; let mut completed = 0;
    loop {
        check_cancel(control)?; let count = response.read(&mut buffer).map_err(err)?;
        if count == 0 { break; }
        file.write_all(&buffer[..count]).map_err(err)?; hash.update(&buffer[..count]); completed += count as u64;
        progress(control, "Скачивание Ollama", completed, total);
    }
    drop(file);
    if format!("{:x}", hash.finalize()) != digest { return Err("Контрольная сумма Ollama не совпадает. Повторите установку.".into()); }
    progress(control, "Распаковка Ollama", 0, 0);
    let mut zip = zip::ZipArchive::new(fs::File::open(&archive).map_err(err)?).map_err(err)?;
    let staging = root.join("runtime.partial"); fs::create_dir_all(&staging).map_err(err)?;
    let entries = zip.len();
    for index in 0..entries {
        check_cancel(control)?; let mut entry = zip.by_index(index).map_err(err)?;
        let relative = entry.enclosed_name().ok_or("Недопустимый путь в архиве Ollama.")?;
        if !safe_entry(&relative) || entry.is_symlink() { return Err("Недопустимый файл в архиве Ollama.".into()); }
        let output = staging.join(relative);
        if entry.is_dir() { fs::create_dir_all(&output).map_err(err)?; continue; }
        if let Some(parent) = output.parent() { fs::create_dir_all(parent).map_err(err)?; }
        let mut file = fs::File::create(output).map_err(err)?;
        loop {
            check_cancel(control)?; let count = entry.read(&mut buffer).map_err(err)?;
            if count == 0 { break; } file.write_all(&buffer[..count]).map_err(err)?;
        }
        progress(control, "Распаковка Ollama", index as u64 + 1, entries as u64);
    }
    drop(zip);
    if !staging.join("ollama.exe").is_file() { return Err("Архив не содержит ollama.exe.".into()); }
    fs::rename(staging, root.join("runtime")).map_err(err)?; let _ = fs::remove_file(archive); Ok(())
}
fn pull_model(url: &str, control: &OllamaControl) -> Result<(), String> {
    progress(control, "Скачивание модели для чата", 0, 0);
    let response = local_client(7200)?.post(format!("{url}/api/pull"))
        .json(&json!({"model":MODEL,"stream":true})).send().map_err(err)?.error_for_status().map_err(err)?;
    let mut reader = BufReader::new(response); let mut line = String::new();
    loop {
        check_cancel(control)?; line.clear();
        let count = reader.by_ref().take(64 * 1024 + 1).read_line(&mut line).map_err(err)?;
        if count == 0 { return Err("Скачивание модели прервалось. Повторите установку для продолжения.".into()); }
        if count > 64 * 1024 { return Err("Некорректный ответ Ollama.".into()); }
        let (done, completed, total) = pull_record(&line)?;
        if done { check_cancel(control)?; return Ok(()); }
        progress(control, "Скачивание модели для чата", completed, total);
    }
}
fn install(app: &AppHandle, parent: &str, control: &OllamaControl) -> Result<(), String> {
    if !cfg!(all(windows, target_arch = "x86_64")) { return Err("Автоматическая установка пока поддерживает Windows x64.".into()); }
    let parent = crate::paths::subprocess_path(Path::new(parent));
    if !parent.is_absolute() || !parent.is_dir() { return Err("Выберите существующую папку установки.".into()); }
    let root = parent.join("Flow-Ollama");
    if root.exists() && !root.join(".flow-ollama").is_file() {
        return Err("Папка Flow-Ollama уже занята другими файлами. Выберите другую папку.".into());
    }
    control.server.lock().map_err(err)?.take();
    fs::create_dir_all(&root).map_err(err)?; fs::write(root.join(".flow-ollama"), b"Flow managed Ollama\n").map_err(err)?;
    fs::create_dir_all(root.join("models")).map_err(err)?;
    if let Ok(mut status) = control.status.lock() { status.directory = root.to_string_lossy().into(); }
    if !root.join("runtime/ollama.exe").is_file() { download_runtime(&root, control)?; }
    check_cancel(control)?;
    let path = config_path(app)?; fs::create_dir_all(path.parent().ok_or("Недопустимый путь настроек.")?).map_err(err)?;
    let temp = path.with_extension("json.tmp");
    fs::write(&temp, serde_json::to_vec(&Config { directory: root }).map_err(err)?).map_err(err)?;
    fs::rename(temp, path).map_err(err)?;
    progress(control, "Запуск Ollama", 0, 0);
    pull_model(&endpoint(app)?, control)?; progress(control, "Готово", 1, 1); Ok(())
}
#[tauri::command]
pub(crate) async fn install_ollama(app: AppHandle, directory: String, control: State<'_, Arc<OllamaControl>>) -> Result<(), String> {
    let prompt = app.state::<Arc<crate::prompt_assistant::PromptControl>>();
    let guard = crate::prompt_assistant::lock_prompt(Arc::clone(&*prompt))?;
    if control.installing.swap(true, Ordering::SeqCst) { return Err("Установка Ollama уже выполняется.".into()); }
    control.cancel.store(false, Ordering::SeqCst);
    *control.status.lock().map_err(err)? = InstallStatus { running:true, stage:"Подготовка".into(), ..Default::default() };
    let control = Arc::clone(&*control);
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        let result = install(&app, &directory, &control);
        if let Ok(mut status) = control.status.lock() { status.running = false; status.error = result.as_ref().err().cloned(); }
        control.installing.store(false, Ordering::SeqCst); result
    }).await.map_err(err)?
}
#[tauri::command]
pub(crate) fn get_ollama_install_status(control: State<'_, Arc<OllamaControl>>) -> Result<InstallStatus, String> {
    control.status.lock().map(|v| v.clone()).map_err(err)
}
#[tauri::command]
pub(crate) async fn cancel_ollama_install(control: State<'_, Arc<OllamaControl>>) -> Result<(), String> {
    if !control.installing.load(Ordering::SeqCst) { return Ok(()); }
    control.cancel.store(true, Ordering::SeqCst);
    let control = Arc::clone(&*control);
    tauri::async_runtime::spawn_blocking(move || {
        if let Ok(mut server) = control.server.lock() { server.take(); };
    }).await.map_err(err)
}
pub(crate) fn shutdown(app: &AppHandle) {
    let control = app.state::<Arc<OllamaControl>>(); control.cancel.store(true, Ordering::SeqCst);
    if let Ok(mut server) = control.server.lock() { server.take(); };
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn archives_cannot_escape_install_root() {
        assert!(safe_entry(Path::new("lib/ollama/backend.dll")));
        assert!(!safe_entry(Path::new("../other.exe"))); assert!(!safe_entry(Path::new("/outside.exe")));
        #[cfg(windows)] assert!(!safe_entry(Path::new(r"C:\outside.exe")));
    }
    #[test]
    fn cancellation_is_explicit() {
        let control = OllamaControl::default(); assert!(check_cancel(&control).is_ok());
        control.cancel.store(true, Ordering::SeqCst); assert!(check_cancel(&control).is_err());
    }
    #[test]
    fn download_progress_requires_explicit_success_and_propagates_errors() {
        assert_eq!(pull_record(r#"{"status":"pulling abc","completed":50,"total":100}"#).unwrap(), (false,50,100));
        assert_eq!(pull_record(r#"{"status":"success"}"#).unwrap(), (true,0,0));
        assert!(pull_record(r#"{"error":"disk full"}"#).unwrap_err().contains("disk full"));
        assert!(pull_record("{}").is_err()); assert!(pull_record("not json").is_err());
    }
}
