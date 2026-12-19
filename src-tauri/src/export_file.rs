//! Saving an exported page (A10). The save panel runs here, in the shell, so
//! the webview never names a path: it hands over a suggested name and the
//! bytes, and the person picks where they go.

use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;

/// The largest file an export may write: the HTML export's own cap.
const MAX_EXPORT_BYTES: usize = 50 * 1024 * 1024;

/// The extensions an export writes, with their save-panel labels.
fn filter(extension: &str) -> Option<&'static str> {
    match extension {
        "md" => Some("Markdown"),
        "html" => Some("HTML"),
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
    let label = filter(&extension).ok_or_else(|| "Bridge can only save Markdown or HTML exports.".to_owned())?;
    if contents.len() > MAX_EXPORT_BYTES {
        return Err("This export is too large to save.".into());
    }
    let Some(chosen) = app.dialog().file().set_file_name(suggested(&name, &extension)).add_filter(label, &[extension.as_str()]).blocking_save_file() else {
        return Ok(None);
    };
    let path = chosen.into_path().map_err(|error| format!("Bridge could not use that location: {error}"))?;
    std::fs::write(&path, contents.as_bytes()).map_err(|error| format!("Bridge could not save the file: {error}"))?;
    Ok(Some(path.to_string_lossy().into_owned()))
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
    fn only_markdown_and_html_are_saved() {
        assert_eq!(filter("md"), Some("Markdown"));
        assert_eq!(filter("html"), Some("HTML"));
        assert_eq!(filter("sh"), None);
        assert_eq!(filter("app"), None);
    }
}
