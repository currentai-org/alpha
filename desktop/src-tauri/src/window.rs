//! What the windows may show and where links go. Only Alpha's own server is shown here; every other
//! address opens in the person's browser.
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use tauri::webview::{DownloadEvent, NewWindowResponse, WebviewWindowBuilder};
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindow, Wry};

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

/// The page a plugin's UI is framed in: the one page the server has under its other name (desktop/server/gate.mjs).
/// WebKit asks about frames as it does about the window.
fn is_sandbox(url: &Url, origin: &str) -> bool {
    let other_name = origin.replacen("127.0.0.1", "localhost", 1);
    url.path() == "/chat/api/mcp-apps/sandbox" && url.origin().ascii_serialization() == other_name
}

fn place(url: &Url, origin: Option<&str>) -> Place {
    let own_page = match url.scheme() {
        "tauri" => true,
        "http" => url.host_str() == Some("tauri.localhost"),
        "about" => matches!(url.path(), "blank" | "srcdoc"),
        _ => false,
    };
    // `blob:` keeps the origin of the page that made it, so this covers the files Alpha offers to save.
    if own_page || origin.is_some_and(|origin| url.origin().ascii_serialization() == origin || is_sandbox(url, origin)) {
        return Place::Here;
    }
    match url.scheme() {
        "http" | "https" | "mailto" => Place::Browser,
        _ => Place::Nowhere,
    }
}

fn sort(app: &AppHandle, url: &Url) -> Place {
    place(url, app.try_state::<Server>().and_then(|server| server.origin()).as_deref())
}

/// The addresses in Alpha that send the window on to a service's own sign-in page.
fn starts_sign_in(url: &Url) -> bool {
    url.path().starts_with("/chat/api/connectors/") && url.path().ends_with("/connect")
}

/// macOS asks about a link's address first and for its new window second, and only if the address was allowed.
const ASKS_BEFORE_NEW_WINDOWS: bool = cfg!(target_os = "macos");

/// What to do when the window, or a frame in it, goes to an address: on WebKit nothing says which. An outside one
/// is not opened in the browser, or a plugin's frame could open pages there with no question. Alpha's own links ask
/// for a new window instead, which a plugin's frame cannot. A sign-in is the exception: the window itself is sent
/// on, straight from Alpha's own address.
///
/// Where a link's new window is asked about here first, an outside address has to be let through. A frame then
/// shows what its page's policy lets it, and `stay_home` answers for the window.
fn next(place: Place, from_sign_in: bool, asks_before_new_windows: bool) -> Place {
    match place {
        Place::Browser if from_sign_in => Place::Browser,
        Place::Browser if asks_before_new_windows => Place::Here,
        Place::Browser => Place::Nowhere,
        place => place,
    }
}

/// Bring a window that has gone to another site back to Alpha. Page loads are the window's own, never a frame's.
fn stay_home(window: &WebviewWindow, url: &Url) {
    let origin = window.try_state::<Server>().and_then(|server| server.origin());
    if place(url, origin.as_deref()) == Place::Here {
        return;
    }
    if let Some(home) = origin.and_then(|origin| Url::parse(&origin).ok()) {
        let _ = window.navigate(home);
    }
}

fn with_rules<'a>(app: &AppHandle, builder: WebviewWindowBuilder<'a, Wry, AppHandle>) -> WebviewWindowBuilder<'a, Wry, AppHandle> {
    let (nav, new) = (app.clone(), app.clone());
    let signing_in = AtomicBool::new(false);
    builder
        .on_navigation(move |url| {
            let place = sort(&nav, url);
            let from_sign_in = signing_in.swap(place == Place::Here && starts_sign_in(url), Ordering::Relaxed);
            match next(place, from_sign_in, ASKS_BEFORE_NEW_WINDOWS) {
                Place::Here => true,
                Place::Browser => {
                    let _ = opener::open_browser(url.as_str());
                    false
                }
                Place::Nowhere => false,
            }
        })
        .on_new_window(move |url, features| {
            match sort(&new, &url) {
                Place::Here => {}
                Place::Browser => {
                    let _ = opener::open_browser(url.as_str());
                    return NewWindowResponse::Deny;
                }
                Place::Nowhere => return NewWindowResponse::Deny,
            }
            static OPENED: AtomicUsize = AtomicUsize::new(0);
            let label = format!("page-{}", OPENED.fetch_add(1, Ordering::Relaxed));
            let blank = WebviewUrl::External(Url::parse("about:blank").expect("a constant address"));
            match with_rules(&new, WebviewWindowBuilder::new(&new, label, blank)).window_features(features).title("Alpha").build() {
                Ok(window) => NewWindowResponse::Create { window },
                Err(_) => NewWindowResponse::Deny,
            }
        })
        .on_page_load(|window, page| stay_home(&window, page.url()))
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
    fn of_the_servers_other_name_only_the_page_that_frames_a_plugin_is_shown() {
        let page = "/chat/api/mcp-apps/sandbox";
        assert_eq!(goes(&format!("http://localhost:4100{page}?csp=%7B%7D"), ORIGIN), Place::Here);
        for other in ["http://localhost:4100/", "http://localhost:4100/chat/api/mcp-apps/pills", "http://localhost:4101/chat/api/mcp-apps/sandbox"] {
            assert_eq!(goes(other, ORIGIN), Place::Browser, "{other}");
        }
        assert_eq!(goes(&format!("http://localhost:4100{page}"), None), Place::Browser);
    }

    #[test]
    fn an_address_a_frame_goes_to_never_opens_the_browser() {
        for asks_first in [false, true] {
            for url in ["https://example.org/", "mailto:a@example.org", "file:///etc/passwd", "http://127.0.0.1:4100/chat"] {
                assert_ne!(next(goes(url, ORIGIN), false, asks_first), Place::Browser, "{url}");
            }
        }
    }

    #[test]
    fn a_links_address_is_let_through_where_its_new_window_is_asked_about_second() {
        assert_eq!(next(goes("https://example.org/", ORIGIN), false, true), Place::Here);
        assert_eq!(next(goes("file:///etc/passwd", ORIGIN), false, true), Place::Nowhere);
        assert_eq!(next(goes("https://example.org/", ORIGIN), false, false), Place::Nowhere);
    }

    #[test]
    fn a_plugins_sign_in_page_opens_in_the_browser() {
        let goes_on = |url: &str| starts_sign_in(&Url::parse(url).unwrap());
        assert!(goes_on("http://127.0.0.1:4100/chat/api/connectors/mcp/6b2c/connect"));
        assert!(!goes_on("http://127.0.0.1:4100/chat/api/connectors/mcp/callback"));
        for asks_first in [false, true] {
            assert_eq!(next(goes("https://example.org/authorize", ORIGIN), true, asks_first), Place::Browser);
            assert_eq!(next(goes("file:///etc/passwd", ORIGIN), true, asks_first), Place::Nowhere);
        }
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
