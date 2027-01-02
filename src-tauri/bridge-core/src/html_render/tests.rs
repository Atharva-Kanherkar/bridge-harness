use super::*;

fn page(body: &str) -> String {
    format!("<!doctype html><html><head><title>t</title></head><body>{body}</body></html>")
}

#[test]
fn viewport_height_units_are_found_in_sheets_attributes_and_script_written_styles() {
    for (html, found) in [
        ("<style>.a{height:100vh}</style>", "100vh"),
        ("<style>.a{min-height: -1.5dvh}</style>", "-1.5dvh"),
        ("<style>.a{height:2e1svh}</style>", "2e1svh"),
        ("<style>.a{block-size:50vb}</style>", "50vb"),
        ("<style>.a{height:80VMAX}</style>", "80VMAX"),
        ("<style>.a{height:calc(100lvh - 2px)}</style>", "100lvh"),
        ("<div style=\"height:100vh\"></div>", "100vh"),
        ("<div title='x' style='min-height: 90dvh'></div>", "90dvh"),
        ("<div style=height:30vh></div>", "30vh"),
        ("<script>document.body.innerHTML = '<div style=\"height:70vh\"></div>';</script>", "70vh"),
        ("<script>const css = `<style>.x{height:60svh}</style>`;</script>", "60svh"),
        ("<style media=\"(width > 400px)\">.a{height:100vh}</style>", "100vh"),
    ] {
        assert_eq!(viewport_height_unit(&page(html)).as_deref(), Some(found), "{html}");
    }
}

#[test]
fn lengths_that_do_not_follow_the_frame_height_pass() {
    for html in [
        "<style>.a{width:100vw;height:40vmin}</style>",
        "<style>/* height:100vh */ .a{height:320px}</style>",
        "<style>.a{content:\"100vh\"}</style>",
        "<style>.h-100vh{height:20px} .h\\+100vh{height:1px}</style>",
        "<style>.a{background:url(data:image/png;base64,AA1vh+/x)}</style>",
        "<!-- <div style=\"height:100vh\"></div> -->",
        "<p>Use 100vh with care.</p>",
        "<div title=\"style=height:100vh\"></div>",
        "<script>const label = '100vh is the viewport'; const big = 'aB3vhX';</script>",
        "<style>.a{height:100vhx}</style>",
        "<style>.a{height:100v}</style>",
        "<style>é{height:1px}</style>uéurl(",
    ] {
        assert_eq!(viewport_height_unit(&page(html)), None, "{html}");
    }
}

#[test]
fn the_scan_survives_unclosed_markup() {
    for html in ["<style>.a{height:", "<div style=\"height:", "<!-- open", "<script>'<style>", "<", "<a href=\"x", "<style>/*", "<style>\"abc"] {
        let _ = viewport_height_unit(html);
    }
    assert_eq!(viewport_height_unit("<style>.a{height:100vh"), Some("100vh".into()));
}

#[test]
fn local_image_paths_are_named_and_remote_or_embedded_images_are_not() {
    let html = page(r#"<img src="/Users/me/shot.png"><img src='file:///tmp/a.JPG'><div style="background:url(/tmp/b.svg)"></div><img src="https://x.dev/c.png"><img src="//cdn.x/d.png"><img src="data:image/png;base64,AAA"><img src="/Users/me/shot.png">"#);
    assert_eq!(local_image_paths(&html), vec!["/Users/me/shot.png", "file:///tmp/a.JPG", "/tmp/b.svg"]);
}

#[test]
fn render_accepts_a_valid_page_and_clamps_its_height() {
    let reply = render(&json!({"html": page("<svg width=\"100\" height=\"40\"></svg>"), "title": " Spend by month ", "height": 5000}));
    assert_eq!(reply["isError"], false);
    let text = reply["content"][0]["text"].as_str().unwrap();
    assert!(text.contains("\"Spend by month\" (2000px tall)"), "{text}");
    assert!(text.contains("Do not mention or describe the page"));
    let low = render(&json!({"html": page("x"), "title": "t", "height": 3}));
    assert!(low["content"][0]["text"].as_str().unwrap().contains("(80px tall)"));
}

#[test]
fn render_refuses_with_every_problem_listed() {
    let reply = render(&json!({"html": page("<div style=\"height:100vh\"><img src=\"/tmp/a.png\"></div>"), "title": "  ", "height": "tall"}));
    assert_eq!(reply["isError"], true);
    let text = reply["content"][0]["text"].as_str().unwrap();
    assert!(text.starts_with(REFUSAL_PREFIX), "{text}");
    for needle in ["viewport height unit (100vh)", "/tmp/a.png", "title:", "height:"] {
        assert!(text.contains(needle), "missing {needle:?} in {text}");
    }
    let empty = render(&json!({"title": "t", "height": 100}));
    assert!(empty["content"][0]["text"].as_str().unwrap().contains("html: pass the full page"));
    let long_title = render(&json!({"html": page("x"), "title": "t".repeat(MAX_TITLE_CHARS + 1), "height": 100}));
    assert_eq!(long_title["isError"], true);
    let big = render(&json!({"html": "x".repeat(MAX_HTML_BYTES + 1), "title": "t", "height": 100}));
    assert!(big["content"][0]["text"].as_str().unwrap().contains("the limit is 512000"));
}

#[test]
fn the_head_comes_first_after_the_doctype_and_carries_csp_theme_base_and_bootstrap() {
    let document = page_document("  <!DOCTYPE html><html lang=\"en\"><body>hi</body></html>", Appearance::Dark);
    assert!(document.starts_with("<!DOCTYPE html><meta charset=\"utf-8\"><meta http-equiv=\"Content-Security-Policy\""), "{document}");
    let head_end = document.find("</script>").unwrap();
    assert!(head_end < document.find("<html lang").unwrap());
    assert!(document.contains(&format!("<style id=\"{THEME_STYLE_ID}\">:root{{color-scheme:dark;")));
    assert!(document.contains("ui/notifications/size-changed"));
    let bare = page_document("<p>fragment</p>", Appearance::Light);
    assert!(bare.starts_with("<!doctype html><meta charset=\"utf-8\">"));
    assert!(bare.ends_with("<p>fragment</p>"));
    assert!(bare.contains("color-scheme:light;"));
}

#[test]
fn the_csp_allows_https_and_inline_code_but_no_plain_http_frames_or_forms() {
    let csp = PAGE_CSP.trim();
    for needle in ["default-src 'none'", "script-src 'unsafe-inline' 'unsafe-eval' https:", "connect-src https:", "img-src data: blob: https:", "frame-src 'none'", "base-uri 'none'", "form-action 'none'"] {
        assert!(csp.contains(needle), "missing {needle}");
    }
    assert!(!csp.contains("http:"), "plain http would reach loopback and LAN services");
    assert!(!csp.contains('"'), "the CSP sits inside a double-quoted attribute");
    assert!(!PAGE_BOOTSTRAP.to_ascii_lowercase().contains("</script"));
    assert!(!PAGE_BASE_CSS.contains("</style"));
}

#[test]
fn the_theme_comes_from_bridges_own_tokens_in_both_modes() {
    let expected = [
        "--background", "--foreground", "--muted", "--muted-foreground", "--card", "--card-foreground", "--popover",
        "--popover-foreground", "--secondary", "--secondary-foreground", "--border", "--input", "--ring", "--primary",
        "--primary-foreground", "--accent", "--accent-foreground", "--accent-surface", "--accent-surface-foreground",
        "--destructive", "--destructive-foreground", "--destructive-surface", "--warning", "--warning-foreground",
        "--warning-surface", "--success", "--success-foreground", "--info", "--info-foreground", "--code-background",
        "--code-foreground", "--chart-1", "--chart-2", "--chart-3", "--chart-4", "--chart-5", "--chart-6", "--radius",
        "--font-sans", "--font-mono",
    ];
    for appearance in [Appearance::Dark, Appearance::Light] {
        let variables = theme_variables(appearance);
        let names: Vec<&str> = variables.iter().map(|(name, _)| name.as_str()).collect();
        for name in expected {
            assert!(names.contains(&name), "{appearance:?} is missing {name}");
        }
        assert_eq!(names.len(), expected.len());
        assert!(variables.iter().all(|(_, value)| safe_value(value)));
    }
    let value = |appearance, name: &str| theme_variables(appearance).iter().find(|(token, _)| token == name).unwrap().1.clone();
    assert_eq!(value(Appearance::Light, "--background"), "#fbfbfa");
    assert_eq!(value(Appearance::Dark, "--background"), "#0b0b0c");
    assert_eq!(value(Appearance::Dark, "--chart-1"), "#5688cf");
    assert_eq!(value(Appearance::Light, "--accent-surface"), "color-mix(in srgb, #5b63d3 14%, transparent)");
    assert_eq!(value(Appearance::Light, "--radius"), "10px");
}

#[test]
fn unsafe_theme_values_are_refused() {
    for value in ["red;x", "a{b", "c}d", "<x", "y>", "a\\b", ""] {
        assert!(!safe_value(value), "{value}");
    }
    assert!(safe_value("color-mix(in srgb, #fff 14%, transparent)"));
}

#[test]
fn tool_definitions_are_read_only_flat_schemas_without_em_dashes() {
    for definition in [render_definition(), preview_definition()] {
        assert_eq!(definition["annotations"]["readOnlyHint"], true);
        assert_eq!(definition["annotations"]["destructiveHint"], false);
        let schema = serde_json::to_string(&definition["inputSchema"]).unwrap();
        for keyword in ["oneOf", "anyOf", "allOf", "$ref"] {
            assert!(!schema.contains(keyword), "{keyword}");
        }
        assert!(!definition["description"].as_str().unwrap().contains('\u{2014}'));
    }
    assert_eq!(render_definition()["inputSchema"]["required"], json!(["html", "title", "height"]));
    assert_eq!(preview_definition()["inputSchema"]["required"], json!(["html"]));
    let text = render_description();
    for needle in ["html_preview", "most turns need none", "--chart-1", "vh units", "data: URIs"] {
        assert!(text.contains(needle), "missing {needle}");
    }
}

#[test]
fn preview_refuses_bad_pages_before_starting_a_browser_and_explains_a_missing_one() {
    let never = |_: &str, _: u32, _: Appearance| -> Result<preview::Capture, String> { panic!("no browser for a refused page") };
    let reply = preview_with(&json!({"html": "<style>.a{height:100vh}</style>"}), never);
    assert_eq!(reply["isError"], true);
    assert!(reply["content"][0]["text"].as_str().unwrap().starts_with(REFUSAL_PREFIX));
    let missing = preview_with(&json!({"html": page("ok")}), |_: &str, _: u32, _: Appearance| Err("no Chrome, Brave or Chromium is installed".to_owned()));
    assert_eq!(missing["isError"], true);
    let text = missing["content"][0]["text"].as_str().unwrap();
    assert!(text.contains("The preview could not run: no Chrome"), "{text}");
    assert!(text.contains("html_render still works"), "{text}");
}

#[test]
fn preview_clamps_width_defaults_to_dark_and_loads_the_injected_page() {
    let seen = std::cell::RefCell::new(Vec::new());
    let capture = |document: &str, width: u32, appearance: Appearance| {
        seen.borrow_mut().push((document.contains("Content-Security-Policy"), width, appearance));
        Ok(preview::Capture { png_base64: "AAAA".into(), width, content_height: 120, captured_height: 120, console: vec![("warning".into(), "w".into())] })
    };
    let reply = preview_with(&json!({"html": page("<img src=\"/tmp/x.png\">"), "width": 10}), capture);
    preview_with(&json!({"html": page("ok"), "width": 99999, "appearance": "light"}), capture);
    preview_with(&json!({"html": page("ok")}), capture);
    assert_eq!(*seen.borrow(), vec![(true, MIN_PREVIEW_WIDTH, Appearance::Dark), (true, MAX_PREVIEW_WIDTH, Appearance::Light), (true, COLUMN_WIDTH, Appearance::Dark)]);
    assert_eq!(reply["isError"], false);
    let summary: Value = serde_json::from_str(reply["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(summary["contentHeight"], 120);
    assert_eq!(summary["localImagesNotLoaded"], json!(["/tmp/x.png"]));
    assert_eq!(summary["consoleMessages"], json!([{"level": "warning", "text": "w"}]));
    assert_eq!(reply["content"][1], json!({"type": "image", "data": "AAAA", "mimeType": "image/png"}));
}

/// Runs against a real Chrome-family browser when one is installed.
#[cfg(target_os = "macos")]
#[test]
fn a_real_browser_previews_the_page_with_its_height_console_and_png() {
    if crate::browser_clone::discover_browser().is_none() {
        eprintln!("skipped: no Chrome-family browser installed");
        return;
    }
    let html = page("<div style=\"height:300px;background:var(--chart-1)\">bar</div><script>console.warn('drawn', 2); missing();</script><img src=\"/tmp/nope.png\">");
    let reply = preview_call(&json!({"html": html, "width": 400, "appearance": "light"}));
    assert_eq!(reply["isError"], false, "{reply}");
    let summary: Value = serde_json::from_str(reply["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(summary["width"], 400);
    let height = summary["contentHeight"].as_u64().unwrap();
    assert!((300..400).contains(&height), "{summary}");
    let console = summary["consoleMessages"].to_string();
    assert!(console.contains("drawn 2"), "{console}");
    assert!(console.contains("missing is not defined"), "{console}");
    assert_eq!(summary["localImagesNotLoaded"], json!(["/tmp/nope.png"]));
    assert_eq!(reply["content"][1]["mimeType"], "image/png");
    let png = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, reply["content"][1]["data"].as_str().unwrap()).unwrap();
    assert!(png.starts_with(b"\x89PNG"));
}

/// Found by the `html_render_page` fuzz target: a doctype ends at its first
/// `>`, as the HTML tokenizer ends it, even when that `>` closes something
/// that looks like a tag. Nothing else of the page goes before the head.
#[test]
fn a_doctype_that_swallows_a_tag_still_ends_at_its_first_angle_bracket() {
    let html = "<!DOCTYPE ha{heiyle=\"minht:37s`</script><p>after</p>";
    let document = page_document(html, Appearance::Dark);
    let head = page_head(&theme_rule(Appearance::Dark));
    assert!(document.starts_with(&format!("<!DOCTYPE ha{{heiyle=\"minht:37s`</script>{head}")), "{document}");
    assert!(document.ends_with("<p>after</p>"));
}

#[test]
fn the_block_policy_is_the_frame_policy_and_replaces_the_chat_policy() {
    // `HTML_POLICY` is string literals joined with `+`.
    let frame = include_str!("../../../../shared/interactive/frame.ts");
    let start = frame.find("export const HTML_POLICY =").expect("HTML_POLICY in frame.ts");
    let end = start + frame[start..].find("\";\n").expect("the policy's end") + 2;
    let policy: String = frame[start..end].split('"').skip(1).step_by(2).collect();
    assert_eq!(policy, BLOCK_CSP);
    let document = block_document("<p>hi</p>", Appearance::Dark);
    assert!(document.contains(BLOCK_CSP) && !document.contains(PAGE_CSP.trim()), "{document}");
    assert!(document.ends_with("<p>hi</p>"));
}

#[test]
fn a_block_is_previewed_with_the_style_and_limits_its_frame_in_a_note_has() {
    assert!(include_str!("../../../../src/components/interactive/widget.ts").contains(BLOCK_BODY_CSS));
    assert!(include_str!("../../../../src/components/interactive/rpc.ts").contains(&format!("maxHeight: {BLOCK_MAX_HEIGHT},")));
    let names = include_str!("../../../../src/mcp-apps/styleVariables.ts");
    for (name, source) in BLOCK_ALIASES {
        assert!(names.contains(&format!("[\"{name}\", read(\"{source}\")]")), "{name}");
    }
    assert_eq!(names.matches("[\"--color-").count(), BLOCK_ALIASES.len());
    let document = block_document("<!doctype html><p>hi</p>", Appearance::Dark);
    assert!(document.contains("copy:async()=>"), "{document}");
    assert!(document.starts_with("<!doctype html><meta charset=\"utf-8\">"), "{document}");
    assert!(document.contains("--chart-1:#5688cf;") && document.contains("--color-text-primary:var(--foreground);"));
    assert!(!document.contains(PAGE_BASE_CSS.trim()), "chat's gutter is not in a note");
}

#[test]
fn a_block_gets_the_pen_only_when_it_draws_a_sketch() {
    assert!(include_str!("../../../../shared/interactive/sketch.ts").contains(&format!("/{SKETCH_CALL}/")));
    let pen = "window.sketch = sketch";
    let sketch = "<script>\nsketch(\"Nothing ships early\", \"\", s => {});\n</script>";
    let document = block_document(sketch, Appearance::Dark);
    assert!(document.contains(pen) && document.contains(".sk-paper{") && document.ends_with(sketch));
    for html in ["<p>sketch</p>", "<script>function sketch(p) {}\nnew p5(sketch)</script>", "<script>p.sketch('x')</script>"] {
        assert_eq!(sketch_call(html), None, "{html}");
        assert!(!block_document(html, Appearance::Dark).contains(pen), "{html}");
    }
    for source in [SKETCH_KIT, SKETCH_CSS] {
        let lower = source.to_lowercase();
        assert!(!lower.contains("</script") && !lower.contains("</style") && !lower.contains("http"), "nothing closes its element or names a host");
    }
}

/// A real browser reports a script that never yields as [`preview::TOO_LONG`],
/// which is what `notes_html` refuses on.
#[cfg(target_os = "macos")]
#[test]
fn a_real_browser_reports_an_endless_loop_as_too_long() {
    if crate::browser_clone::discover_browser().is_none() {
        eprintln!("skipped: no Chrome-family browser installed");
        return;
    }
    let document = block_document("<p>before</p><script>for(;;){}</script>", Appearance::Dark);
    let minute = std::time::Duration::from_secs(60);
    let error = preview::capture_within(&document, 640, Appearance::Dark, minute, std::time::Duration::from_secs(5)).unwrap_err();
    assert_eq!(error, preview::TOO_LONG);
}

/// A block meets the limits of its frame in the preview: a dialog does not
/// hold the page, storage throws, and the page cannot leave for a local file.
#[cfg(target_os = "macos")]
#[test]
fn a_real_browser_previews_a_block_under_its_frames_limits() {
    if crate::browser_clone::discover_browser().is_none() {
        eprintln!("skipped: no Chrome-family browser installed");
        return;
    }
    let html = "<div style=\"height:300px;background:var(--chart-1)\">bar</div><script>alert('hi');try{localStorage.setItem('a','1');console.log('stored')}catch(error){console.warn(error.name)}bridge.storage.get('personal','a').then(item=>console.info('saved '+item.value));location.href='file:///etc/hosts';</script>";
    let minute = std::time::Duration::from_secs(60);
    let shot = preview::capture_within(&block_document(html, Appearance::Dark), 640, Appearance::Dark, minute, minute).unwrap();
    assert_eq!(shot.content_height, 300, "no gutter, and the block's own page is still shown");
    let lines: Vec<&str> = shot.console.iter().map(|(_, text)| text.as_str()).collect();
    assert!(lines.contains(&"SecurityError") && !lines.contains(&"stored"), "{lines:?}");
    assert!(lines.contains(&"saved null"), "{lines:?}");
    assert!(lines.iter().any(|line| line.starts_with("Blocked: the page tried to navigate to file:///etc/hosts")), "{lines:?}");
}
