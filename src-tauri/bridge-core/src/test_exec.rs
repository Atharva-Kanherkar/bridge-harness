use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::{Command, Stdio};

pub(crate) fn write_executable(path: impl AsRef<Path>, contents: impl AsRef<[u8]>) -> std::io::Result<()> {
    let path = path.as_ref();
    let mut child = Command::new("/bin/sh")
        .args(["-c", "rm -f \"$1\" && cat > \"$1\"", "sh"])
        .arg(path)
        .stdin(Stdio::piped())
        .spawn()?;
    let written = child
        .stdin
        .take()
        .ok_or_else(|| std::io::Error::other("sh has no stdin"))
        .and_then(|mut stdin| stdin.write_all(contents.as_ref()));
    let status = child.wait()?;
    written?;
    if !status.success() {
        return Err(std::io::Error::other(format!("sh could not write {}: {status}", path.display())));
    }
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_written_script_runs_and_can_be_rewritten() {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("fake tool");
        write_executable(&script, "#!/bin/sh\necho one \"$1\"\n").unwrap();
        let mode = std::fs::metadata(&script).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o755);
        let out = Command::new(&script).arg("x").output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout), "one x\n");

        write_executable(&script, b"#!/bin/sh\necho two\n".to_vec()).unwrap();
        let out = Command::new(&script).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout), "two\n");
    }

    #[test]
    fn a_path_that_cannot_be_written_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        assert!(write_executable(dir.path().join("missing/dir/tool"), "x").is_err());
    }

    #[test]
    fn scripts_start_while_other_threads_fork() {
        let dir = tempfile::tempdir().unwrap();
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let forkers: Vec<_> = (0..4)
            .map(|_| {
                let stop = std::sync::Arc::clone(&stop);
                std::thread::spawn(move || {
                    while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                        Command::new("/bin/sh").args(["-c", "exit 0"]).status().ok();
                    }
                })
            })
            .collect();
        for round in 0..200 {
            let script = dir.path().join(format!("tool-{round}"));
            write_executable(&script, "#!/bin/sh\nexit 0\n").unwrap();
            let status = Command::new(&script).status();
            assert!(status.as_ref().is_ok_and(std::process::ExitStatus::success), "round {round}: {status:?}");
        }
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        for forker in forkers {
            forker.join().unwrap();
        }
    }
}
