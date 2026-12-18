use std::path::{Path, PathBuf};

fn declared_external_bins(config: &Path) -> Vec<String> {
    let Ok(body) = std::fs::read_to_string(config) else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&body) else {
        return Vec::new();
    };
    parsed
        .get("bundle")
        .and_then(|bundle| bundle.get("externalBin"))
        .and_then(|entries| entries.as_array())
        .map(|entries| {
            entries
                .iter()
                .filter_map(|entry| entry.as_str())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn declared_resource_sources(config: &Path) -> Vec<String> {
    let Ok(body) = std::fs::read_to_string(config) else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&body) else {
        return Vec::new();
    };
    parsed
        .get("bundle")
        .and_then(|bundle| bundle.get("resources"))
        .and_then(|entries| entries.as_object())
        .map(|entries| entries.keys().cloned().collect())
        .unwrap_or_default()
}

fn stage_placeholder_dir(path: &Path) {
    if path.exists() {
        return;
    }
    let _ = std::fs::create_dir_all(path);
}

fn stage_placeholder(path: &PathBuf) {
    if path.exists() {
        return;
    }
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::write(path, b"#!/bin/sh\nexit 1\n");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700));
    }
}

fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
    }
    let config = Path::new("tauri.conf.json");
    println!("cargo:rerun-if-changed=tauri.conf.json");
    let overlay = std::env::var("CARGO_CFG_TARGET_OS").ok().map(|os| {
        let name = format!("tauri.{}.conf.json", if os == "macos" { "macos" } else { os.as_str() });
        println!("cargo:rerun-if-changed={name}");
        PathBuf::from(name)
    });
    if let Ok(target) = std::env::var("TARGET") {
        let overlay_bins = overlay.as_deref().map(declared_external_bins).unwrap_or_default();
        for entry in declared_external_bins(config).into_iter().chain(overlay_bins) {
            stage_placeholder(&PathBuf::from(format!("{entry}-{target}")));
        }
    }
    for source in declared_resource_sources(config) {
        stage_placeholder_dir(&PathBuf::from(source));
    }
    tauri_build::try_build(tauri_build::Attributes::new().plugin(
        "embedded-browser",
        tauri_build::InlinedPlugin::new().commands(&["create", "close", "navigate", "action", "layout", "snapshot"]),
    )).expect("could not prepare desktop capabilities")
}
