//! The two secrets, kept in the system's keychain: the key for the person's model service, and a random one
//! made for this install, which the server derives its own from (it seals the credentials Alpha stores).
use std::fs;
use std::io::{self, Write};
use std::path::Path;

const SERVICE: &str = "org.aipotluck.alpha";
const MODEL_KEY: &str = "model-key";
const INSTALL: &str = "install-secret";

pub fn random() -> String {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("the system gives random numbers");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn read(name: &str) -> keyring::Result<Option<String>> {
    match keyring::Entry::new(SERVICE, name)?.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(err) => Err(err),
    }
}

/// Save it and read it back: some keychains accept a value and lose it.
fn write(name: &str, value: &str) -> bool {
    let saved = keyring::Entry::new(SERVICE, name).and_then(|entry| entry.set_password(value));
    saved.is_ok() && matches!(read(name), Ok(Some(kept)) if kept == value)
}

pub fn model_key() -> Option<String> {
    read(MODEL_KEY).ok().flatten()
}

/// Whether the key will still be there next time. Without a keychain it is never written to a file.
pub fn keep_model_key(key: Option<&str>) -> bool {
    match key {
        Some(key) => write(MODEL_KEY, key),
        None => {
            let _ = keyring::Entry::new(SERVICE, MODEL_KEY).and_then(|entry| entry.delete_credential());
            true
        }
    }
}

#[derive(Debug)]
pub enum InstallSecretError {
    /// There is data here, and the secret it was made with cannot be read.
    Unreadable(String),
    Io(io::Error),
}

/// This install's secret, made on the first start. On a computer with no working keychain it goes in a file
/// only the person can read, beside the database it protects.
pub fn install_secret(data_dir: &Path) -> Result<String, InstallSecretError> {
    let file = data_dir.join(INSTALL);
    match fs::read_to_string(&file) {
        Ok(secret) => return Ok(secret),
        Err(err) if err.kind() != io::ErrorKind::NotFound => return Err(InstallSecretError::Io(err)),
        Err(_) => {}
    }
    let started_before = data_dir.join("database").exists();
    match read(INSTALL) {
        Ok(Some(secret)) => return Ok(secret),
        Ok(None) if started_before => return Err(InstallSecretError::Unreadable("it is not in the keychain".into())),
        Err(err) if started_before => return Err(InstallSecretError::Unreadable(err.to_string())),
        _ => {}
    }
    let secret = random();
    if !write(INSTALL, &secret) {
        write_private(&file, &secret).map_err(InstallSecretError::Io)?;
    }
    Ok(secret)
}

fn write_private(file: &Path, text: &str) -> io::Result<()> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(file)?.write_all(text.as_bytes())
}
