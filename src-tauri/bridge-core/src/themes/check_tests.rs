use super::*;
use sha2::{Digest, Sha256};

const CASES: &str = include_str!("../../../../testing/fixtures/themes/cases.ndjson");
const RULES: &str = include_str!("../../../../testing/fixtures/themes/rules.json");
const GENERATED: &str = include_str!("../../../../testing/fixtures/themes/generated.json");

fn cases() -> Vec<Value> {
    CASES.lines().map(|line| serde_json::from_str(line).unwrap()).collect()
}

fn text_of(case: &Value) -> String {
    let mut text = case["text"].as_str().unwrap().to_owned();
    if let Some(size) = case["padTo"].as_u64() {
        text.push_str(&" ".repeat(usize::try_from(size).unwrap() - text.len()));
    }
    text
}

/// One spelling for equal values: keys in order, no spaces.
fn canonical(value: &Value) -> String {
    match value {
        Value::Array(items) => format!("[{}]", items.iter().map(canonical).collect::<Vec<_>>().join(",")),
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let fields: Vec<String> = keys.into_iter().map(|key| format!("{}:{}", serde_json::to_string(key).unwrap(), canonical(&map[key]))).collect();
            format!("{{{}}}", fields.join(","))
        }
        other => other.to_string(),
    }
}

#[test]
fn every_shared_example_gets_its_verdict_and_the_field_at_fault() {
    let mut wrong = Vec::new();
    for case in cases() {
        let got = check_text(&text_of(&case));
        let agrees = match &got {
            Ok(_) => case["ok"] == true,
            Err(fault) => case["ok"] == false && case["field"] == fault.field.as_str(),
        };
        if !agrees {
            wrong.push(format!("{}: wanted {}, got {got:?}", case["id"], case["field"]));
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

#[test]
fn a_good_theme_comes_back_as_given_less_the_fields_bridge_does_not_know() {
    const KNOWN: &[&str] = &["version", "id", "name", "appearance", "canvas", "accent", "colors", "variants", "collection", "syntax", "source", "picture", "css"];
    for case in cases().into_iter().filter(|case| case["ok"] == true && !["good-collection-extra-field", "good-picture-extra-field"].iter().any(|id| case["id"] == *id)) {
        let theme = check_text(&text_of(&case)).unwrap();
        let mut given: Value = serde_json::from_str(case["text"].as_str().unwrap()).unwrap();
        given.as_object_mut().unwrap().retain(|key, _| KNOWN.contains(&key.as_str()));
        given["version"] = 1.into();
        if let Some(dim) = given.pointer_mut("/picture/dim").filter(|dim| dim.as_f64() == Some(30.0)) {
            *dim = 30.into();
        }
        for half in ["light", "dark"] {
            if let Some(weight) = given.pointer_mut(&format!("/syntax/{half}/keyword/font_weight")) {
                *weight = 700.into();
            }
        }
        assert_eq!(serde_json::to_value(&theme).unwrap(), given, "{}", case["id"]);
        assert_eq!(serde_json::from_value::<ThemeFile>(given).unwrap(), theme, "{}", case["id"]);
    }
}

#[test]
fn the_rules_are_the_shared_ones() {
    let rules: Value = serde_json::from_str(RULES).unwrap();
    for (name, limit) in [
        ("version", VERSION as usize),
        ("maxFileBytes", MAX_FILE_BYTES),
        ("maxThemes", super::super::MAX_THEMES),
        ("maxNameLength", MAX_NAME),
        ("maxIdLength", MAX_ID),
        ("maxCollectionIdLength", MAX_COLLECTION_ID),
        ("maxSyntaxTokens", MAX_SYNTAX_TOKENS),
        ("maxSyntaxTokenLength", MAX_SYNTAX_TOKEN),
        ("maxSceneLength", MAX_SCENE),
        ("maxBlur", MAX_BLUR as usize),
        ("maxCssBytes", MAX_CSS_BYTES),
        ("maxPublisherLength", MAX_PUBLISHER),
        ("maxLicenseLength", MAX_LICENSE),
        ("maxCopyrightLength", MAX_COPYRIGHT),
        ("maxUrlLength", MAX_URL),
        ("maxDepth", MAX_DEPTH),
    ] {
        assert_eq!(rules[name], limit, "{name}");
    }
    assert_eq!(rules["builtInIds"], serde_json::json!(BUILT_IN_IDS));
    assert_eq!(rules["sceneIds"], serde_json::json!(SCENE_IDS));
    assert_eq!(rules["reservedIds"], serde_json::json!(RESERVED_IDS));
    assert_eq!(rules["colorRoles"], serde_json::json!(COLOR_ROLES));
    assert!(BUILT_IN_IDS.iter().chain(SCENE_IDS).all(|id| RESERVED_IDS.contains(id)), "a saved theme cannot pass for a built-in one");
}

// The generator below is the one in `src/themes/check.test.ts`, line for line.

struct Random(u32);

impl Random {
    fn next(&mut self) -> u32 {
        self.0 = self.0.wrapping_add(0x6d2b_79f5);
        let state = self.0;
        let mut mixed = (state ^ (state >> 15)).wrapping_mul(state | 1);
        mixed ^= mixed.wrapping_add((mixed ^ (mixed >> 7)).wrapping_mul(mixed | 61));
        mixed ^ (mixed >> 14)
    }

    fn below(&mut self, count: usize) -> usize {
        self.next() as usize % count
    }
}

const BAD_MEMBERS: &[&str] = &[
    r#""version":2"#, r#""css":"a{b:url(x)}""#, r#""id":"Night""#, r#""id":"grove""#, r#""name":"""#, r#""name":"a\u202eb""#, r#""appearance":"dim""#, r#""colors":{}"#,
    r#""colors":{"canvas":"red"}"#, r##""colors":{"shadow":"#000000"}"##, r##""canvas":"#FFF""##, r#""variants":[]"#, r#""collection":{"id":"p"}"#, r#""syntax":{"dark":{"K":{}}}"#,
    r#""source":{"url":"http://a.b"}"#, r#""more":1e999"#, r#""more":"\ud800""#, r#""more":"#,
];
const NOISE: &[&str] = &["\"", "{", "}", "[", "]", ",", ":", "\\", "#", "G", "é", "\0", "\u{202e}", "null", "1e999", "\\ud800", "\"css\":1,", " "];

fn generated(bases: &[String], index: u32) -> String {
    let mut random = Random(index + 1);
    let mut text: Vec<char> = bases[random.below(bases.len())].chars().collect();
    if index % 2 == 0 {
        let hex: Vec<char> = "0123456789abcdef".chars().collect();
        let starts: Vec<usize> = (0..text.len()).filter(|&at| text[at] == '#' && at + 6 < text.len() && text[at + 1..at + 7].iter().all(|digit| hex.contains(digit))).collect();
        let edits = 1 + random.below(4);
        for _ in 0..if starts.is_empty() { 0 } else { edits } {
            let at = starts[random.below(starts.len())] + 1 + random.below(6);
            text[at] = hex[random.below(16)];
        }
        return text.into_iter().collect();
    }
    if random.below(2) == 0 {
        let end = text.iter().rposition(|character| *character == '}').unwrap();
        let head: String = text[..end].iter().collect();
        return format!("{head},{}}}", BAD_MEMBERS[random.below(BAD_MEMBERS.len())]);
    }
    for _ in 0..1 + random.below(3) {
        let at = random.below(text.len());
        let end = (at + random.below(3)).min(text.len());
        text.splice(at..end, NOISE[random.below(NOISE.len())].chars());
    }
    text.into_iter().collect()
}

#[test]
fn ten_thousand_generated_files_get_the_answers_typescript_gives() {
    let bases: Vec<String> = cases().iter().filter(|case| case["ok"] == true && case["padTo"].is_null()).map(text_of).collect();
    let mut digest = Sha256::new();
    let mut accepted = 0;
    for index in 0..10_000 {
        match check_text(&generated(&bases, index)) {
            Ok(theme) => {
                accepted += 1;
                digest.update(canonical(&serde_json::to_value(theme).unwrap()));
            }
            Err(_) => {
                assert!(index % 2 == 1, "file {index} stays good");
                digest.update("refused");
            }
        }
        digest.update("\n");
    }
    let sha256 = digest.finalize().iter().map(|byte| format!("{byte:02x}")).collect::<String>();
    assert_eq!(serde_json::json!({ "count": 10_000, "accepted": accepted, "sha256": sha256 }), serde_json::from_str::<Value>(GENERATED).unwrap());
}
