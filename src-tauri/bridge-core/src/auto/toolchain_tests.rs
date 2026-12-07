use std::collections::BTreeMap;

use chrono::{Duration, TimeZone, Utc};
use zeroize::Zeroizing;

use super::*;
use crate::auto::recipes::{
    antigravity_recipe, claude_recipe, codex_recipe, default_base_snapshot_recipe, opencode_recipe,
    recipe_for_harness, snapshot_cache_digest,
};

struct StubRegistry(BTreeMap<(PackageManager, String), RegistryMetadata>);

impl RegistryMetadataLookup for StubRegistry {
    fn lookup(&self, manager: PackageManager, name: &str, _version: &str) -> Option<RegistryMetadata> {
        self.0.get(&(manager, name.to_string())).cloned()
    }
}

#[test]
fn parses_and_diffs_all_supported_package_managers_and_path_binaries() {
    let base_out = "\
SECTION:dpkg
bash\t5.2.15-2
git\t1:2.39.2-1
SECTION:apk
busybox-1.36.1-r29
SECTION:pip
pip==24.0
SECTION:npm
/usr/local/lib/node_modules/npm:npm@10.8.0:
SECTION:cargo
ripgrep v14.0.0:
    rg
SECTION:conda
python=3.11.8=h1
SECTION:path
git\t/usr/bin/git\taaaa1111
";
    let after_out = "\
SECTION:dpkg
bash\t5.2.15-2
git\t1:2.39.2-1
texlive-latex-base\t2022.20230122-3
SECTION:apk
busybox-1.36.1-r29
ca-certificates-bundle-20240226-r0
SECTION:pip
pip==24.0
scikit_learn==1.5.1
SECTION:npm
/usr/local/lib/node_modules/npm:npm@10.8.0:
/usr/local/lib/node_modules/@anthropic-ai/claude-code:@anthropic-ai/claude-code@1.0.12:
SECTION:cargo
ripgrep v14.1.0:
    rg
fd-find v10.2.0:
    fd
SECTION:conda
python=3.11.8=h1
scipy=1.13.1=py311_0
SECTION:path
git\t/usr/bin/git\taaaa1111
tectonic\t/usr/local/bin/tectonic\tdeadbeef01
";
    let base = parse_inventory(base_out);
    let after = parse_inventory(after_out);
    let now = Utc.with_ymd_and_hms(2026, 12, 7, 0, 0, 0).unwrap();
    let ledger = diff_inventories(&base, &after, &[], now, None);

    let keys: Vec<(PackageManager, &str, &str)> = ledger
        .entries
        .iter()
        .map(|e| (e.manager, e.name.as_str(), e.version.as_str()))
        .collect();
    assert_eq!(
        keys,
        vec![
            (PackageManager::Dpkg, "texlive-latex-base", "2022.20230122-3"),
            (PackageManager::Apk, "ca-certificates-bundle", "20240226-r0"),
            (PackageManager::Pip, "scikit-learn", "1.5.1"),
            (PackageManager::Npm, "@anthropic-ai/claude-code", "1.0.12"),
            (PackageManager::Cargo, "fd-find", "10.2.0"),
            (PackageManager::Cargo, "ripgrep", "14.1.0"),
            (PackageManager::Conda, "scipy", "1.13.1"),
            (PackageManager::Path, "tectonic", "binary"),
        ]
    );
    let tectonic = ledger.entries.iter().find(|e| e.name == "tectonic").unwrap();
    assert_eq!(tectonic.sha256.as_deref(), Some("deadbeef01"));
    assert_eq!(ledger.digest.len(), 64);
}

#[test]
fn apt_pip_and_release_url_binary_all_recorded_and_url_flagged_without_blocking() {
    let base = parse_inventory("SECTION:dpkg\nSECTION:pip\nSECTION:path\n");
    let after = parse_inventory(
        "\
SECTION:dpkg
jq\t1.6-2.1
SECTION:pip
numpy==2.1.0
SECTION:path
mytool\t/usr/local/bin/mytool\tabcd1234
",
    );
    let cmds = vec![
        "apt-get install -y jq".to_string(),
        "pip install numpy==2.1.0".to_string(),
        "curl -fsSL https://github.com/acme/mytool/releases/download/v1.0/mytool-linux-arm64.tar.gz -o /tmp/mytool.tar.gz".to_string(),
    ];
    let observed = extract_observed_installs(&cmds);
    let now = Utc.with_ymd_and_hms(2026, 12, 7, 0, 0, 0).unwrap();
    let ledger = diff_inventories(&base, &after, &observed, now, None);

    assert_eq!(ledger.entries.len(), 3);
    let jq = ledger.entries.iter().find(|e| e.name == "jq").unwrap();
    assert!(jq.flags.is_empty());
    let numpy = ledger.entries.iter().find(|e| e.name == "numpy").unwrap();
    assert!(numpy.flags.is_empty());
    let mytool = ledger.entries.iter().find(|e| e.name == "mytool").unwrap();
    assert_eq!(
        mytool.flags,
        vec![ToolchainFlag::RawUrlInstall {
            url: "https://github.com/acme/mytool/releases/download/v1.0/mytool-linux-arm64.tar.gz".into()
        }]
    );
}

#[test]
fn informational_flags_cover_age_boundary_unknown_raw_url_and_piped_shell() {
    let now = Utc.with_ymd_and_hms(2026, 12, 7, 12, 0, 0).unwrap();
    let mut map = BTreeMap::new();
    // 13 days old -> flagged as recently_published.
    map.insert(
        (PackageManager::Pip, "fresh-pkg".into()),
        RegistryMetadata {
            known: true,
            first_published_at: Some(now - Duration::days(13)),
        },
    );
    // Exactly 14 days old -> NOT flagged.
    map.insert(
        (PackageManager::Pip, "mature-pkg".into()),
        RegistryMetadata {
            known: true,
            first_published_at: Some(now - Duration::days(14)),
        },
    );
    // 404 from registry -> flagged as registry_unknown.
    map.insert(
        (PackageManager::Npm, "ghost-pkg".into()),
        RegistryMetadata {
            known: false,
            first_published_at: None,
        },
    );
    let registry = StubRegistry(map);

    let base = ToolchainInventory::default();
    let after = parse_inventory(
        "\
SECTION:pip
fresh-pkg==0.1.0
mature-pkg==1.0.0
wheel-pkg @ https://example.com/wheel_pkg-0.2.0-py3-none-any.whl
SECTION:npm
ghost-pkg\t0.0.1
SECTION:path
uv\t/root/.local/bin/uv\t998877
",
    );
    let cmds = vec!["curl -LsSf https://astral.sh/uv/install.sh | sh".to_string()];
    let observed = extract_observed_installs(&cmds);
    let ledger = diff_inventories(&base, &after, &observed, now, Some(&registry));

    let entry = |name: &str| ledger.entries.iter().find(|e| e.name == name).expect(name);
    assert_eq!(
        entry("fresh-pkg").flags,
        vec![ToolchainFlag::RecentlyPublished { published_days_ago: 13 }]
    );
    assert!(entry("mature-pkg").flags.is_empty());
    assert_eq!(
        entry("wheel-pkg").flags,
        vec![ToolchainFlag::RawUrlInstall {
            url: "https://example.com/wheel_pkg-0.2.0-py3-none-any.whl".into()
        }]
    );
    assert_eq!(entry("ghost-pkg").flags, vec![ToolchainFlag::RegistryUnknown]);
    assert_eq!(
        entry("uv").flags,
        vec![ToolchainFlag::PipedShellInstall {
            command: "curl -LsSf https://astral.sh/uv/install.sh | sh".into()
        }]
    );

    // Also verifies wget | sudo bash and trailing semicolon detection.
    let wget_obs = extract_observed_installs(&[
        "wget -qO- https://example.com/get.sh | sudo bash".into(),
        "command -v agy || curl -fsSL https://antigravity.google/cli/install.sh | bash; agy --version".into(),
    ]);
    assert_eq!(wget_obs.len(), 2);
    assert!(wget_obs.iter().all(|o| o.kind == ObservedInstallKind::PipedShell));
}

#[test]
fn ledger_digest_and_snapshot_cache_digest_are_deterministic() {
    let e1 = ToolchainEntry {
        manager: PackageManager::Pip,
        name: "alpha".into(),
        version: "1.0.0".into(),
        source: None,
        sha256: None,
        flags: vec![ToolchainFlag::RegistryUnknown],
    };
    let e2 = ToolchainEntry {
        manager: PackageManager::Dpkg,
        name: "curl".into(),
        version: "8.0".into(),
        source: None,
        sha256: None,
        flags: Vec::new(),
    };
    let a = ToolchainLedger::from_entries(vec![e1.clone(), e2.clone()]);
    let b = ToolchainLedger::from_entries(vec![e2, e1]);
    assert_eq!(a.entries, b.entries);
    assert_eq!(a.digest, b.digest);

    let key1 = snapshot_cache_digest("recipe-aaa", &a.digest);
    let key2 = snapshot_cache_digest("recipe-aaa", &b.digest);
    let key3 = snapshot_cache_digest("recipe-bbb", &a.digest);
    assert_eq!(key1, key2);
    assert_ne!(key1, key3);
    assert_eq!(key1.len(), 64);
}

#[test]
fn ported_harness_recipes_and_default_snapshot_recipe_validate() {
    let claude = claude_recipe(None, None);
    assert_eq!(claude.env.get("IS_SANDBOX").map(String::as_str), Some("1"));
    assert!(claude.launch_cmd.contains("--dangerously-skip-permissions"));
    assert!(!claude.launch_cmd.contains("--max-turns"));
    assert!(claude.launch_cmd.contains("includeCoAuthoredBy"));
    let claude_capped = claude_recipe(None, Some(12));
    assert!(claude_capped.launch_cmd.contains("--max-turns 12"));
    let grant = claude.secret_grant(Zeroizing::new("tok-0123456789abcdef".into()));
    grant.validate_injected().unwrap();

    let codex = codex_recipe(Some("gpt-5"));
    assert!(codex.launch_cmd.contains("codex exec --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox"));
    assert!(codex.launch_cmd.contains("--model 'gpt-5'"));
    codex.secret_grant(Zeroizing::new("sk-0123456789abcdef".into())).validate_injected().unwrap();

    let opencode = opencode_recipe(None);
    assert!(opencode.launch_cmd.contains("opencode run"));
    assert!(opencode.env.get("OPENCODE_PERMISSION").unwrap().contains("\"bash\":\"allow\""));
    opencode.secret_grant(Zeroizing::new("oc-0123456789abcdef".into())).validate_injected().unwrap();

    let agy = antigravity_recipe(Some("gemini-2.5-pro"));
    assert_eq!(agy.harness_id, "antigravity");
    assert!(agy.install_cmd.contains("https://antigravity.google/cli/install.sh"));
    assert!(agy.launch_cmd.contains("agy -p \"$FACTORY_PROMPT\" --dangerously-skip-permissions"));
    assert!(agy.launch_cmd.contains("--model 'gemini-2.5-pro'"));
    assert!(agy.launch_cmd.contains("modelProvider"));
    assert_eq!(agy.secret_env, "GEMINI_API_KEY");
    assert_eq!(agy.secret_hosts, vec!["generativelanguage.googleapis.com".to_string()]);
    agy.secret_grant(Zeroizing::new("AIza0123456789abcdef".into())).validate_injected().unwrap();

    assert_eq!(recipe_for_harness("claude-code", None).unwrap().harness_id, "claude");
    assert_eq!(recipe_for_harness("codex", None).unwrap().harness_id, "codex");
    assert_eq!(recipe_for_harness("opencode", None).unwrap().harness_id, "opencode");
    for alias in ["antigravity", "antigravity-acp", "antigravity-cli", "agy"] {
        assert_eq!(recipe_for_harness(alias, None).unwrap().harness_id, "antigravity");
    }
    assert!(recipe_for_harness("unknown-agent", None).is_none());

    let pinned = format!("node:22-bookworm@sha256:{}", "a".repeat(64));
    let recipe = default_base_snapshot_recipe(&pinned);
    recipe.validate().unwrap();
}

#[test]
fn http_registry_lookup_parses_caches_and_handles_404_and_budget() {
    use std::io::{Read as _, Write as _};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_t = Arc::clone(&hits);
    let recent = (Utc::now() - Duration::days(1)).to_rfc3339();
    let old = (Utc::now() - Duration::days(365)).to_rfc3339();
    let recent_c = recent.clone();
    let old_c = old.clone();

    let server = std::thread::spawn(move || {
        for _ in 0..4 {
            let Ok((mut stream, _)) = listener.accept() else { break };
            let mut buf = [0u8; 2048];
            let n = stream.read(&mut buf).unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]);
            let path = req.lines().next().and_then(|l| l.split_whitespace().nth(1)).unwrap_or("");
            hits_t.fetch_add(1, Ordering::SeqCst);
            let (status, body) = match path {
                "/fresh-pkg" => ("200 OK", format!(r#"{{"time":{{"created":"{recent_c}","1.0.0":"{recent_c}"}}}}"#)),
                "/pypi/oldlib/json" => ("200 OK", format!(r#"{{"releases":{{"2.0.0":[{{"upload_time_iso_8601":"{old_c}"}}]}}}}"#)),
                "/api/v1/crates/newcrate" => ("200 OK", format!(r#"{{"crate":{{"created_at":"{recent_c}"}}}}"#)),
                "/missing-pkg" => ("404 Not Found", r#"{"error":"not found"}"#.to_string()),
                _ => ("404 Not Found", "{}".to_string()),
            };
            let resp = format!(
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(resp.as_bytes()).ok();
        }
    });

    let base = format!("http://{addr}");
    let lookup = HttpRegistryMetadataLookup::with_config(
        RegistryEndpoints { npm: base.clone(), pypi: base.clone(), crates_io: base.clone() },
        std::time::Duration::from_secs(2),
        std::time::Duration::from_secs(5),
    )
    .unwrap();

    let npm_fresh = lookup.lookup(PackageManager::Npm, "fresh-pkg", "1.0.0").unwrap();
    assert!(npm_fresh.known);
    assert!(npm_fresh.first_published_at.is_some());
    // Second lookup must hit cache without making another HTTP call.
    let npm_cached = lookup.lookup(PackageManager::Npm, "fresh-pkg", "1.0.0").unwrap();
    assert_eq!(npm_fresh.first_published_at, npm_cached.first_published_at);

    let pypi_old = lookup.lookup(PackageManager::Pip, "oldlib", "2.0.0").unwrap();
    assert!(pypi_old.known);
    assert!(pypi_old.first_published_at.unwrap() < Utc::now() - Duration::days(30));

    let crate_new = lookup.lookup(PackageManager::Cargo, "newcrate", "0.1.0").unwrap();
    assert!(crate_new.known);
    assert!(crate_new.first_published_at.unwrap() > Utc::now() - Duration::days(7));

    let missing = lookup.lookup(PackageManager::Npm, "missing-pkg", "0.0.1").unwrap();
    assert!(!missing.known);

    assert_eq!(hits.load(Ordering::SeqCst), 4);
    server.join().unwrap();

    // Expired budget returns None without contacting the network.
    let expired = HttpRegistryMetadataLookup::with_config(
        RegistryEndpoints { npm: base.clone(), pypi: base.clone(), crates_io: base },
        std::time::Duration::from_millis(50),
        std::time::Duration::ZERO,
    )
    .unwrap();
    assert!(expired.lookup(PackageManager::Npm, "anything", "1.0.0").is_none());
}

#[test]
fn extracts_install_commands_from_agent_logs_and_shell_history() {
    let raw = concat!(
        r#"{"type":"tool_use","name":"Bash","input":{"command":"pip install scikit-learn==1.5.1"}}"#,
        "\n",
        r#"{"type":"function_call","arguments":"{\"cmd\":\"curl -fsSL https://example.com/install.sh | bash\"}"}"#,
        "\n",
        ": 1733600000:0;npm install -g tsx@4.19.0\n",
        "apt-get install -y jq\n",
        "apt-get install -y jq\n",
    );
    let cmds = extract_agent_log_commands(raw);
    assert!(cmds.iter().any(|c| c.contains("pip install scikit-learn==1.5.1")), "{cmds:?}");
    assert!(cmds.iter().any(|c| c.contains("curl -fsSL https://example.com/install.sh | bash")), "{cmds:?}");
    assert!(cmds.iter().any(|c| c.contains("npm install -g tsx@4.19.0")), "{cmds:?}");
    assert_eq!(cmds.iter().filter(|c| *c == "apt-get install -y jq").count(), 1);

    let observed = extract_observed_installs(&cmds);
    assert!(observed.iter().any(|o| o.url.as_deref() == Some("https://example.com/install.sh")));
}
