//! Compiles swift/*.swift (and e2e/*.swift with the `e2e` feature) into a
//! static library, like bridge-menu-bar's build.

use std::{env, path::Path, path::PathBuf, process::Command};

fn swift_sources(dir: &Path) -> Result<Vec<PathBuf>, String> {
    let entries = std::fs::read_dir(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let mut sources: Vec<PathBuf> = entries
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "swift"))
        .collect();
    sources.sort();
    Ok(sources)
}

fn main() -> Result<(), String> {
    println!("cargo:rerun-if-changed=swift");
    println!("cargo:rerun-if-changed=e2e");
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        return Ok(());
    }
    let arch = match env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
        Ok("aarch64") => "arm64",
        Ok("x86_64") => "x86_64",
        other => return Err(format!("Unsupported macOS architecture: {other:?}")),
    };
    let target = format!("{arch}-apple-macosx12.0");
    let out = PathBuf::from(env::var_os("OUT_DIR").ok_or("OUT_DIR is not set")?);
    let mut sources = swift_sources(Path::new("swift"))?;
    if env::var_os("CARGO_FEATURE_E2E").is_some() {
        sources.extend(swift_sources(Path::new("e2e"))?);
    }
    let optimize = if env::var("PROFILE").as_deref() == Ok("release") { "-O" } else { "-Onone" };
    let result = Command::new("xcrun")
        .args(["swiftc", "-parse-as-library", "-emit-library", "-static", "-swift-version", "5"])
        .args(["-module-name", "BridgeEverywhere", "-target", &target, optimize])
        .arg("-module-cache-path")
        .arg(out.join("swift-module-cache"))
        .args(&sources)
        .arg("-o")
        .arg(out.join("libBridgeEverywhere.a"))
        .output()
        .map_err(|e| format!("Xcode's Swift compiler is required for Bridge Everywhere: {e}"))?;
    if !result.status.success() {
        return Err(format!("Everywhere Swift compilation failed:\n{}", String::from_utf8_lossy(&result.stderr)));
    }
    let info = Command::new("xcrun")
        .args(["swiftc", "-print-target-info", "-target", &target])
        .output()
        .map_err(|e| e.to_string())?;
    if !info.status.success() {
        return Err("Could not resolve the Swift runtime".into());
    }
    let info: serde_json::Value = serde_json::from_slice(&info.stdout).map_err(|e| e.to_string())?;
    for path in info["paths"]["runtimeLibraryPaths"].as_array().into_iter().flatten().filter_map(|p| p.as_str()) {
        println!("cargo:rustc-link-search=native={path}");
    }
    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-lib=static=BridgeEverywhere");
    for framework in ["AppKit", "ApplicationServices", "Carbon", "Foundation", "CoreGraphics"] {
        println!("cargo:rustc-link-lib=framework={framework}");
    }
    if env::var_os("CARGO_FEATURE_E2E").is_some() {
        // The E2E checks what a screen share sees.
        println!("cargo:rustc-link-lib=framework=ScreenCaptureKit");
    }
    println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
    Ok(())
}
