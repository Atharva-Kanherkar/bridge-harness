//! The clone guard's response scrubber on raw bytes. Text the person typed
//! that clears the floor never reaches the agent in any form the guard tracks,
//! text under the floor is never touched, and scrubbing never panics and is
//! idempotent.
//!
//! The floor and the encoders are restated here rather than imported, so the
//! target checks the guard against an independent oracle.
//!
//! One case is excluded on purpose: a form that overlaps the placeholder
//! `[redacted]` (it starts with `]`, ends with `[`, or contains or sits inside
//! `[redacted]`). Replacing one occurrence can then rebuild the form from the
//! placeholder and the page text beside it, so neither "no form survives" nor
//! idempotence can hold. Every occurrence in the input is still broken; the
//! target checks only that nothing panics there.
#![no_main]

use bridge_core::browser_clone_guard::GuardState;
use libfuzzer_sys::fuzz_target;
use serde_json::{json, Value};

const PLACEHOLDER: &str = "[redacted]";
const HOST: &str = "shop.example";
const LITERALS: &[&str] = &["true", "false", "null", "undefined", "none", "yes", "no", "on", "off", "enabled", "disabled"];

fn clears_floor(text: &str) -> bool {
    let trimmed = text.trim();
    trimmed.chars().count() >= 8 && !LITERALS.iter().any(|literal| trimmed.eq_ignore_ascii_case(literal))
}

fn percent(text: &str) -> String {
    text.bytes()
        .map(|byte| {
            if byte.is_ascii_alphanumeric() || b"-_.~".contains(&byte) {
                (byte as char).to_string()
            } else {
                format!("%{byte:02X}")
            }
        })
        .collect()
}

fn hex(bytes: &[u8], upper: bool) -> String {
    bytes.iter().map(|byte| if upper { format!("{byte:02X}") } else { format!("{byte:02x}") }).collect()
}

fn base64(bytes: &[u8], url: bool, pad: bool) -> String {
    let alphabet: &[u8] = if url {
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
    } else {
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
    };
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let n = chunk.iter().enumerate().fold(0u32, |n, (i, byte)| n | (u32::from(*byte) << (16 - 8 * i)));
        let digits = chunk.len() + 1;
        for i in 0..4 {
            if i < digits {
                out.push(alphabet[((n >> (18 - 6 * i)) & 63) as usize] as char);
            } else if pad {
                out.push('=');
            }
        }
    }
    out
}

fn forms(text: &str) -> Vec<String> {
    let bytes = text.as_bytes();
    vec![
        text.to_owned(),
        percent(text),
        base64(bytes, false, true),
        base64(bytes, false, false),
        base64(bytes, true, true),
        base64(bytes, true, false),
        hex(bytes, false),
        hex(bytes, true),
    ]
}

/// Can replacing an occurrence of `form` with the placeholder leave `form`
/// standing again, built partly from the placeholder?
fn overlaps_placeholder(form: &str) -> bool {
    form.contains(PLACEHOLDER)
        || PLACEHOLDER.contains(form)
        || (1..PLACEHOLDER.len()).any(|k| form.ends_with(&PLACEHOLDER[..k]) || form.starts_with(&PLACEHOLDER[PLACEHOLDER.len() - k..]))
}

fn strings(value: &Value, out: &mut Vec<String>) {
    match value {
        Value::String(text) => out.push(text.clone()),
        Value::Array(items) => items.iter().for_each(|item| strings(item, out)),
        Value::Object(fields) => fields.iter().for_each(|(key, item)| {
            out.push(key.clone());
            strings(item, out);
        }),
        _ => {}
    }
}

fuzz_target!(|data: &[u8]| {
    let Some((&shape, rest)) = data.split_first() else { return };
    let Some((&cut, rest)) = rest.split_first() else { return };
    let cut = usize::from(cut).min(rest.len());
    let typed = String::from_utf8_lossy(&rest[..cut]).into_owned();
    let page = String::from_utf8_lossy(&rest[cut..]).into_owned();
    let (head, tail) = page.split_at(page.char_indices().nth(page.chars().count() / 2).map_or(page.len(), |(i, _)| i));

    // Embed the typed text raw and in every encoding, in strings, arrays,
    // nested objects and object keys, around page text.
    let all = forms(&typed);
    let pick = &all[usize::from(shape) % all.len()];
    let mut nested = serde_json::Map::new();
    for (i, form) in all.iter().enumerate() {
        nested.insert(format!("{i}"), json!([format!("{head}{form}{tail}"), i, null, shape & 1 == 0]));
    }
    let mut input = json!({
        "text": format!("{head}{pick}{tail}"),
        "list": all.iter().map(|form| format!("{form}{page}{form}")).collect::<Vec<_>>(),
        "nested": nested,
        "page": page,
        "count": shape,
    });
    if shape & 2 != 0 {
        input[format!("{head}{pick}")] = json!(tail);
    }
    let mut guard = GuardState::new();
    if shape & 4 != 0 {
        // A cookie owned by the same host, so forms of two secrets compete.
        guard.add_secret(HOST, page.trim());
    }
    let cookie_tracked = shape & 4 != 0 && {
        let mut probe = GuardState::new();
        probe.add_secret(HOST, page.trim());
        let mut value = json!(page.trim());
        probe.scrub_response(&mut value);
        value != json!(page.trim())
    };
    guard.add_typed_secret(HOST, &typed);

    let mut once = input.clone();
    guard.scrub_response(&mut once);

    if !clears_floor(&typed) {
        if !cookie_tracked {
            assert_eq!(once, input, "text under the floor was scrubbed: {typed:?}");
        }
        return;
    }
    let mut tracked = all.clone();
    if cookie_tracked {
        tracked.extend(forms(page.trim()));
    }
    if tracked.iter().any(|form| overlaps_placeholder(form)) {
        let mut twice = once.clone();
        guard.scrub_response(&mut twice);
        return;
    }
    let mut out = Vec::new();
    strings(&once, &mut out);
    for text in &out {
        for form in &all {
            assert!(!text.contains(form.as_str()), "{form:?} survived in {text:?} (typed {typed:?})");
        }
    }
    let mut twice = once.clone();
    guard.scrub_response(&mut twice);
    assert_eq!(twice, once, "scrubbing is not idempotent (typed {typed:?})");
});
