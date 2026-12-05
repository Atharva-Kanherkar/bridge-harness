//! Agent replies on raw bytes through the Factory's prototype and Blueprint
//! parsers. Parsing never panics, and whatever is accepted is self-consistent:
//! its SHA-256 is the hash of its canonical JSON, the canonical JSON parses
//! back to the same document and hash, task keys are unique and valid, every
//! dependency names another task, the graph has no cycle, and the rendered
//! page names every task and the hash.
#![no_main]

use std::collections::HashSet;

use bridge_core::factory::blueprint::{
    blueprint_from_json, blueprint_markdown, find_cycle, is_valid_key, parse_blueprint, parse_prototype, prototype_from_json,
    prototype_markdown, BLUEPRINT_FENCE, PROTOTYPE_FENCE,
};
use bridge_core::factory::canonical::sha256_hex;
use libfuzzer_sys::fuzz_target;

fn check_blueprint(reply: &str) {
    let Ok(pinned) = parse_blueprint(reply) else { return };
    assert_eq!(pinned.sha256, sha256_hex(pinned.canonical_json.as_bytes()));
    let again = blueprint_from_json(&pinned.canonical_json).expect("canonical JSON re-parses");
    assert_eq!(again.document, pinned.document);
    assert_eq!(again.canonical_json, pinned.canonical_json);
    let tasks = &pinned.document.tasks;
    assert!(!tasks.is_empty());
    let keys: HashSet<&str> = tasks.iter().map(|task| task.key.as_str()).collect();
    assert_eq!(keys.len(), tasks.len(), "keys are unique");
    for task in tasks {
        assert!(is_valid_key(&task.key));
        for dependency in &task.depends_on {
            assert!(keys.contains(dependency.as_str()), "dependencies are closed");
            assert_ne!(dependency, &task.key);
        }
    }
    assert!(find_cycle(tasks).is_none(), "accepted graphs are acyclic");
    let page = blueprint_markdown(&pinned);
    assert!(page.contains(&pinned.sha256));
    for task in tasks {
        assert!(page.contains(&format!("`{}`", task.key)));
    }
}

fn check_prototype(reply: &str) {
    let Ok(pinned) = parse_prototype(reply) else { return };
    assert_eq!(pinned.sha256, sha256_hex(pinned.canonical_json.as_bytes()));
    let again = prototype_from_json(&pinned.canonical_json).expect("canonical JSON re-parses");
    assert_eq!(again.document, pinned.document);
    assert!(prototype_markdown(&pinned).contains(&pinned.sha256));
}

fuzz_target!(|data: &[u8]| {
    let Ok(text) = std::str::from_utf8(data) else { return };
    check_blueprint(text);
    check_prototype(text);
    // The same bytes as the body of a well-formed block, so the JSON layer
    // gets most of the inputs rather than the fence scanner.
    check_blueprint(&format!("Plan:\n```{BLUEPRINT_FENCE}\n{text}\n```\n"));
    check_prototype(&format!("```{PROTOTYPE_FENCE}\n{text}\n```"));
});
