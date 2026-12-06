use super::*;

fn host(kvm: bool, firecracker: bool, runtimes: Result<Vec<&str>, &str>) -> MicrovmHost {
    MicrovmHost {
        kvm,
        firecracker: firecracker.then(|| PathBuf::from("/usr/local/bin/firecracker")),
        runtimes: runtimes.map(|names| names.into_iter().map(str::to_owned).collect()).map_err(str::to_owned),
    }
}

fn check<'a>(report: &'a PreflightReport, name: &str) -> &'a PreflightCheck {
    report.checks.iter().find(|check| check.name == name).unwrap()
}

#[test]
fn firecracker_needs_kvm_and_the_binary() {
    let ready = microvm_preflight(&host(true, true, Ok(vec!["runc"])));
    assert_eq!(ready.kind, SandboxProviderKind::CloudMicrovm);
    assert_eq!(ready.engine.as_deref(), Some("firecracker"));
    assert!(check(&ready, "kvm").ok && check(&ready, "firecracker").ok);
    assert!(check(&ready, "firecracker").detail.contains("/usr/local/bin/firecracker"));
    assert!(!check(&ready, "kata").ok);
    assert_eq!(ready.vm_isolated, Some(true));
    // Detected is not the same as able to run a task.
    assert!(!ready.available);
    assert!(!check(&ready, "runs_tasks").ok);

    let no_kvm = microvm_preflight(&host(false, true, Ok(vec![])));
    assert_eq!(no_kvm.engine, None);
    assert!(check(&no_kvm, "kvm").detail.contains("/dev/kvm is missing"));
    let no_binary = microvm_preflight(&host(true, false, Ok(vec![])));
    assert_eq!(no_binary.engine, None);
    assert_eq!(check(&no_binary, "firecracker").detail, "No firecracker binary on PATH.");
}

#[test]
fn kata_is_found_among_the_engines_runtimes() {
    let kata = microvm_preflight(&host(false, false, Ok(vec!["io.containerd.kata.v2", "runc"])));
    assert_eq!(kata.engine.as_deref(), Some("kata"));
    assert!(check(&kata, "kata").detail.contains("io.containerd.kata.v2"));
    let unreadable = microvm_preflight(&host(false, false, Err("Cannot connect to the Docker daemon")));
    assert_eq!(unreadable.engine, None);
    assert!(check(&unreadable, "kata").detail.contains("Cannot connect"));
}

#[test]
fn the_runtimes_parse_from_docker_info() {
    assert_eq!(parse_runtimes(br#"{"runc":{"path":"runc"},"kata":{"path":"/opt/kata/bin/kata-runtime"}}"#).unwrap(), vec!["kata", "runc"]);
    assert!(parse_runtimes(b"null").is_err());
    assert!(parse_runtimes(b"nope").is_err());
}

#[test]
fn a_vpc_runner_says_it_needs_the_tunnel() {
    let report = vpc_runner_preflight();
    assert_eq!(report.kind, SandboxProviderKind::VpcRunner);
    assert!(!report.available);
    assert!(check(&report, "runner_tunnel").detail.contains("runner tunnel"));
}

#[test]
fn a_binary_is_found_on_path_only_as_a_file() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("firecracker")).unwrap();
    let other = tempfile::tempdir().unwrap();
    std::fs::write(other.path().join("firecracker"), b"").unwrap();
    let path = std::env::join_paths([dir.path(), other.path()]).unwrap();
    assert_eq!(on_path("firecracker", Some(path)), Some(other.path().join("firecracker")));
    assert_eq!(on_path("firecracker", None), None);
}
