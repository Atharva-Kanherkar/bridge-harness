//! The live half of the ACP Registry harness work: real agents, from the real
//! registry, installed the way the app installs them, then asked to speak ACP.
//!
//! Every unit test runs against fixtures and a fake agent. This one downloads
//! real archives and npm packages, so it is opt-in:
//!
//! ```text
//! cargo test --manifest-path src-tauri/Cargo.toml -p bridge-core \
//!   --test acp_registry_live -- --ignored --nocapture
//! ```
//!
//! `BRIDGE_ACP_LIVE_AGENTS=goose,amp-acp` picks the agents; the default is one
//! binary agent and one npm agent. A turn needs each vendor's sign-in, so this
//! proves install, `initialize`, and the advertised sign-in methods, and leaves
//! the turn to a human pass in the app.

use bridge_core::{
    acp_registry, acp_registry_install,
    adapters::HarnessAdapter,
    registry_acp_adapter::RegistryAcpAdapter,
};
use std::time::{Duration, Instant};

fn agents() -> Vec<String> {
    std::env::var("BRIDGE_ACP_LIVE_AGENTS")
        .unwrap_or_else(|_| "goose,qwen-code".into())
        .split(',')
        .map(|id| id.trim().to_owned())
        .filter(|id| !id.is_empty())
        .collect()
}

#[test]
#[ignore = "downloads real agents from the ACP Registry; run by hand"]
fn real_registry_agents_install_and_answer_initialize() {
    let data = tempfile::tempdir().expect("temp data dir");
    let refreshed = acp_registry::refresh(data.path()).expect("the live registry is reachable");
    println!(
        "registry: {} agents, {} skipped, outcome {:?}",
        refreshed.catalog.index.agents.len(),
        refreshed.catalog.index.skipped.len(),
        refreshed.outcome
    );
    let icons = acp_registry::fetch_missing_icons(data.path(), &refreshed.catalog.index.agents);
    println!("icons cached: {icons}");
    assert!(icons > 0, "no icon could be fetched from the registry CDN");

    for id in agents() {
        let agent = refreshed
            .catalog
            .index
            .agents
            .iter()
            .find(|agent| agent.id == id)
            .unwrap_or_else(|| panic!("{id} is not in the live registry"));
        let started = Instant::now();
        let receipt = acp_registry_install::install(data.path(), agent, Some(&refreshed.catalog.fetched_at))
            .unwrap_or_else(|error| panic!("{id} failed to install: {error}"));
        println!(
            "{id}: installed {} via {} in {:.1}s at {}",
            receipt.version,
            receipt.distribution.as_str(),
            started.elapsed().as_secs_f64(),
            receipt.executable.display()
        );
        assert_eq!(acp_registry_install::read_receipt(data.path(), &id).as_ref(), Some(&receipt));

        let adapter = RegistryAcpAdapter::new(receipt, None);
        let deadline = Instant::now() + Duration::from_secs(90);
        let descriptor = loop {
            let descriptor = adapter.descriptor();
            let settled = descriptor.available || descriptor.model_catalog.last_error.is_some();
            if settled || Instant::now() > deadline {
                break descriptor;
            }
            std::thread::sleep(Duration::from_millis(250));
        };
        println!(
            "{id}: available={} auth={:?} reason={:?} sign-in={:?}",
            descriptor.available,
            descriptor.auth_state,
            descriptor.unavailable_reason,
            adapter.auth_methods().iter().map(|method| (&method.id, &method.kind)).collect::<Vec<_>>()
        );
        assert!(descriptor.available, "{id} did not answer initialize: {:?}", descriptor.unavailable_reason);

        acp_registry_install::uninstall(data.path(), &id).expect("uninstall");
        assert!(acp_registry_install::read_receipt(data.path(), &id).is_none());
    }
}
