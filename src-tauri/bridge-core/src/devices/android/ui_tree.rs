//! The accessibility tree from `uiautomator dump`.

use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;

use super::runner::{on_device, Runner, DEFAULT_TIMEOUT};
use super::sdk::AndroidSdk;
use crate::devices::{DeviceError, Result};

const DUMP_PATH: &str = "/sdcard/window_dump.xml";
/// The device writes this XML, so its nesting is not trusted.
const MAX_DEPTH: usize = 256;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Bounds {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Node {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub class_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_desc: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub package_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clickable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub focused: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bounds: Option<Bounds>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<Node>,
}

pub fn read(runner: &dyn Runner, sdk: &AndroidSdk, serial: &str) -> Result<Node> {
    // uiautomator reports an idle or root failure with exit 0 and leaves the
    // previous dump in place.
    runner.run(&sdk.adb, &on_device(serial, &["shell", "uiautomator", "dump", DUMP_PATH]), DEFAULT_TIMEOUT).ensure_no_error_line("uiautomator dump")?;
    let xml = runner.run(&sdk.adb, &on_device(serial, &["shell", "cat", DUMP_PATH]), DEFAULT_TIMEOUT).ensure_ok("read ui dump")?;
    parse(&xml.stdout)
}

/// A root that holds the top-level nodes.
pub fn parse(xml: &str) -> Result<Node> {
    static TAG: LazyLock<Option<Regex>> = LazyLock::new(|| {
        Regex::new(r#"(?s)<!--.*?-->|<!\[CDATA\[.*?\]\]>|<\?.*?\?>|<(/?)([A-Za-z_][\w.:-]*)((?:\s+[\w.:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(/?)>"#).ok()
    });
    let bad = |why: &str| DeviceError::failed(format!("Could not read the screen's accessibility tree: {why}"));
    let mut open: Vec<(String, Node)> = vec![(String::new(), Node::default())];
    let mut seen = false;
    let mut end = 0;
    for found in TAG.iter().flat_map(|pattern| pattern.captures_iter(xml)) {
        let Some(whole) = found.get(0) else { continue };
        if xml[end..whole.start()].contains('<') {
            return Err(bad("malformed tag"));
        }
        end = whole.end();
        let Some(tag) = found.get(2).map(|tag| tag.as_str()) else { continue };
        seen = true;
        let closes = &found[1] == "/";
        if !closes {
            if open.len() > MAX_DEPTH {
                return Err(bad("nested too deeply"));
            }
            open.push((tag.to_owned(), node(&found[3])));
        }
        if closes || &found[4] == "/" {
            let (Some((name, node)), Some((_, parent))) = (open.pop(), open.last_mut()) else {
                return Err(bad("mismatched tags"));
            };
            if name != tag {
                return Err(bad("mismatched tags"));
            }
            if tag == "node" {
                parent.children.push(node);
            } else {
                // <hierarchy> only wraps the nodes.
                parent.children.extend(node.children);
            }
        }
    }
    if !seen || open.len() != 1 || xml[end..].contains('<') {
        return Err(bad("it is empty or cut short"));
    }
    Ok(open.remove(0).1)
}

fn node(attributes: &str) -> Node {
    static ATTRIBUTE: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r#"(?s)([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')"#).ok());
    let mut node = Node::default();
    for found in ATTRIBUTE.iter().flat_map(|pattern| pattern.captures_iter(attributes)) {
        let value = decode(found.get(2).or_else(|| found.get(3)).map_or("", |value| value.as_str()));
        let flag = match value.as_str() {
            "true" => Some(true),
            "false" => Some(false),
            _ => None,
        };
        let text = (!value.is_empty()).then_some(value);
        match &found[1] {
            "class" => node.class_name = text,
            "text" => node.text = text,
            "resource-id" => node.resource_id = text,
            "content-desc" => node.content_desc = text,
            "package" => node.package_name = text,
            "clickable" => node.clickable = flag,
            "enabled" => node.enabled = flag,
            "focused" => node.focused = flag,
            "bounds" => node.bounds = text.as_deref().and_then(bounds),
            _ => {}
        }
    }
    node
}

/// `[left,top][right,bottom]`; negative for a node off the screen.
fn bounds(text: &str) -> Option<Bounds> {
    let mut sides = text.strip_prefix('[')?.strip_suffix(']')?.split("][").flat_map(|pair| pair.split(',')).map(|side| side.trim().parse().ok());
    let found = Bounds { left: sides.next()??, top: sides.next()??, right: sides.next()??, bottom: sides.next()?? };
    sides.next().is_none().then_some(found)
}

fn decode(text: &str) -> String {
    static ENTITY: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos));").ok());
    let Some(entity) = ENTITY.as_ref() else { return text.to_owned() };
    entity
        .replace_all(text, |found: &regex::Captures<'_>| {
            let number = found.get(1).map(|hex| u32::from_str_radix(hex.as_str(), 16)).or_else(|| found.get(2).map(|decimal| decimal.as_str().parse()));
            match (number, found.get(3).map(|name| name.as_str())) {
                (Some(code), _) => code.ok().and_then(char::from_u32).map_or_else(|| found[0].to_owned(), String::from),
                (_, Some("amp")) => "&".into(),
                (_, Some("lt")) => "<".into(),
                (_, Some("gt")) => ">".into(),
                (_, Some("quot")) => "\"".into(),
                _ => "'".into(),
            }
        })
        .into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_nested_nodes() {
        let tree = parse(r#"<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0"><node index="0" text="" class="android.widget.FrameLayout" package="com.acme" clickable="false" bounds="[0,0][1080,2400]"><node text="Fish &amp; &quot;chips&quot; &#128512;" resource-id="com.acme:id/buy" content-desc="a > b" clickable="true" enabled="true" bounds="[-10,20][300,400]" /></node></hierarchy>"#).unwrap();
        let frame = &tree.children[0];
        assert_eq!((frame.text.as_deref(), frame.clickable, frame.children.len()), (None, Some(false), 1));
        let button = &frame.children[0];
        assert_eq!(button.text.as_deref(), Some("Fish & \"chips\" 😀"));
        assert_eq!(button.content_desc.as_deref(), Some("a > b"));
        assert_eq!(button.bounds, Some(Bounds { left: -10, top: 20, right: 300, bottom: 400 }));
    }

    #[test]
    fn broken_xml_is_an_error() {
        for xml in ["", "   ", "<hierarchy>", "<hierarchy><node></hierarchy>", "</node>", "<hierarchy></hierarchy><node", "<hierarchy><node text=\"a></hierarchy>"] {
            assert!(parse(xml).is_err(), "{xml:?}");
        }
        assert!(parse(&format!("{}{}", "<node>".repeat(5000), "</node>".repeat(5000))).is_err());
    }
}
