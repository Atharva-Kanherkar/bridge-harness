//! The `html_render` page checks and the injected head, on model-written HTML.
//! Nothing panics; the head always comes first and the page follows unchanged;
//! a reported viewport-height length is really in the page; a page wrapped in
//! an unclosed comment has no styles to report; and `html_render` refuses
//! exactly the pages the checks find a problem with.
#![no_main]

use bridge_core::html_render::{local_image_paths, page_document, page_problems, render, viewport_height_unit, Appearance};
use libfuzzer_sys::fuzz_target;
use serde_json::json;

fuzz_target!(|data: &[u8]| {
    let html = String::from_utf8_lossy(data);
    let html = html.as_ref();

    let found = viewport_height_unit(html);
    if let Some(found) = &found {
        assert!(html.contains(found.as_str()), "{found:?} is not in the page");
        let lower = found.to_ascii_lowercase();
        assert!(lower.ends_with("vh") || lower.ends_with("vb") || lower.ends_with("vmax"), "{found:?}");
    }
    if !html.contains("-->") {
        assert_eq!(viewport_height_unit(&format!("<!--{html}")), None);
    }
    for path in local_image_paths(html) {
        assert!(html.contains(path.as_str()));
    }

    for appearance in [Appearance::Dark, Appearance::Light] {
        let document = page_document(html, appearance);
        let head_end = document.find("</script>").expect("the bootstrap closes") + "</script>".len();
        let head_start = document.find("<meta charset=\"utf-8\"><meta http-equiv=\"Content-Security-Policy\"").expect("the head is present");
        let doctype = &document[..head_start];
        assert!(doctype.to_ascii_lowercase().starts_with("<!doctype"), "{doctype:?}");
        let rest = &document[head_end..];
        assert!(html.ends_with(rest), "the page follows the head unchanged");
    }

    let problems = page_problems(html, true);
    let reply = render(&json!({"html": html, "title": "Fuzz", "height": 300}));
    assert_eq!(reply["isError"].as_bool(), Some(!problems.is_empty()), "{problems:?}");
});
