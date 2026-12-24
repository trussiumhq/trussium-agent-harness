#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs::{self, File};
use std::process::{Command, Stdio};
use tauri::Manager;

#[tauri::command]
fn app_name() -> &'static str {
    "Trussium Agent Harness"
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![app_name])
        .setup(|app| {
            // Development uses the separately started Harness service. A
            // packaged app owns its first-run setup and local worker pairing.
            if cfg!(debug_assertions)
                || std::env::var("TRUSSIUM_DESKTOP_SKIP_SETUP").as_deref() == Ok("1")
            {
                return Ok(());
            }

            let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
                .map(std::path::PathBuf::from)
                .ok_or_else(|| {
                    std::io::Error::other("the current user home directory could not be determined")
                })?;
            let workspace = home.join("Trussium Workspace");
            fs::create_dir_all(&workspace)?;

            let native_resources = app.path().resource_dir()?.join("resources").join("native");
            let backend_name = if cfg!(windows) {
                "trussium-agent-harness.exe"
            } else {
                "trussium-agent-harness"
            };
            let backend = if cfg!(target_os = "macos") {
                native_resources
                    .join("macos")
                    .join(if cfg!(target_arch = "aarch64") {
                        "arm64"
                    } else {
                        "x86_64"
                    })
                    .join(backend_name)
            } else {
                native_resources.join(backend_name)
            };
            let worker_label = if cfg!(target_os = "macos") {
                if cfg!(target_arch = "aarch64") {
                    "arm64"
                } else {
                    "x86_64"
                }
            } else if cfg!(target_os = "windows") {
                "windows-x86_64"
            } else {
                "linux-x86_64"
            };
            let worker_directory = native_resources.join("mcp-sandbox").join(worker_label);
            if !backend.is_file() || !worker_directory.is_dir() {
                return Err(std::io::Error::other(format!(
                    "Native Harness resources are incomplete (backend: {}, worker: {}).",
                    backend.display(),
                    worker_directory.display()
                ))
                .into());
            }

            let log_dir = home.join(".trussium");
            fs::create_dir_all(&log_dir)?;
            let log_path = log_dir.join("desktop-startup.log");
            let stdout = File::create(&log_path)?;
            let stderr = stdout.try_clone()?;
            let status = Command::new(backend)
                .arg("setup")
                .env("TRUSSIUM_BUNDLED_WORKER_DIR", worker_directory)
                .env("TRUSSIUM_INSTALL_WORKSPACE", workspace)
                .env("TRUSSIUM_SETUP_NO_OPEN", "1")
                .stdin(Stdio::null())
                .stdout(Stdio::from(stdout))
                .stderr(Stdio::from(stderr))
                .status()?;
            if !status.success() {
                return Err(std::io::Error::other(format!(
                    "Harness first-run setup failed. See {} for details.",
                    log_path.display()
                ))
                .into());
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Trussium Agent Harness");
}
