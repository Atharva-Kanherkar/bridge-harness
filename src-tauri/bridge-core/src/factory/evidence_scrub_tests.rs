use std::io::Write;

use super::*;

const PROXY: &str = "proxy-pass-7f3a9c2e1b";
const JWT: &str = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEyMyJ9.c2lnbmF0dXJlLXZhbHVlLWhlcmU";
const GITHUB: &str = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";

fn scrubber() -> Scrubber {
    Scrubber::new([PROXY.to_owned(), "short".to_owned()])
}

fn text(input: &str) -> (String, BTreeMap<String, u32>) {
    scrubber().text(input).unwrap()
}

#[test]
fn issued_values_and_vendor_credentials_are_redacted() {
    let log = format!("curl -u bridge:{PROXY} https://proxy\nAuthorization: Bearer {JWT}\nGITHUB_TOKEN={GITHUB}\nshort stays\n");
    let (clean, redactions) = text(&log);
    for secret in [PROXY, JWT, GITHUB] {
        assert!(!clean.contains(secret), "{secret} leaked: {clean}");
    }
    assert!(clean.contains("bridge:[redacted]"));
    assert!(clean.contains("short stays"), "values under 8 characters are left alone");
    assert_eq!(redactions.get("known"), Some(&1));
    assert!(redactions.keys().any(|kind| kind == "bearer" || kind == "jwt"), "{redactions:?}");
}

#[test]
fn personal_data_is_redacted_and_look_alikes_stay() {
    let log = "user ada@example.com signed up\nssn 123-45-6789 and 000-12-3456 and 900-12-3456\ncard 4111 1111 1111 1111 and 4111 1111 1111 1112\n";
    let (clean, redactions) = text(log);
    assert!(clean.contains("user [redacted:email] signed up"));
    assert!(clean.contains("ssn [redacted:ssn] and 000-12-3456 and 900-12-3456"), "{clean}");
    assert!(clean.contains("card [redacted:card] and 4111 1111 1111 1112"), "{clean}");
    assert_eq!((redactions["email"], redactions["ssn"], redactions["card"]), (1, 1, 1));
}

#[test]
fn random_tokens_go_and_digests_identifiers_and_paths_stay() {
    let random = "Zk9pQ2xVbW1wN3RyR0hvWk3xY2dQaXJzT1pXa0Fq";
    let sha = "4f1c2a9be07d5e8813c6f0a2d9b47e15c3a8f60d";
    let digest = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    let ident = "factory_verification_is_additive_over_1_88";
    let path = "src/components/factory/VerificationPanel.tsx";
    let (clean, redactions) = text(&format!("key {random}\nhead {sha}\nsha256 {digest}\ntest {ident}\nfile {path}\n"));
    assert!(clean.contains("key [redacted:entropy]"), "{clean}");
    for kept in [sha, digest, ident, path] {
        assert!(clean.contains(kept), "{kept} was redacted: {clean}");
    }
    assert_eq!(redactions.get("entropy"), Some(&1));
}

#[test]
fn the_report_names_kinds_and_counts_never_values() {
    let (_, redactions) = text(&format!("{PROXY} {PROXY} ada@example.com"));
    let shown = format!("{redactions:?}");
    assert!(!shown.contains(PROXY) && !shown.contains("ada@"));
    assert_eq!(redactions["known"], 2);
}

#[test]
fn text_must_be_utf8() {
    assert_eq!(scrubber().scrub(Shape::Text, &[0xff, 0xfe]).unwrap_err(), ScrubError::NotText);
}

#[test]
fn a_binary_with_an_embedded_credential_is_refused_and_a_clean_one_kept() {
    let mut png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
    png.extend_from_slice(&[0, 1, 2, 3, 250, 251]);
    let clean = scrubber().scrub(Shape::Binary, &png).unwrap();
    assert_eq!(clean.bytes, png, "kept byte for byte");

    let mut tainted = png.clone();
    tainted.extend_from_slice(format!("tEXtComment\0{GITHUB}").as_bytes());
    assert!(matches!(scrubber().scrub(Shape::Binary, &tainted), Err(ScrubError::Unscrubbed(_))));
    let mut issued = png;
    issued.extend_from_slice(PROXY.as_bytes());
    assert_eq!(scrubber().scrub(Shape::Binary, &issued).unwrap_err(), ScrubError::Unscrubbed("value Bridge issued".into()));
}

fn zip_of(entries: &[(&str, &str)]) -> Vec<u8> {
    let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    for (name, body) in entries {
        writer.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
        writer.write_all(body.as_bytes()).unwrap();
    }
    writer.finish().unwrap().into_inner()
}

#[test]
fn an_archive_is_scanned_entry_by_entry() {
    let clean = zip_of(&[("trace.trace", "{\"type\":\"action\",\"name\":\"click\"}"), ("network.json", "{}")]);
    assert_eq!(scrubber().scrub(Shape::Archive, &clean).unwrap().bytes, clean);
    let leaky = zip_of(&[("network.json", &format!("{{\"authorization\":\"Bearer {JWT}\"}}"))]);
    assert!(matches!(scrubber().scrub(Shape::Archive, &leaky), Err(ScrubError::Unscrubbed(_))), "the deflated entry is read, not the compressed bytes");
    assert!(matches!(scrubber().scrub(Shape::Archive, b"not a zip"), Err(ScrubError::BadArchive(_))));
}

#[test]
fn checks_behind_the_redactions() {
    assert!(luhn("4111111111111111") && luhn("4111-1111-1111-1111"));
    assert!(!luhn("4111111111111112") && !luhn("0000000000000000") && !luhn("411111111111"));
    assert!(valid_ssn("123-45-6789") && !valid_ssn("666-45-6789") && !valid_ssn("123-00-6789") && !valid_ssn("123-45-0000"));
    assert!(shannon_entropy("aaaa") < 0.001);
    assert!((shannon_entropy("abcd") - 2.0).abs() < 1e-9);
}

#[test]
fn every_detector_pattern_compiles_and_a_missing_one_refuses() {
    for pattern in [&*EMAIL, &*SSN, &*CARD, &*TOKEN] {
        assert!(pattern.is_some());
    }
    let refused = replace_valid(&None, "a@b.co", "[redacted:email]", |_| true);
    assert!(matches!(refused, Err(ScrubError::Unscrubbed(_))));
}
