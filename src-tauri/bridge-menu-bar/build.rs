use std::{
    env,
    path::{Path, PathBuf},
    process::Command,
};

fn main() {
    println!("cargo:rerun-if-changed=swift");
    println!("cargo:rerun-if-changed=notifier");
    println!("cargo:rerun-if-changed=../icons/icon.icns");
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        return;
    }
    let arch = match env::var("CARGO_CFG_TARGET_ARCH").unwrap().as_str() {
        "aarch64" => "arm64",
        "x86_64" => "x86_64",
        other => panic!("Unsupported macOS architecture: {other}"),
    };
    let target = format!("{arch}-apple-macosx12.0");
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let mut sources: Vec<_> = std::fs::read_dir("swift")
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.extension().is_some_and(|ext| ext == "swift"))
        .collect();
    sources.sort();
    let result = Command::new("xcrun")
        .args([
            "swiftc",
            "-parse-as-library",
            "-emit-library",
            "-static",
            "-swift-version",
            "5",
            "-module-name",
            "BridgeMenuBar",
            "-target",
            &target,
        ])
        .arg(if env::var("PROFILE").as_deref() == Ok("release") {
            "-O"
        } else {
            "-Onone"
        })
        .arg("-module-cache-path")
        .arg(out.join("swift-module-cache"))
        .args(&sources)
        .arg("-o")
        .arg(out.join("libBridgeMenuBar.a"))
        .output()
        .expect("Xcode's Swift compiler is required for the macOS menu bar");
    assert!(
        result.status.success(),
        "Menu Bar Swift compilation failed:\n{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let info = Command::new("xcrun")
        .args(["swiftc", "-print-target-info", "-target", &target])
        .output()
        .unwrap();
    assert!(info.status.success(), "Could not resolve the Swift runtime");
    let info: serde_json::Value = serde_json::from_slice(&info.stdout).unwrap();
    for path in info["paths"]["runtimeLibraryPaths"].as_array().unwrap() {
        println!("cargo:rustc-link-search=native={}", path.as_str().unwrap());
    }
    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-lib=static=BridgeMenuBar");
    for framework in ["AppKit", "SwiftUI", "Foundation", "UserNotifications"] {
        println!("cargo:rustc-link-lib=framework={framework}");
    }
    println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
    // `tauri dev` runs a bare binary, which Notification Center refuses, so
    // the shell posts banners through this helper bundle instead
    // (notifier/main.swift). Release builds are app bundles and post in
    // process, so they skip it.
    if env::var("PROFILE").as_deref() != Ok("release") {
        match build_dev_notifier(&out, &target) {
            Ok(app) => println!("cargo:rustc-env=BRIDGE_DEV_NOTIFIER_APP={}", app.display()),
            Err(error) => println!("cargo:warning=No dev notification helper, so this build posts no macOS banners: {error}"),
        }
    }
}

/// What Notification Center and System Settings show for dev builds.
const DEV_NOTIFIER_PLIST: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>dev.bridge.deck.dev-notifications</string>
  <key>CFBundleName</key><string>Bridge (dev)</string>
  <key>CFBundleDisplayName</key><string>Bridge (dev)</string>
  <key>CFBundleExecutable</key><string>bridge-notifier</string>
  <key>CFBundleIconFile</key><string>icon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
"#;

/// `Bridge (dev).app`: Notifications.swift plus the helper's entry point, with
/// Bridge's icon, signed ad hoc so macOS keeps one identity for it.
fn build_dev_notifier(out: &Path, target: &str) -> Result<PathBuf, String> {
    let manifest = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").ok_or("no CARGO_MANIFEST_DIR")?);
    let app = out.join("BridgeDevNotifier.app");
    let contents = app.join("Contents");
    let io = |error: std::io::Error| error.to_string();
    if app.exists() {
        std::fs::remove_dir_all(&app).map_err(io)?;
    }
    std::fs::create_dir_all(contents.join("MacOS")).map_err(io)?;
    std::fs::create_dir_all(contents.join("Resources")).map_err(io)?;
    std::fs::write(contents.join("Info.plist"), DEV_NOTIFIER_PLIST).map_err(io)?;
    std::fs::copy(
        manifest.join("../icons/icon.icns"),
        contents.join("Resources/icon.icns"),
    )
    .map_err(io)?;
    let compiled = Command::new("xcrun")
        .args(["swiftc", "-swift-version", "5", "-Onone", "-target", target])
        .arg("-module-cache-path")
        .arg(out.join("swift-module-cache"))
        .arg(manifest.join("swift/Notifications.swift"))
        .arg(manifest.join("swift/NotifierProtocol.swift"))
        .arg(manifest.join("notifier/main.swift"))
        .arg("-o")
        .arg(contents.join("MacOS/bridge-notifier"))
        .output()
        .map_err(io)?;
    if !compiled.status.success() {
        return Err(format!(
            "swiftc failed: {}",
            String::from_utf8_lossy(&compiled.stderr)
        ));
    }
    let signed = Command::new("codesign")
        .args(["--force", "--sign", "-"])
        .arg(&app)
        .output()
        .map_err(io)?;
    if !signed.status.success() {
        return Err(format!(
            "codesign failed: {}",
            String::from_utf8_lossy(&signed.stderr)
        ));
    }
    Ok(app)
}
