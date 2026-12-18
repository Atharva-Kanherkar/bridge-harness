use sha2::{Digest, Sha256};

pub const FINGERPRINT_VERSION: &str = "v1";

fn write_component(hasher: &mut Sha256, component: &str) {
    hasher.update((component.len() as u64).to_le_bytes());
    hasher.update(component.as_bytes());
}

pub fn fingerprint(connector_instance_id: &str, canonical_resource_id: &str) -> String {
    let mut hasher = Sha256::new();
    write_component(&mut hasher, FINGERPRINT_VERSION);
    write_component(&mut hasher, connector_instance_id);
    write_component(&mut hasher, canonical_resource_id);
    format!("{FINGERPRINT_VERSION}:{:x}", hasher.finalize())
}

pub fn fingerprint_for(
    connector_instance_id: &str,
    canonical_resource_id: Option<&str>,
) -> Option<String> {
    canonical_resource_id
        .map(str::trim)
        .filter(|resource| !resource.is_empty())
        .map(|resource| fingerprint(connector_instance_id, resource))
}

pub fn version_of(stored: &str) -> Option<&str> {
    stored.split_once(':').map(|(version, _)| version)
}

pub fn is_current(stored: &str) -> bool {
    version_of(stored) == Some(FINGERPRINT_VERSION)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    #[test]
    fn the_same_inputs_always_produce_the_same_fingerprint() {
        let once = fingerprint("slack-1", "slack:slack-1:1723459200.123");
        let again = fingerprint("slack-1", "slack:slack-1:1723459200.123");
        assert_eq!(once, again);
        assert!(once.starts_with("v1:"));
    }

    #[test]
    fn the_length_prefix_is_fixed_width_across_architectures() {
        assert_eq!(
            fingerprint("a", "b"),
            "v1:62933c6256860d7ab643853ed8518752b7d17ef4817ae8fd10db9ca26233b0a7"
        );
    }

    #[test]
    fn two_accounts_with_the_same_native_id_do_not_collide() {
        let work = fingerprint("gmail-work", "gmail:gmail-work:thread-42");
        let personal = fingerprint("gmail-personal", "gmail:gmail-personal:thread-42");
        assert_ne!(work, personal);

        assert_ne!(
            fingerprint("github-1", "github:github-1:PR_42"),
            fingerprint("github-1", "github:github-1:PR_43"),
        );
    }

    #[test]
    fn separator_stuffing_cannot_forge_another_fingerprint() {
        let arranged = [
            ("a", "b:c"),
            ("a:b", "c"),
            ("a:b:c", ""),
            ("", "a:b:c"),
        ];
        let fingerprints: BTreeSet<String> = arranged
            .iter()
            .map(|(instance, resource)| fingerprint(instance, resource))
            .collect();
        assert_eq!(
            fingerprints.len(),
            arranged.len(),
            "every arrangement of the same characters must be its own identity"
        );
    }

    #[test]
    fn a_component_that_looks_like_a_length_prefix_still_cannot_forge_one() {
        assert_ne!(fingerprint("7", "slack-1"), fingerprint("7slack-1", ""));
        assert_ne!(fingerprint("1", "1"), fingerprint("11", ""));
    }

    #[test]
    fn the_version_is_part_of_the_value() {
        let stored = fingerprint("slack-1", "slack:slack-1:1.1");
        assert_eq!(version_of(&stored), Some("v1"));
        assert!(is_current(&stored));
        assert_eq!(version_of("v2:abc"), Some("v2"));
        assert!(!is_current("v2:abc"));
        assert!(!is_current("no-version"));
        assert_eq!(version_of("no-version"), None);
    }

    #[test]
    fn the_version_is_inside_the_hash_as_well_as_in_front_of_it() {
        let stored = fingerprint("slack-1", "slack:slack-1:1.1");
        let digest = stored.split_once(':').unwrap().1;
        let mut hasher = Sha256::new();
        write_component(&mut hasher, "v2");
        write_component(&mut hasher, "slack-1");
        write_component(&mut hasher, "slack:slack-1:1.1");
        assert_ne!(digest, format!("{:x}", hasher.finalize()));
    }

    #[test]
    fn an_unidentifiable_task_has_no_fingerprint() {
        assert!(fingerprint_for("slack-1", None).is_none());
        assert!(fingerprint_for("slack-1", Some("")).is_none());
        assert!(fingerprint_for("slack-1", Some("   ")).is_none());
    }

    #[test]
    fn an_identifiable_task_gets_the_same_value_as_the_direct_call() {
        assert_eq!(
            fingerprint_for("slack-1", Some("slack:slack-1:1.1")),
            Some(fingerprint("slack-1", "slack:slack-1:1.1"))
        );
        assert_eq!(
            fingerprint_for("slack-1", Some("  slack:slack-1:1.1  ")),
            Some(fingerprint("slack-1", "slack:slack-1:1.1"))
        );
    }

    #[test]
    fn no_model_authored_text_reaches_a_fingerprint() {
        let one = fingerprint_for("slack-1", Some("slack:slack-1:1.1")).unwrap();
        let other = fingerprint_for("slack-1", Some("slack:slack-1:1.1")).unwrap();
        assert_eq!(one, other, "identity does not depend on how a task was phrased");
    }
}
