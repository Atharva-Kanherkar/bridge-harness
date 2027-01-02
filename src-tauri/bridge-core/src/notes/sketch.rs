//! Sketches in notes: an HTML block whose script calls `sketch("...")` is drawn
//! by Bridge's own pen (`shared/interactive/sketch-kit.js`). The block keeps
//! the call, so its words are strings in a script; this finds them for search
//! and for `notes_read`.

/// How an agent draws one. Part of the `notes_html` description.
pub const GUIDE: &str = include_str!("sketch-guide.md");

/// Options whose value is a setting and not words in the picture.
const SETTINGS: [&str; 3] = ["icon", "tone", "align"];

/// The words the sketches in `source` show, in the order they are written:
/// every string from the first `sketch("...")` to the end of its script.
pub fn words(source: &str) -> Vec<String> {
    let Some(start) = crate::html_render::sketch_call(source) else { return Vec::new() };
    let script = &source[start..];
    let script = script.to_ascii_lowercase().find("</script").map_or(script, |end| &script[..end]);
    let mut found = Vec::new();
    let mut code = String::new();
    let mut rest = script.chars().peekable();
    while let Some(c) = rest.next() {
        match c {
            '/' if rest.peek() == Some(&'/') => while rest.next().is_some_and(|c| c != '\n') {},
            '/' if rest.peek() == Some(&'*') => {
                rest.next();
                let mut last = ' ';
                while let Some(c) = rest.next() {
                    if last == '*' && c == '/' {
                        break;
                    }
                    last = c;
                }
            }
            '"' | '\'' | '`' => {
                let text = string(c, &mut rest);
                if !is_setting(&code) && !text.is_empty() {
                    found.push(text);
                }
                code.clear();
            }
            _ => code.push(c),
        }
    }
    found
}

/// The string that `quote` opened, its escapes read and its whitespace folded.
fn string(quote: char, rest: &mut std::iter::Peekable<std::str::Chars<'_>>) -> String {
    let mut text = String::new();
    while let Some(c) = rest.next() {
        match c {
            _ if c == quote => break,
            '\\' => match rest.next() {
                Some('n' | 't' | 'r' | '\n') => text.push(' '),
                Some('u') => text.extend(escaped(rest)),
                Some(c) => text.push(c),
                None => break,
            },
            _ => text.push(c),
        }
    }
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The character of a `\uXXXX` or `\u{X}` escape.
fn escaped(rest: &mut std::iter::Peekable<std::str::Chars<'_>>) -> Option<char> {
    let digits: String = if rest.peek() == Some(&'{') {
        rest.next();
        rest.by_ref().take_while(|c| *c != '}').collect()
    } else {
        rest.by_ref().take(4).collect()
    };
    u32::from_str_radix(&digits, 16).ok().and_then(char::from_u32)
}

/// Whether the code before a string names a setting: `icon: `, `"tone": `.
fn is_setting(code: &str) -> bool {
    let Some(key) = code.trim_end().strip_suffix(':') else { return false };
    let key = key.trim_end();
    SETTINGS.iter().any(|setting| {
        key.strip_suffix(setting).is_some_and(|before| !before.ends_with(|c: char| c.is_alphanumeric() || c == '_' || c == '$'))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_sketchs_words_are_found_and_its_settings_are_not() {
        let source = r##"<script>
sketch("Nothing ships early", 'The API\'s check', s => {
  // don't read this "comment"
  const a = s.box(0, 0, 120, 80, { title: "Ana", icon: "person", tone: 'accent' });
  const b = s.box(200, 0, 150, 80, { title: "\u6ce8\u6587", text: `checks the cart,\nholds the stock` }); /* "nor" this */
  s.arrow(a, b, { label: "write", align: "middle" });
  s.note(0, 120, "在庫を確認");
});
</script><p title="not this">after</p>"##;
        assert_eq!(words(source), ["Nothing ships early", "The API's check", "Ana", "注文", "checks the cart, holds the stock", "write", "在庫を確認"]);
    }

    #[test]
    fn a_block_without_a_sketch_has_no_words_of_one() {
        for source in ["", "<p>sketch</p>", "<script>function sketch(p) { p.text('hi') }</script>", "<script>p.sketch('hi')</script>", "<script>resketch('hi')</script>"] {
            assert!(words(source).is_empty(), "{source}");
        }
    }

    #[test]
    fn a_source_cut_anywhere_is_read_without_a_panic() {
        let source = "<script>sketch(\"A\\u00e9\", 'b\\u{1F600}', s => { /* x */ s.note(0, 0, `é`) // y\n })";
        for end in (0..=source.len()).filter(|end| source.is_char_boundary(*end)) {
            words(&source[..end]);
        }
        assert_eq!(words(source), ["Aé", "b😀", "é"]);
    }

    #[test]
    fn the_guides_example_is_a_sketch() {
        assert!(GUIDE.chars().count() < 2600, "{}", GUIDE.chars().count());
        let found = words(GUIDE);
        assert_eq!(found[0], "Nothing ships before the bank says yes");
        assert!(found.iter().any(|words| words == "Orders") && !found.iter().any(|words| words == "database"));
    }
}
