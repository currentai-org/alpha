//! Alpha's desktop shell: a window, and the server behind it. The server is Alpha's ordinary one, run by the
//! bundled Node on 127.0.0.1 (desktop/server/main.mjs); the window shows it like a browser would. No page
//! can call into this program: it defines no commands and grants no capabilities (tauri.conf.json).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod secrets;
mod server;
mod window;

use server::Server;
use tauri::{Manager, RunEvent};

fn main() {
    let app = tauri::Builder::default()
        // First, so a second launch shows the open window and does nothing else.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _folder| {
            if let Some(window) = app.get_webview_window(window::MAIN) {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .setup(|app| {
            window::open_main(app.handle())?;
            let server = Server::new(app.handle())?;
            app.manage(server);
            let handle = app.handle().clone();
            std::thread::spawn(move || handle.state::<Server>().run(&handle));
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Alpha could not start its window");

    app.run(|app, event| {
        if let RunEvent::Exit = event {
            if let Some(server) = app.try_state::<Server>() {
                server.quit();
            }
        }
    });
}
