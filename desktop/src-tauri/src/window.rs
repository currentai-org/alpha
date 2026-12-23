//! What the windows may show and where links go. Only Alpha's own server is shown here; every other
//! address opens in the person's browser.
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use tauri::webview::{DownloadEvent, NewWindowResponse, WebviewWindowBuilder};
use tauri::{AppHandle, Manager, Url, WebviewUrl, Wry};

use crate::server::Server;

pub const MAIN: &str = "main";

/// The window's size, kept inside a small screen: a larger one would open with its left edge out of reach.
fn first_size(screen: Option<(f64, f64)>) -> (f64, f64) {
    const TITLE_BAR: f64 = 40.0;
    let (width, height) = screen.unwrap_or((f64::MAX, f64::MAX));
    (width.clamp(420.0, 1200.0), (height - TITLE_BAR).clamp(480.0, 820.0))
}

pub fn open_main(app: &AppHandle) -> tauri::Result<()> {
    let screen = app.primary_monitor().ok().flatten().map(|monitor| {
        let area = monitor.work_area().size.to_logical::<f64>(monitor.scale_factor());
        (area.width, area.height)
    });
    let (width, height) = first_size(screen);
    with_rules(app, WebviewWindowBuilder::new(app, MAIN, WebviewUrl::App("index.html".into())))
        .title("Alpha")
        .inner_size(width, height)
        .min_inner_size(420.0, 480.0)
        .center()
        .build()?;
    Ok(())
}

/// The first page is the bundled ui/index.html, which also shows why a start failed.
pub fn show_problem(app: &AppHandle, kind: &str, detail: &str) {
    let Some(window) = app.get_webview_window(MAIN) else { return };
    let page = if cfg!(windows) { "http://tauri.localhost/index.html" } else { "tauri://localhost/index.html" };
    let mut url = Url::parse(page).expect("a constant address");
    // The fragment, because it goes to no server and the page can only read it as text.
    let problem = serde_json::json!({ "problem": kind, "detail": detail }).to_string();
    url.set_fragment(Some(&problem.replace('%', "%25")));
    let _ = window.navigate(url);
}

#[derive(Debug, PartialEq)]
enum Place {
    Here,
    Browser,
    Nowhere,
}

fn place(url: &Url, origin: Option<&str>) -> Place {
    let own_page = match url.scheme() {
        "tauri" => true,
        "http" => url.host_str() == Some("tauri.localhost"),
        "about" => matches!(url.path(), "blank" | "srcdoc"),
        _ => false,
    };
    // `blob:` keeps the origin of the page that made it, so this covers the files Alpha offers to save.
    if own_page || origin.is_some_and(|origin| url.origin().ascii_serialization() == origin) {
        return Place::Here;
    }
    match url.scheme() {
        "http" | "https" | "mailto" => Place::Browser,
        _ => Place::Nowhere,
    }
}

fn sort(app: &AppHandle, url: &Url) -> Place {
    let place = place(url, app.try_state::<Server>().and_then(|server| server.origin()).as_deref());
    if place == Place::Browser {
        let _ = opener::open_browser(url.as_str());
    }
    place
}

fn with_rules<'a>(app: &AppHandle, builder: WebviewWindowBuilder<'a, Wry, AppHandle>) -> WebviewWindowBuilder<'a, Wry, AppHandle> {
    let (nav, new) = (app.clone(), app.clone());
    builder
        .on_navigation(move |url| sort(&nav, url) == Place::Here)
        .on_new_window(move |url, features| {
            if sort(&new, &url) != Place::Here {
                return NewWindowResponse::Deny;
            }
            static OPENED: AtomicUsize = AtomicUsize::new(0);
            let label = format!("page-{}", OPENED.fetch_add(1, Ordering::Relaxed));
            let blank = WebviewUrl::External(Url::parse("about:blank").expect("a constant address"));
            match with_rules(&new, WebviewWindowBuilder::new(&new, label, blank)).window_features(features).title("Alpha").build() {
                Ok(window) => NewWindowResponse::Create { window },
                Err(_) => NewWindowResponse::Deny,
            }
        })
        .on_download(|webview, event| {
            if let DownloadEvent::Requested { destination, .. } = event {
                match webview.path().download_dir() {
                    Ok(folder) => *destination = free_name(&folder, destination),
                    Err(_) => return false,
                }
            }
            true
        })
}

/// Where to save a file so that nothing already in the folder is replaced.
fn free_name(folder: &Path, suggested: &Path) -> PathBuf {
    let name = Path::new(suggested.file_name().unwrap_or("Alpha download".as_ref()));
    let stem = name.file_stem().unwrap_or_default().to_string_lossy();
    let extension = name.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    (1..)
        .map(|n| if n == 1 { folder.join(name) } else { folder.join(format!("{stem} ({n}){extension}")) })
        .find(|path| !path.exists())
        .expect("some number is free")
}

#[cfg(test)]
mod tests {
    use super::*;

    const ORIGIN: Option<&str> = Some("http://127.0.0.1:4100");

    fn goes(url: &str, origin: Option<&str>) -> Place {
        place(&Url::parse(url).unwrap(), origin)
    }

    #[test]
    fn only_the_apps_own_server_is_shown_in_the_window() {
        assert_eq!(goes("http://127.0.0.1:4100/settings", ORIGIN), Place::Here);
        assert_eq!(goes("blob:http://127.0.0.1:4100/3f", ORIGIN), Place::Here);
        assert_eq!(goes("about:srcdoc", ORIGIN), Place::Here);
        assert_eq!(goes("http://127.0.0.1:4101/", ORIGIN), Place::Browser);
        assert_eq!(goes("http://localhost:4100/", ORIGIN), Place::Browser);
        assert_eq!(goes("https://example.org/", ORIGIN), Place::Browser);
        assert_eq!(goes("blob:https://example.org/3f", ORIGIN), Place::Nowhere);
        assert_eq!(goes("http://127.0.0.1:4100/", None), Place::Browser);
    }

    #[test]
    fn a_link_cannot_open_a_local_file_or_another_program() {
        for url in ["file:///etc/passwd", "javascript:alert(1)", "data:text/html,x", "ms-settings:privacy", "vscode://x"] {
            assert_eq!(goes(url, ORIGIN), Place::Nowhere, "{url}");
        }
    }

    #[test]
    fn the_first_window_fits_a_small_screen() {
        assert_eq!(first_size(Some((1024.0, 700.0))), (1024.0, 660.0));
        assert_eq!(first_size(Some((2560.0, 1440.0))), (1200.0, 820.0));
        assert_eq!(first_size(None), (1200.0, 820.0));
    }

    #[test]
    fn a_download_never_replaces_a_file() {
        let folder = std::env::temp_dir().join(format!("alpha-desktop-test-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        assert_eq!(free_name(&folder, Path::new("/elsewhere/chat.json")), folder.join("chat.json"));
        std::fs::write(folder.join("chat.json"), "").unwrap();
        assert_eq!(free_name(&folder, Path::new("chat.json")), folder.join("chat (2).json"));
        std::fs::remove_dir_all(&folder).unwrap();
    }
}
