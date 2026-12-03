use std::net::TcpStream;
use std::process::{Child, Command};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{Manager, RunEvent};

struct SidecarState(Mutex<Option<Child>>);

fn backend_reachable() -> bool {
    TcpStream::connect_timeout(
        &"127.0.0.1:8787".parse().expect("valid socket addr"),
        Duration::from_millis(250),
    )
    .is_ok()
}

fn spawn_harness_backend() -> Option<Child> {
    if backend_reachable() {
        return None;
    }
    if let Ok(child) = Command::new("trussium-agent")
        .args(["ui", "--host", "127.0.0.1", "--port", "8787"])
        .spawn()
    {
        return Some(child);
    }
    Command::new("uv")
        .args(["run", "trussium-agent", "ui", "--host", "127.0.0.1", "--port", "8787"])
        .spawn()
        .ok()
}

#[tauri::command]
fn harness_health() -> bool {
    backend_reachable()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(SidecarState(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![harness_health])
        .setup(|app| {
            let child = spawn_harness_backend();
            if let Some(state) = app.try_state::<SidecarState>() {
                if let Ok(mut guard) = state.0.lock() {
                    *guard = child;
                }
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Trussium Agent Harness desktop app");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            if let Some(state) = app_handle.try_state::<SidecarState>() {
                if let Ok(mut guard) = state.0.lock() {
                    if let Some(mut child) = guard.take() {
                        let _ = child.kill();
                        let _ = child.wait();
                    }
                }
            }
        }
    });
}
