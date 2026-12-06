mod civitai;
mod discord;
mod gallery;
mod generation;
mod gpu_diagnostics;
mod amdgpu;
mod installer;
mod paths;
mod maintenance;
mod managed_tools;
mod model_manager;
mod workspace;
mod prompt_assistant;
mod reference_check;
mod ollama;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{fs, path::PathBuf, sync::Arc};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_opener::OpenerExt;

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Settings {
    #[serde(default)]
    model_folders: Vec<String>,
    #[serde(default)]
    amdgpu_dir: Option<String>,
    #[serde(default)]
    amdgpu_arguments: Vec<String>,
    #[serde(default)]
    civitai_token: String,
    #[serde(default)]
    installation_dir: Option<String>,
    #[serde(default)]
    models_library_dir: Option<String>,
    #[serde(default)]
    forge_neo_dir: Option<String>,
    #[serde(default)]
    active_package: String,
    #[serde(default)]
    webui_arguments: Vec<String>,
    #[serde(default)]
    forge_neo_arguments: Vec<String>,
    #[serde(default)]
    sdxl_memory_profile: bool,
    #[serde(default)]
    onboarding_complete: bool,
    #[serde(default)]
    onboarding_stage: u8,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct WebuiSettings {
    arguments: Vec<String>,
    sdxl_memory_profile: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppState {
    packages: Vec<PackageInfo>,
    has_civitai_token: bool,
    models_path: String,
    installation_dir: String,
    models_library_dir: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PackageInfo {
    id: String,
    name: String,
    version: String,
    path: String,
    running: bool,
    stopping: bool,
    stopped: bool,
    ready_url: Option<String>,
    active: bool,
    managed: bool,
    has_rollback: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WebuiStatus {
    running: bool,
    uptime_seconds: Option<u64>,
    port: Option<u16>,
    ping_ms: Option<u64>,
    vram_used_gb: Option<f64>,
    vram_total_gb: Option<f64>,
    active_model: Option<String>,
}

/// Report the local WebUI process and GPU memory; WebUI API metrics are optional.
#[tauri::command]
async fn get_webui_status(webui: State<'_, installer::WebuiControl>) -> Result<WebuiStatus, String> {
    let gpu_memory = if webui.package_id().as_deref() == Some("amdgpu-forge") { None }
        else { tauri::async_runtime::spawn_blocking(installer::nvidia_memory_mib).await.ok().flatten() };
    let gib = 1024.0;
    let vram_used_gb = gpu_memory.map(|(used, _)| used as f64 / gib);
    let vram_total_gb = gpu_memory.map(|(_, total)| total as f64 / gib);
    let uptime_seconds = webui.uptime_seconds();
    let Some(ready_url) = webui.ready_url() else {
        return Ok(WebuiStatus { running: webui.is_running(), uptime_seconds, port: None, ping_ms: None,
            vram_used_gb, vram_total_gb, active_model: None });
    };
    let port = reqwest::Url::parse(&ready_url).ok().and_then(|url| url.port());
    let mut status = WebuiStatus { running: true, uptime_seconds, port, ping_ms: None,
        vram_used_gb, vram_total_gb, active_model: None };
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(2))
        .build().map_err(|error| error.to_string())?;
    let started = std::time::Instant::now();
    if client.get(&ready_url).send().await.is_ok() {
        status.ping_ms = Some(started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64);
    }
    let memory_url = format!("{ready_url}/sdapi/v1/memory");
    if let Ok(response) = client.get(memory_url).send().await {
        if let Ok(memory) = response.error_for_status() {
            if let Ok(value) = memory.json::<Value>().await {
                let system = &value["cuda"]["system"];
                let gib = 1024.0 * 1024.0 * 1024.0;
                if status.vram_used_gb.is_none() {
                    status.vram_used_gb = system["used"].as_f64().map(|bytes| bytes / gib);
                }
                if status.vram_total_gb.is_none() {
                    status.vram_total_gb = system["total"].as_f64().map(|bytes| bytes / gib);
                }
            }
        }
    }
    let options_url = format!("{ready_url}/sdapi/v1/options");
    if let Ok(response) = client.get(options_url).send().await {
        if let Ok(options) = response.error_for_status() {
            if let Ok(value) = options.json::<Value>().await {
                status.active_model = value["sd_model_checkpoint"].as_str()
                    .filter(|model| !model.trim().is_empty()).map(str::to_owned);
            }
        }
    }
    status.uptime_seconds = webui.uptime_seconds();
    Ok(status)
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TaskEvent {
    pub kind: &'static str,
    pub phase: &'static str,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub percent: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes_per_second: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes_downloaded: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
}

pub(crate) fn emit_task(app: &AppHandle, event: TaskEvent) {
    let _ = app.emit("flow:task", event);
}

pub(crate) fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_local_data_dir().map_err(|error| error.to_string())
}

fn settings_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(data_dir(app)?.join("settings.json"))
}

fn read_settings(app: &AppHandle) -> Result<Settings, String> {
    let path = settings_file(app)?;
    if !path.exists() {
        return Ok(Settings::default());
    }
    let bytes = fs::read(path).map_err(|error| error.to_string())?;
    let mut settings: Settings = serde_json::from_slice(&bytes).map_err(|error| error.to_string())?;
    // Retired package folders are preserved. Select a remaining package without deleting user data.
    if settings.active_package == "comfyui" {
        settings.active_package = if settings.forge_neo_dir.as_ref().is_some_and(|path| PathBuf::from(path).join("launch.py").is_file()) {
            "forge-neo".into()
        } else if settings.amdgpu_dir.as_ref().is_some_and(|path| amdgpu::ready(&PathBuf::from(path))) { "amdgpu-forge".into() }
        else { "automatic1111".into() };
    }
    Ok(settings)
}

fn write_settings(app: &AppHandle, settings: &Settings) -> Result<(), String> {
    let path = settings_file(app)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let bytes = serde_json::to_vec_pretty(settings).map_err(|error| error.to_string())?;
    fs::write(path, bytes).map_err(|error| error.to_string())
}

pub(crate) fn activate_managed_forge_neo(app: &AppHandle, directory: &std::path::Path) -> Result<(), String> {
    let mut settings = read_settings(app)?;
    settings.forge_neo_dir = Some(directory.to_string_lossy().into_owned());
    settings.active_package = "forge-neo".to_owned();
    write_settings(app, &settings)
}

pub(crate) fn activate_amdgpu(app: &AppHandle, directory: &std::path::Path) -> Result<(), String> {
    let mut settings = read_settings(app)?;
    settings.amdgpu_dir = Some(directory.to_string_lossy().into_owned());
    settings.active_package = "amdgpu-forge".to_owned();
    write_settings(app, &settings)
}

pub(crate) fn installation_dir(app: &AppHandle) -> Result<PathBuf, String> {
    if let Some(saved) = read_settings(app)?.installation_dir {
        return Ok(paths::subprocess_path(&PathBuf::from(saved)));
    }
    let default = data_dir(app)?.join("packages");
    fs::create_dir_all(&default).map_err(|error| error.to_string())?;
    Ok(paths::subprocess_path(&default))
}

pub(crate) fn models_library_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let settings = read_settings(app)?;
    if let Some(saved) = settings.models_library_dir {
        return Ok(paths::subprocess_path(&PathBuf::from(saved)));
    }
    let fallback = installation_dir(app)?.join("sd-webui").join("models");
    // Preserve an existing library. When it is empty, adopt the imported
    // package's populated models directory (or its neighbouring sd-webui).
    if !model_manager::has_models(&fallback) {
        for saved in [settings.forge_neo_dir, settings.amdgpu_dir].into_iter().flatten() {
            let package = paths::subprocess_path(&PathBuf::from(saved));
            if let Some(library) = model_manager::discover_package_library(&package) {
                return Ok(paths::subprocess_path(&library));
            }
        }
    }
    Ok(fallback)
}

#[tauri::command]
fn set_models_library_dir(app: AppHandle, directory: String, webui: State<'_, installer::WebuiControl>, downloads: State<'_, Arc<civitai::DownloadControl>>) -> Result<(), String> {
    if webui.is_running() || downloads.is_running() { return Err("Остановите WebUI и загрузку моделей перед сменой библиотеки.".to_owned()); }
    let path = paths::subprocess_path(&PathBuf::from(directory.trim()));
    if !path.is_absolute() || !path.is_dir() { return Err("Выберите существующую абсолютную папку для моделей.".to_owned()); }
    let path = paths::subprocess_path(&path.canonicalize().map_err(|error| error.to_string())?);
    let mut settings = read_settings(&app)?;
    settings.models_library_dir = Some(path.to_string_lossy().into_owned());
    write_settings(&app, &settings)
}

pub(crate) fn active_package(app: &AppHandle) -> Result<String, String> {
    let saved = read_settings(app)?.active_package;
    Ok(if matches!(saved.as_str(), "forge-neo" | "amdgpu-forge") { saved } else { "automatic1111".to_owned() })
}

pub(crate) fn package_dir(app: &AppHandle) -> Result<PathBuf, String> {
    if active_package(app)? == "amdgpu-forge" {
        return read_settings(app)?.amdgpu_dir.map(PathBuf::from).map(|path| paths::subprocess_path(&path))
            .ok_or("AMDGPU Forge ещё не установлен.".to_owned());
    }
    if active_package(app)? == "forge-neo" {
        let saved = read_settings(app)?.forge_neo_dir.ok_or("Forge Neo ещё не подключён.")?;
        return Ok(paths::subprocess_path(&PathBuf::from(saved)));
    }
    Ok(installation_dir(app)?.join("sd-webui"))
}

fn active_package_installed(app: &AppHandle) -> Result<bool, String> {
    let directory = package_dir(app)?;
    if active_package(app)? == "amdgpu-forge" { return Ok(amdgpu::ready(&directory)); }
    if active_package(app)? == "forge-neo" {
        Ok(forge_neo_ready(app, &directory)?)
    } else {
        Ok(directory.join(".flow-installed.json").is_file())
    }
}

fn forge_neo_ready(app: &AppHandle, directory: &std::path::Path) -> Result<bool, String> {
    let managed = installation_dir(app)?.join("sd-webui-forge-neo");
    Ok(directory.join("launch.py").is_file()
        && directory.join("modules_forge").is_dir()
        && installer::venv_python(directory).is_file()
        && (directory != managed || directory.join(".flow-installed.json").is_file()))
}

pub(crate) fn webui_arguments(app: &AppHandle) -> Result<Vec<String>, String> {
    let settings = read_settings(app)?;
    if settings.active_package == "amdgpu-forge" { return Ok(settings.amdgpu_arguments); }
    Ok(if settings.active_package == "forge-neo" { settings.forge_neo_arguments } else { settings.webui_arguments })
}

pub(crate) fn sdxl_memory_profile(app: &AppHandle) -> Result<bool, String> {
    Ok(read_settings(app)?.sdxl_memory_profile)
}

pub(crate) fn civitai_token(app: &AppHandle) -> Result<String, String> {
    let saved = read_settings(app)?.civitai_token;
    if !saved.is_empty() { return Ok(saved); }
    Ok(std::env::var("CIVITAI_API_KEY").unwrap_or_default())
}

#[tauri::command]
fn get_state(app: AppHandle, webui: State<'_, installer::WebuiControl>) -> Result<AppState, String> {
    let parent = installation_dir(&app)?;
    let settings = read_settings(&app)?;
    let package = parent.join("sd-webui");
    let marker = package.join(".flow-installed.json");
    let mut packages = Vec::new();
    if marker.is_file() {
        let version = fs::read(&marker)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
            .and_then(|value| value.get("version").and_then(serde_json::Value::as_str).map(str::to_owned))
            .unwrap_or_else(|| "Установлен".to_owned());
        let running = webui.is_running() && webui.package_id().as_deref() == Some("automatic1111");
        packages.push(PackageInfo {
            id: "automatic1111".to_owned(),
            name: "AUTOMATIC1111 WebUI".to_owned(),
            version,
            path: package.to_string_lossy().into_owned(),
            running,
            stopping: running && webui.is_stopping(),
            stopped: webui.was_stopped() && webui.package_id().as_deref() == Some("automatic1111"),
            ready_url: if running { webui.ready_url() } else { None },
            active: settings.active_package == "automatic1111" || settings.active_package.is_empty(),
            managed: true,
            has_rollback: maintenance::has_rollback(&app, "automatic1111"),
        });
    }
    if let Some(path) = settings.forge_neo_dir {
        let directory = paths::subprocess_path(&PathBuf::from(path));
        if forge_neo_ready(&app, &directory)? {
            let running = webui.is_running() && webui.package_id().as_deref() == Some("forge-neo");
            packages.push(PackageInfo {
                id: "forge-neo".to_owned(),
                name: "Stable Diffusion WebUI Forge – Neo".to_owned(),
                version: fs::read(directory.join(".flow-installed.json")).ok()
                    .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
                    .and_then(|value| value.get("version").and_then(serde_json::Value::as_str).map(str::to_owned))
                    .unwrap_or_else(|| "Подключён".to_owned()),
                path: directory.to_string_lossy().into_owned(),
                running,
                stopping: running && webui.is_stopping(),
                stopped: webui.was_stopped() && webui.package_id().as_deref() == Some("forge-neo"),
                ready_url: if running { webui.ready_url() } else { None },
                active: settings.active_package == "forge-neo",
                managed: directory == parent.join("sd-webui-forge-neo") && directory.join(".flow-installed.json").is_file(),
                has_rollback: maintenance::has_rollback(&app, "forge-neo"),
            });
        }
    }
    if let Some(path) = settings.amdgpu_dir {
        let directory = paths::subprocess_path(&PathBuf::from(path));
        if amdgpu::ready(&directory) {
            let running = webui.is_running() && webui.package_id().as_deref() == Some("amdgpu-forge");
            let version = fs::read(directory.join(".flow-installed.json")).ok()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                .and_then(|value| value["version"].as_str().map(str::to_owned)).unwrap_or_default();
            packages.push(PackageInfo { id: "amdgpu-forge".into(), name: "WebUI AMDGPU Forge · DirectML".into(), version,
                path: directory.to_string_lossy().into_owned(), running,
                stopping: running && webui.is_stopping(),
                stopped: webui.was_stopped() && webui.package_id().as_deref() == Some("amdgpu-forge"),
                ready_url: if running { webui.ready_url() } else { None },
                active: settings.active_package == "amdgpu-forge", managed: true, has_rollback: maintenance::has_rollback(&app, "amdgpu-forge") });
        }
    }
    let token = civitai_token(&app)?;
    Ok(AppState {
        packages,
        has_civitai_token: !token.is_empty(),
        models_path: civitai::models_directory(&app)?.to_string_lossy().into_owned(),
        installation_dir: parent.to_string_lossy().into_owned(),
        models_library_dir: models_library_dir(&app)?.to_string_lossy().into_owned(),
    })
}

#[tauri::command]
fn set_installation_dir(
    app: AppHandle,
    directory: String,
    installs: State<'_, Arc<installer::InstallControl>>,
    webui: State<'_, installer::WebuiControl>,
    downloads: State<'_, Arc<civitai::DownloadControl>>,
) -> Result<(), String> {
    if installs.is_running() || webui.is_running() || downloads.is_running() {
        return Err("Дождитесь завершения установки, работы WebUI или загрузки модели перед сменой папки.".to_owned());
    }
    let path = paths::subprocess_path(&PathBuf::from(directory.trim()));
    // The dialog returns an existing directory. Recheck in Rust before persisting it.
    if !path.is_absolute() || !path.is_dir() {
        return Err("Выберите существующую абсолютную папку установки.".to_owned());
    }
    let normalized = paths::subprocess_path(&path.canonicalize().map_err(|error| error.to_string())?);
    let mut settings = read_settings(&app)?;
    settings.installation_dir = Some(normalized.to_string_lossy().into_owned());
    write_settings(&app, &settings)
}

#[tauri::command]
fn register_forge_neo(app: AppHandle, directory: String, webui: State<'_, installer::WebuiControl>, installs: State<'_, Arc<installer::InstallControl>>, downloads: State<'_, Arc<civitai::DownloadControl>>) -> Result<(), String> {
    if webui.is_running() || installs.is_running() || downloads.is_running() {
        return Err("Дождитесь завершения текущего процесса перед подключением Forge Neo.".to_owned());
    }
    let path = paths::subprocess_path(&PathBuf::from(directory.trim()));
    if !path.is_absolute() || !path.is_dir() { return Err("Выберите папку установленного Forge Neo.".to_owned()); }
    let path = paths::subprocess_path(&path.canonicalize().map_err(|error| error.to_string())?);
    if !path.join("launch.py").is_file() || !path.join("modules_forge").is_dir() || !installer::venv_python(&path).is_file() {
        return Err("В папке не найдены launch.py, modules_forge и готовое окружение venv Forge Neo.".to_owned());
    }
    let mut settings = read_settings(&app)?;
    if settings.models_library_dir.is_none() {
        let fallback = installation_dir(&app)?.join("sd-webui/models");
        if !model_manager::has_models(&fallback) {
            settings.models_library_dir = model_manager::discover_package_library(&path)
                .map(|library| paths::subprocess_path(&library).to_string_lossy().into_owned());
        }
    }
    settings.forge_neo_dir = Some(path.to_string_lossy().into_owned());
    settings.active_package = "forge-neo".to_owned();
    write_settings(&app, &settings)
}

#[tauri::command]
fn select_package(app: AppHandle, package_id: String, webui: State<'_, installer::WebuiControl>, downloads: State<'_, Arc<civitai::DownloadControl>>) -> Result<(), String> {
    if webui.is_running() || downloads.is_running() { return Err("Остановите WebUI и загрузку модели перед сменой активного пакета.".to_owned()); }
    let directory = if package_id == "forge-neo" {
        read_settings(&app)?.forge_neo_dir.map(PathBuf::from).ok_or("Forge Neo ещё не подключён.")?
    } else if package_id == "amdgpu-forge" {
        read_settings(&app)?.amdgpu_dir.map(PathBuf::from).ok_or("AMDGPU Forge ещё не установлен.")?
    } else if package_id == "automatic1111" {
        installation_dir(&app)?.join("sd-webui")
    } else { return Err("Неизвестный пакет.".to_owned()); };
    let ready = if package_id == "amdgpu-forge" { amdgpu::ready(&directory) }
        else if package_id == "forge-neo" { forge_neo_ready(&app, &directory)? }
        else { directory.join("launch.py").is_file() };
    if !ready { return Err("Пакет не найден или установка ещё не завершена.".to_owned()); }
    let mut settings = read_settings(&app)?;
    settings.active_package = package_id;
    write_settings(&app, &settings)
}

#[tauri::command]
fn save_civitai_token(app: AppHandle, token: String) -> Result<(), String> {
    if token.len() > 512 {
        return Err("Некорректный API-ключ.".to_owned());
    }
    let mut settings = read_settings(&app)?;
    settings.civitai_token = token.trim().to_owned();
    write_settings(&app, &settings)
}

#[tauri::command]
fn get_onboarding_complete(app: AppHandle) -> Result<bool, String> {
    let mut settings = read_settings(&app)?;
    // Existing installations with a saved key have already configured Civitai.
    if !settings.onboarding_complete && settings.onboarding_stage == 0 && !settings.civitai_token.is_empty() {
        settings.onboarding_complete = true;
        write_settings(&app, &settings)?;
    }
    Ok(settings.onboarding_complete)
}

#[tauri::command]
fn get_onboarding_stage(app: AppHandle) -> Result<u8, String> {
    if get_onboarding_complete(app.clone())? { return Ok(3); }
    let mut settings = read_settings(&app)?;
    if settings.onboarding_stage >= 1 {
        let installed = active_package_installed(&app).unwrap_or(false);
        let stage = pending_onboarding_stage(settings.onboarding_stage, installed);
        if settings.onboarding_stage != stage {
            settings.onboarding_stage = stage;
            write_settings(&app, &settings)?;
        }
    }
    Ok(settings.onboarding_stage.min(2))
}

fn pending_onboarding_stage(stage: u8, installed: bool) -> u8 {
    if stage == 0 { 0 } else if installed { 2 } else { 1 }
}

#[tauri::command]
fn save_onboarding_token(app: AppHandle, token: Option<String>) -> Result<(), String> {
    let mut settings = read_settings(&app)?;
    apply_onboarding_token(&mut settings, token)?;
    write_settings(&app, &settings)
}

fn apply_onboarding_token(settings: &mut Settings, token: Option<String>) -> Result<(), String> {
    if let Some(token) = token {
        let token = token.trim();
        if token.is_empty() || token.len() > 512 || token.chars().any(char::is_whitespace) {
            return Err("Введите корректный API-ключ без пробелов.".to_owned());
        }
        settings.civitai_token = token.to_owned();
    }
    settings.onboarding_stage = 1;
    Ok(())
}

#[tauri::command]
fn finish_onboarding(app: AppHandle) -> Result<(), String> {
    let mut settings = read_settings(&app)?;
    if settings.onboarding_stage != 2
        || !active_package_installed(&app)? {
        return Err("Сначала завершите установку WebUI и выбор модели.".to_owned());
    }
    settings.onboarding_complete = true;
    settings.onboarding_stage = 3;
    write_settings(&app, &settings)
}

#[tauri::command]
fn open_civitai_site(app: AppHandle) -> Result<(), String> {
    app.opener().open_url("https://civitai.red/", None::<&str>).map_err(|error| error.to_string())
}

#[tauri::command]
fn open_discord_server(app: AppHandle) -> Result<(), String> {
    app.opener().open_url("https://discord.gg/2TdJTDtsA8", None::<&str>).map_err(|error| error.to_string())
}

#[tauri::command]
fn open_diagnostic_source(app: AppHandle, url: String) -> Result<(), String> {
    const SOURCES: &[&str] = &[
        "https://pypi.org/project/torch-directml/",
        "https://docs.nvidia.com/deploy/cuda-compatibility/minor-version-compatibility.html",
        "https://support.microsoft.com/en-gb/windows/hardware/drivers/error-codes-in-device-manager-in-windows",
        "https://www.asus.com/support/faq/1047107/",
        "https://docs.pytorch.org/docs/stable/notes/cuda.html#memory-management",
        "https://learn.microsoft.com/en-us/windows/win32/debug/system-error-codes--1300-1699-",
        "https://learn.microsoft.com/en-us/windows/win32/debug/system-error-codes--0-499-",
        "https://developer.civitai.com/site/guide/errors",
        "https://docs.rs/reqwest/0.12/reqwest/blocking/struct.ClientBuilder.html#method.timeout",
    ];
    if !SOURCES.contains(&url.as_str()) {
        return Err("Можно открыть только проверенный источник диагностики.".to_owned());
    }
    app.opener().open_url(url, None::<&str>).map_err(|error| error.to_string())
}

#[tauri::command]
fn get_webui_arguments(app: AppHandle) -> Result<Vec<String>, String> {
    webui_arguments(&app)
}

#[tauri::command]
fn save_webui_arguments(app: AppHandle, arguments: Vec<String>) -> Result<Vec<String>, String> {
    installer::parse_webui_arguments(&arguments)?;
    let normalized: Vec<String> = arguments.into_iter().map(|argument| argument.trim().to_owned()).collect();
    let mut settings = read_settings(&app)?;
    if settings.active_package == "amdgpu-forge" { amdgpu::arguments(installer::parse_webui_arguments(&normalized)?)?; settings.amdgpu_arguments = normalized.clone(); }
    else if settings.active_package == "forge-neo" { settings.forge_neo_arguments = normalized.clone(); }
    else { settings.webui_arguments = normalized.clone(); }
    write_settings(&app, &settings)?;
    Ok(normalized)
}

#[tauri::command]
fn get_webui_settings(app: AppHandle) -> Result<WebuiSettings, String> {
    let settings = read_settings(&app)?;
    Ok(WebuiSettings { arguments: webui_arguments(&app)?, sdxl_memory_profile: settings.sdxl_memory_profile })
}

#[tauri::command]
fn save_webui_settings(app: AppHandle, settings: WebuiSettings) -> Result<WebuiSettings, String> {
    installer::parse_webui_arguments(&settings.arguments)?;
    let mut saved = read_settings(&app)?;
    let arguments: Vec<String> = settings.arguments.into_iter().map(|argument| argument.trim().to_owned()).collect();
    if saved.active_package == "amdgpu-forge" { amdgpu::arguments(installer::parse_webui_arguments(&arguments)?)?; saved.amdgpu_arguments = arguments; }
    else if saved.active_package == "forge-neo" { saved.forge_neo_arguments = arguments; }
    else { saved.webui_arguments = arguments; }
    saved.sdxl_memory_profile = settings.sdxl_memory_profile;
    write_settings(&app, &saved)?;
    Ok(WebuiSettings { arguments: webui_arguments(&app)?, sdxl_memory_profile: saved.sdxl_memory_profile })
}

#[tauri::command]
fn set_page(page: String) {
    discord::set_page(&page);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(windows)]
    configure_webview2();
    tauri::Builder::default()
        .plugin(tauri_plugin_window_state::Builder::new()
            .with_state_flags(tauri_plugin_window_state::StateFlags::SIZE
                | tauri_plugin_window_state::StateFlags::POSITION
                | tauri_plugin_window_state::StateFlags::MAXIMIZED
                | tauri_plugin_window_state::StateFlags::FULLSCREEN)
            .build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(Arc::new(installer::InstallControl::default()))
        .manage(installer::WebuiControl::default())
        .manage(Arc::new(civitai::DownloadControl::default()))
        .manage(Arc::new(prompt_assistant::PromptControl::default()))
        .manage(Arc::new(ollama::OllamaControl::default()))
        .setup(|app| {
            generation::start_completion_monitor(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            ollama::install_ollama,
            ollama::get_ollama_install_status,
            ollama::cancel_ollama_install,
            reference_check::check_generation_reference,
            prompt_assistant::list_prompt_models,
            prompt_assistant::assist_prompt,
            prompt_assistant::cancel_prompt,
            prompt_assistant::copy_prompt_text,
            prompt_assistant::open_prompt_setup,
            gpu_diagnostics::get_gpu_diagnostics,
            amdgpu::install_amdgpu_forge,
            get_state,
            get_webui_status,
            set_installation_dir,
            set_models_library_dir,
            register_forge_neo,
            select_package,
            save_civitai_token,
            get_onboarding_complete,
            get_onboarding_stage,
            save_onboarding_token,
            finish_onboarding,
            open_civitai_site,
            open_discord_server,
            open_diagnostic_source,
            get_webui_arguments,
            save_webui_arguments,
            get_webui_settings,
            save_webui_settings,
            gallery::list_gallery_images,
            generation::get_generation_progress,
            gallery::get_gallery_image_details,
            gallery::copy_gallery_image,
            gallery::delete_gallery_images,
            set_page,
            installer::install_forge_neo_web_ui,
            installer::cancel_install,
            installer::launch_web_ui,
            installer::stop_web_ui,
            installer::open_web_ui,
            installer::check_xformers,
            installer::install_xformers,
            maintenance::get_preflight,
            maintenance::check_package,
            maintenance::repair_package,
            maintenance::update_package,
            maintenance::rollback_package,
            maintenance::check_flow_update,
            maintenance::open_flow_releases,
            maintenance::link_package_models,
            civitai::search_models,
            civitai::get_starter_model,
            civitai::download_model,
            civitai::get_download_destination,
            model_manager::get_model_folders,
            model_manager::add_model_folder,
            model_manager::remove_model_folder,
            civitai::pause_download,
            civitai::cancel_download,
            civitai::list_downloads,
            civitai::delete_download,
            model_manager::list_installed_models,
            model_manager::delete_installed_model,
            model_manager::inspect_model_import,
            model_manager::import_model_file,
            workspace::get_model_profiles,
            workspace::save_model_profile,
            workspace::generate_with_profile,
            workspace::get_storage_report,
            civitai::get_preview
        ])
        .build(tauri::generate_context!())
        .expect("failed to run Flow")
        .run(|app, event| { if matches!(event, tauri::RunEvent::Exit) { ollama::shutdown(app); } });
}

#[cfg(windows)]
fn configure_webview2() {
    // Optional diagnostic switch for software rendering of Flow's main window.
    let requested = std::env::var("FLOW_WEBVIEW2_SOFTWARE_RENDERING").as_deref() == Ok("1")
        || std::env::args_os().any(|argument| argument.to_string_lossy() == "--flow-software-rendering");
    if !requested { return; }
    let current = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").unwrap_or_default();
    if current.split_whitespace().any(|argument| argument == "--disable-gpu") { return; }
    let flags = if current.trim().is_empty() { "--disable-gpu".to_owned() }
        else { format!("{} --disable-gpu", current.trim()) };
    std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", flags);
}

#[cfg(test)]
mod onboarding_tests {
    use super::{apply_onboarding_token, pending_onboarding_stage, Settings};

    #[test]
    fn api_key_step_does_not_finish_onboarding() {
        let mut settings = Settings::default();
        apply_onboarding_token(&mut settings, Some(" sample-key ".to_owned())).unwrap();
        assert_eq!(settings.onboarding_stage, 1);
        assert!(!settings.onboarding_complete);
        assert_eq!(settings.civitai_token, "sample-key");
    }

    #[test]
    fn skipping_key_waits_for_installation() {
        let mut skipped = Settings::default();
        apply_onboarding_token(&mut skipped, None).unwrap();
        assert_eq!(skipped.onboarding_stage, 1);
        assert!(!skipped.onboarding_complete);
        assert!(skipped.civitai_token.is_empty());
    }

    #[test]
    fn model_step_requires_completed_webui_installation() {
        assert_eq!(pending_onboarding_stage(0, true), 0);
        assert_eq!(pending_onboarding_stage(1, false), 1);
        assert_eq!(pending_onboarding_stage(1, true), 2);
        assert_eq!(pending_onboarding_stage(2, false), 1);
    }

    #[test]
    fn invalid_key_does_not_complete_onboarding() {
        let mut settings = Settings::default();
        assert!(apply_onboarding_token(&mut settings, Some("  ".to_owned())).is_err());
        assert!(!settings.onboarding_complete);
    }
}

