//! The reader of VS Code theme packages from Open VSX, which gets a file that a
//! stranger wrote. Two ways in: the bytes as the package itself, and, so that
//! the code behind the ZIP is reached too, text files put into a good ZIP.
//!
//! It never panics, and what it hands on keeps its promises: a license from the
//! list, 1 to 40 themes, bounded labels, paths inside the package, and a
//! refusal that says something.
#![no_main]

use std::io::{Cursor, Write};

use bridge_core::themes::open_vsx::pack::{read, Wanted, LICENSES, MAX_THEMES};
use libfuzzer_sys::fuzz_target;
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

/// In the order the text files come in, one zero byte between two.
const FILES: [&str; 6] =
    ["extension/package.json", "extension/themes/a.json", "extension/LICENSE", "extension/package.nls.json", "extension/themes/b.json", "extension/themes/c.tmTheme"];
const WANTED: Wanted<'_> = Wanted { publisher: "ann", name: "dusk", version: "1.0.0", license: "MIT" };

fn packed(data: &[u8]) -> Vec<u8> {
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    for (name, content) in FILES.iter().zip(data.split(|&byte| byte == 0)) {
        writer.start_file(*name, options).expect("a good name");
        writer.write_all(content).expect("memory");
    }
    writer.finish().expect("memory").into_inner()
}

fuzz_target!(|data: &[u8]| {
    let Some((&way, rest)) = data.split_first() else { return };
    let bytes = if way % 8 == 0 { rest.to_vec() } else { packed(rest) };
    match read(&bytes, &WANTED) {
        Ok(found) => {
            assert!(LICENSES.contains(&found.license));
            assert!((1..=MAX_THEMES).contains(&found.themes.len()));
            assert!(found.copyright.is_none_or(|text| !text.is_empty() && text.encode_utf16().count() <= 1_000));
            for theme in &found.themes {
                assert!(theme.label.as_ref().is_none_or(|label| !label.is_empty() && label.chars().count() <= 200));
                assert!(theme.path.starts_with("extension/") && !theme.path.split('/').any(|part| part == ".." || part.is_empty()));
                assert!(theme.colors.values().all(|color| color.len() <= 128));
                assert!(theme.token_colors.len() <= 2_000);
            }
        }
        Err(why) => assert!(why.len() > 10 && why.len() < 300, "{why}"),
    }
});
