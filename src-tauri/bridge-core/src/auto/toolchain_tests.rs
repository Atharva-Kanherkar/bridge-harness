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
