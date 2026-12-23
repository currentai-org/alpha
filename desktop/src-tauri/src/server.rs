//! Runs the server and answers what it asks for. Messages go over the child's own pipes, as described at the
//! top of desktop/server/main.mjs.
use std::fs::{self, File, TryLockError};
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tauri::{AppHandle, Manager, Url};

use crate::{secrets, window};

/// How long the server gets to close its database. It gives up by itself a little sooner.
const CLOSING: Duration = Duration::from_secs(7);

#[derive(Default)]
struct Running {
    quitting: bool,
    child: Option<Child>,
    /// Closing it tells the server to stop.
    stdin: Option<ChildStdin>,
    origin: Option<String>,
}

pub struct Server {
    node: PathBuf,
    script: PathBuf,
    data_dir: PathBuf,
    log: PathBuf,
    running: Mutex<Running>,
}

struct Problem {
    kind: &'static str,
    detail: String,
}

fn failed(what: impl ToString) -> Problem {
    Problem { kind: "failed", detail: what.to_string() }
}

/// Windows gives long paths as `\\?\C:\...`, which Node does not take as a script.
fn plain(path: PathBuf) -> PathBuf {
    match path.to_str().and_then(|p| p.strip_prefix(r"\\?\")) {
        Some(rest) if !rest.starts_with("UNC") => rest.into(),
        _ => path,
    }
}

impl Server {
    pub fn new(app: &AppHandle) -> Result<Self, Box<dyn std::error::Error>> {
        let beside_us = std::env::current_exe()?.parent().ok_or("no program folder")?.to_path_buf();
        Ok(Self {
            node: plain(beside_us.join(if cfg!(windows) { "alpha-node.exe" } else { "alpha-node" })),
            script: plain(app.path().resource_dir()?.join("server/desktop/server/main.mjs")),
            data_dir: plain(app.path().app_local_data_dir()?.join("data")),
            log: plain(app.path().app_log_dir()?.join("server.log")),
            running: Mutex::default(),
        })
    }

    fn running(&self) -> MutexGuard<'_, Running> {
        self.running.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn origin(&self) -> Option<String> {
        self.running().origin.clone()
    }

    /// Keep a server running until the app quits. Runs on its own thread.
    pub fn run(&self, app: &AppHandle) {
        if let Err(problem) = self.serve(app) {
            if !self.running().quitting {
                window::show_problem(app, problem.kind, &problem.detail);
            }
        }
    }

    fn serve(&self, app: &AppHandle) -> Result<(), Problem> {
        fs::create_dir_all(&self.data_dir).map_err(failed)?;
        #[cfg(unix)]
        fs::set_permissions(&self.data_dir, std::os::unix::fs::PermissionsExt::from_mode(0o700)).map_err(failed)?;

        // One database, one server. The single-instance plugin already stops a second launch, except on a
        // Linux desktop with no session bus. The system drops the lock with this process, however it ends.
        let lock = File::create(self.data_dir.join("lock")).map_err(failed)?;
        match lock.try_lock() {
            Ok(()) => {}
            Err(TryLockError::WouldBlock) => return Err(Problem { kind: "open", detail: String::new() }),
            Err(TryLockError::Error(err)) => return Err(failed(err)),
        }

        let install_secret = secrets::install_secret(&self.data_dir).map_err(|err| match err {
            secrets::InstallSecretError::Unreadable(detail) => Problem { kind: "keychain", detail },
            secrets::InstallSecretError::Io(err) => failed(err),
        })?;
        let mut model_key = secrets::model_key();
        while self.serve_once(app, &install_secret, &mut model_key)? {}
        Ok(())
    }

    /// One server, from start to stop. True when it asked to be started again.
    fn serve_once(&self, app: &AppHandle, install_secret: &str, model_key: &mut Option<String>) -> Result<bool, Problem> {
        fs::create_dir_all(self.log.parent().expect("a file has a folder")).map_err(failed)?;
        let mut log = File::create(&self.log).map_err(failed)?;
        let channel = secrets::random();
        let enter_code = secrets::random();

        let mut command = Command::new(&self.node);
        command.arg(&self.script).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(log.try_clone().map_err(failed)?);
        // The person's own Node settings are for their programs. The server drops the rest of their
        // environment itself (desktop/server/environment.mjs), but Node reads these before it runs a line.
        for name in ["NODE_OPTIONS", "NODE_PATH", "NODE_V8_COVERAGE", "NODE_REPL_EXTERNAL_MODULE", "NODE_TLS_REJECT_UNAUTHORIZED"] {
            command.env_remove(name);
        }
        command.env("UV_THREADPOOL_SIZE", "16");
        #[cfg(windows)]
        std::os::windows::process::CommandExt::creation_flags(&mut command, 0x0800_0000); // CREATE_NO_WINDOW

        let output = {
            let mut running = self.running();
            if running.quitting {
                return Ok(false);
            }
            let mut child = command.spawn().map_err(failed)?;
            let mut stdin = child.stdin.take().expect("piped");
            let output = child.stdout.take().expect("piped");
            let hello = json!({
                "dataDir": self.data_dir, "channel": channel, "enterCode": enter_code,
                "installSecret": install_secret, "modelKey": model_key,
            });
            let sent = writeln!(stdin, "{hello}");
            running.child = Some(child);
            running.stdin = Some(stdin);
            sent.map_err(failed)?;
            output
        };

        let mut problem = failed("The server stopped.");
        for line in BufReader::new(output).lines() {
            let Ok(line) = line else { continue };
            let Some(message) = line.strip_prefix(&channel).and_then(|text| serde_json::from_str::<Value>(text).ok()) else {
                let _ = writeln!(log, "{line}");
                continue;
            };
            match message["type"].as_str() {
                Some("ready") => {
                    let origin = format!("http://127.0.0.1:{}", message["port"]);
                    let enter = Url::parse(&format!("{origin}/__desktop/enter?code={enter_code}")).map_err(failed)?;
                    self.running().origin = Some(origin);
                    if let Some(window) = app.get_webview_window(window::MAIN) {
                        window.navigate(enter).map_err(failed)?;
                    }
                }
                Some("keep-model-key") => {
                    *model_key = message["key"].as_str().map(String::from);
                    let kept = secrets::keep_model_key(model_key.as_deref());
                    if let Some(stdin) = &mut self.running().stdin {
                        let _ = writeln!(stdin, "{}", json!({ "id": message["id"], "kept": kept }));
                    }
                }
                Some("restart") => {
                    self.stop();
                    return Ok(true);
                }
                Some("failed") => problem = failed(message["message"].as_str().unwrap_or_default()),
                _ => {}
            }
        }
        self.stop();
        problem.detail = format!("{}\n{}", problem.detail, self.log.display());
        Err(problem)
    }

    fn stop(&self) {
        let (child, stdin) = {
            let mut running = self.running();
            (running.child.take(), running.stdin.take())
        };
        drop(stdin);
        let Some(mut child) = child else { return };
        let began = Instant::now();
        while matches!(child.try_wait(), Ok(None)) {
            if began.elapsed() > CLOSING {
                let _ = child.kill();
                let _ = child.wait();
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    pub fn quit(&self) {
        self.running().quitting = true;
        self.stop();
    }
}
