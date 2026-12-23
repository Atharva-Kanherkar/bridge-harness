//! Saving an exported page (A10). The save panel runs here, in the shell, so
//! the webview never names a path: it hands over a suggested name and the
//! bytes, and the person picks where they go.

use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::Path;

use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;

/// The largest file an export may write: the HTML export's own cap.
const MAX_EXPORT_BYTES: usize = 50 * 1024 * 1024;

/// The extensions an export writes, with their save-panel labels.
fn filter(extension: &str) -> Option<&'static str> {
    match extension {
        "md" => Some("Markdown"),
        "html" => Some("HTML"),
        "json" => Some("Theme"),
        _ => None,
    }
}

/// A file name the save panel can suggest: no path separators or control
/// characters, never empty.
fn suggested(name: &str, extension: &str) -> String {
    let cleaned: String = name.chars().filter(|c| !c.is_control() && !matches!(c, '/' | '\\' | ':')).collect();
    let cleaned = cleaned.trim().trim_start_matches('.');
    let stem = if cleaned.is_empty() { "Untitled" } else { cleaned };
    if stem.to_lowercase().ends_with(&format!(".{extension}")) {
        stem.to_owned()
    } else {
        format!("{stem}.{extension}")
    }
}

/// Ask where to save `contents` and write it there. Answers the chosen path,
/// or `None` when the person cancelled.
#[tauri::command(async)]
pub fn save_export_file(app: AppHandle, name: String, extension: String, contents: String) -> Result<Option<String>, String> {
    let label = filter(&extension).ok_or_else(|| "Bridge can only save Markdown, HTML or theme files.".to_owned())?;
    if contents.len() > MAX_EXPORT_BYTES {
        return Err("This export is too large to save.".into());
    }
    let Some(chosen) = app.dialog().file().set_file_name(suggested(&name, &extension)).add_filter(label, &[extension.as_str()]).blocking_save_file() else {
        return Ok(None);
    };
    let path = chosen.into_path().map_err(|error| format!("Bridge could not use that location: {error}"))?;
    write_replacing(&path, |file| file.write_all(contents.as_bytes())).map_err(|error| format!("Bridge could not save the file: {error}"))?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// Write `path` without ever leaving it half written: `write` fills a
/// temporary file beside it, which is synced and renamed over `path` only
/// once it is complete. A failed write removes the temporary file, and a
/// file that was already at `path` stays as it was.
fn write_replacing(path: &Path, write: impl FnOnce(&mut File) -> std::io::Result<()>) -> std::io::Result<()> {
    let folder = path.parent().filter(|folder| !folder.as_os_str().is_empty()).unwrap_or_else(|| Path::new("."));
    let name = path.file_name().map_or_else(|| "export".into(), |name| name.to_string_lossy().into_owned());
    let temporary = folder.join(format!(".{name}.{}.bridge-export", std::process::id()));
    let result = (|| {
        let mut file = OpenOptions::new().write(true).create_new(true).open(&temporary)?;
        write(&mut file)?;
        file.sync_all()?;
        std::fs::rename(&temporary, path)
    })();
    if result.is_err() {
        // Best effort: the write already failed, and that is the error to report.
        std::fs::remove_file(&temporary).ok();
    }
    result
}

pub const COMMANDS: &[&str] = &["save_export_file"];

/// Answered by this process in every host mode: the daemon may not share the
/// window's screen or disk, so the invoke is never proxied.
pub fn commands(invoke: tauri::ipc::Invoke<tauri::Wry>) -> bool {
    let handler: Box<dyn Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync> = Box::new(tauri::generate_handler![save_export_file]);
    handler(invoke)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn suggested_names_are_plain_file_names() {
        assert_eq!(suggested("Launch plan", "md"), "Launch plan.md");
        assert_eq!(suggested("../../etc/passwd", "md"), "etcpasswd.md");
        assert_eq!(suggested("a\u{0}b\nc", "html"), "abc.html");
        assert_eq!(suggested("  ", "html"), "Untitled.html");
        assert_eq!(suggested("notes.MD", "md"), "notes.MD");
    }

    #[test]
    fn a_failed_write_leaves_the_old_file_and_no_temporary_file() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("Launch plan.md");
        std::fs::write(&target, "the old export").unwrap();
        let failed = write_replacing(&target, |file| {
            file.write_all(b"half of the new")?;
            Err(std::io::Error::other("disk full"))
        });
        assert!(failed.is_err());
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "the old export");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1, "no temporary file left behind");
        write_replacing(&target, |file| file.write_all(b"the new export")).unwrap();
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "the new export");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn only_markdown_and_html_are_saved() {
        assert_eq!(filter("md"), Some("Markdown"));
        assert_eq!(filter("html"), Some("HTML"));
        assert_eq!(filter("json"), Some("Theme"));
        assert_eq!(filter("sh"), None);
        assert_eq!(filter("app"), None);
    }
}
