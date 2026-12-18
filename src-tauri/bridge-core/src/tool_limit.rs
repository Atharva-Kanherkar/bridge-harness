use std::collections::HashSet;
use std::io;

use serde::Serialize;
use serde_json::{json, Map, Value};

pub const LIST_CEILING: usize = 32 * 1024;
pub const DOCUMENT_CEILING: usize = 32 * 1024;
pub const BOUNDED_CEILING: usize = 32 * 1024;
pub const WRITE_CEILING: usize = 32 * 1024;
pub const ERROR_CEILING: usize = 8 * 1024;

const MIN_CEILING: usize = 1024;
const _: () = assert!(LIST_CEILING >= MIN_CEILING);
const _: () = assert!(DOCUMENT_CEILING >= MIN_CEILING);
const _: () = assert!(BOUNDED_CEILING >= MIN_CEILING);
const _: () = assert!(WRITE_CEILING >= MIN_CEILING);
const _: () = assert!(ERROR_CEILING >= MIN_CEILING);

const MIN_TEXT: usize = 256;
const NAMED_PARTS: usize = 8;
const POINTER_BYTES: usize = 80;
const ROUNDS: usize = 8;
const UNCAPPED: usize = usize::MAX;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Class {
    List { key: &'static str },
    Document { key: &'static str },
    Bounded,
    Write,
}

impl Class {
    pub const fn ceiling(self) -> usize {
        match self {
            Class::List { .. } => LIST_CEILING,
            Class::Document { .. } => DOCUMENT_CEILING,
            Class::Bounded => BOUNDED_CEILING,
            Class::Write => WRITE_CEILING,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limit {
    pub class: Class,
    pub ceiling: usize,
}

impl Limit {
    pub const fn of(class: Class) -> Self {
        Self { class, ceiling: class.ceiling() }
    }
}

const TABLE: [(&str, Class); 48] = [
    ("notes_search", Class::List { key: "pages" }),
    ("memory_search", Class::List { key: "records" }),
    ("notes_read", Class::Document { key: "markdown" }),
    ("chats_search", Class::Bounded),
    ("chats_read", Class::Bounded),
    ("chats_history", Class::Bounded),
    ("settings_read", Class::Bounded),
    (crate::html_render::RENDER_TOOL, Class::Bounded),
    (crate::html_render::PREVIEW_TOOL, Class::Bounded),
    ("org_overview", Class::Bounded),
    ("list_people", Class::Bounded),
    ("person_usage", Class::Bounded),
    ("team_usage", Class::Bounded),
    ("repository_usage", Class::Bounded),
    ("plan_pressure", Class::Bounded),
    ("seats", Class::Bounded),
    ("decisions", Class::Bounded),
    ("sessions", Class::Bounded),
    ("search_prompts", Class::Bounded),
    ("sql_select", Class::Bounded),
    ("apps_draft", Class::Write),
    ("apps_open", Class::Write),
    ("notes_create", Class::Write),
    ("notes_edit", Class::Write),
    ("notes_append", Class::Write),
    ("notes_draw", Class::Write),
    ("notes_set", Class::Write),
    ("notes_publish", Class::Write),
    ("notes_share", Class::Write),
    ("artifacts_list", Class::List { key: "artifacts" }),
    ("artifacts_open", Class::Bounded),
    ("notes_comments_read", Class::Bounded),
    ("notes_comment_reply", Class::Write),
    ("memory_propose", Class::Write),
    ("playbook_propose", Class::Write),
    ("outgoing_draft", Class::Write),
    ("settings_change", Class::Write),
    ("notify_user", Class::Write),
    ("device_list", Class::List { key: "devices" }),
    ("device_ui", Class::List { key: "elements" }),
    ("device_logs", Class::Bounded),
    ("device_screenshot", Class::Bounded),
    ("device_open", Class::Write),
    ("device_touch", Class::Write),
    ("device_type", Class::Write),
    ("device_press", Class::Write),
    ("device_app", Class::Write),
    ("device_shut_down", Class::Write),
];

pub fn limit_of(tool: &str) -> Option<Limit> {
    TABLE.iter().find(|(name, _)| *name == tool).map(|(_, class)| Limit::of(*class))
}

pub fn bound_reply(tool: &str, arguments: &Value, reply: Value) -> Value {
    let limit = limit_of(tool).unwrap_or(Limit::of(Class::Write));
    bound_reply_within(tool, limit, ERROR_CEILING, arguments, reply)
}

pub fn bound_reply_within(tool: &str, limit: Limit, error_ceiling: usize, arguments: &Value, mut reply: Value) -> Value {
    let ceiling = if reply.get("isError").and_then(Value::as_bool) == Some(true) { error_ceiling } else { limit.ceiling };
    let Some(size) = reply.pointer("/content/0/text").and_then(Value::as_str).map(str::len) else {
        return reply;
    };
    if size <= ceiling {
        return reply;
    }
    let text = match reply.get_mut("structuredContent").map(Value::take) {
        Some(structured) => {
            let offset = arguments.get("offset").and_then(Value::as_u64).unwrap_or(0);
            let bounded = bound_value(tool, limit.class, ceiling, offset, structured);
            let text = serde_json::to_string_pretty(&bounded).unwrap_or_default();
            reply["structuredContent"] = bounded;
            text
        }
        None => bound_text(reply.pointer("/content/0/text").and_then(Value::as_str).unwrap_or_default(), ceiling),
    };
    if let Some(slot) = reply.pointer_mut("/content/0/text") {
        *slot = Value::String(text);
    }
    reply
}

fn bound_text(text: &str, ceiling: usize) -> String {
    let last = format!("Cut at the ceiling of {ceiling} bytes. The full text has {} bytes.", text.len());
    let kept = cut_text(text, ceiling.saturating_sub(last.len() + 1), 0);
    if kept.is_empty() {
        return char_start(&last, ceiling).to_owned();
    }
    let separator = if kept.ends_with('\n') { "" } else { "\n" };
    format!("{kept}{separator}{last}")
}

fn bound_value(tool: &str, class: Class, ceiling: usize, offset: u64, value: Value) -> Value {
    if pretty_len(&value) <= ceiling {
        return value;
    }
    let value = match value {
        object @ Value::Object(_) => object,
        other => json!({"result": other}),
    };
    let pager = |key, unit| Pager { tool, key, unit, ceiling, offset, full: 0 };
    match class {
        Class::List { key } if value.get(key).and_then(Value::as_array).is_some_and(|items| !items.is_empty()) => bound_list(pager(key, "item"), value),
        Class::Document { key } if value.get(key).and_then(Value::as_str).is_some_and(|text| !text.is_empty()) => bound_document(pager(key, "character"), value),
        _ => bound_whole(tool, class, ceiling, &value),
    }
}

fn bound_list(mut pager: Pager<'_>, mut rest: Value) -> Value {
    let key = pager.key;
    let items = match rest.get_mut(key).map(|slot| std::mem::replace(slot, Value::Array(Vec::new()))) {
        Some(Value::Array(items)) => items,
        _ => Vec::new(),
    };
    pager.full = items.len();
    let ceiling = pager.ceiling;
    let (settled, parts) = settle(&rest, key, ceiling);
    let probe = |kept: usize| {
        let page = pager.finish(with_part(settled.clone(), key, Value::Array(items[..kept].to_vec())), kept, &parts);
        (pretty_len(&page) <= ceiling).then_some(page)
    };
    if let Some(page) = search(1, items_within(&items, ceiling) + 1, probe) {
        return page;
    }
    let Some(first) = items.first() else { return pager.none_fits() };
    pager.single(&with_part(without_removed(rest, &parts), key, Value::Array(vec![first.clone()])), &parts).unwrap_or_else(|| pager.too_large(settled, &parts))
}

fn bound_document(mut pager: Pager<'_>, mut rest: Value) -> Value {
    let key = pager.key;
    let text = match rest.get_mut(key).map(|slot| std::mem::replace(slot, Value::String(String::new()))) {
        Some(Value::String(text)) => text,
        _ => String::new(),
    };
    pager.full = text.chars().count();
    let (settled, parts) = settle(&rest, key, pager.ceiling);
    if let Some(page) = document_page(&pager, &settled, &text, &parts) {
        return page;
    }
    let first = text.chars().next().map(String::from).unwrap_or_default();
    pager.single(&with_part(without_removed(rest, &parts), key, Value::String(first)), &parts).unwrap_or_else(|| pager.none_fits())
}

fn document_page(pager: &Pager<'_>, settled: &Value, text: &str, parts: &[Part]) -> Option<Value> {
    let mut guess = pager.full;
    let mut slack = 0;
    let mut best: Option<(usize, Value)> = None;
    for _ in 0..ROUNDS {
        let overhead = pretty_len(&pager.finish(settled.clone(), guess, parts));
        let Some(room) = pager.ceiling.checked_sub(overhead + slack) else { break };
        let end = prefix_end(text, room);
        let kept = text[..end].chars().count();
        if end == 0 || best.as_ref().is_some_and(|(longest, _)| *longest >= kept) {
            break;
        }
        let page = pager.finish(with_part(settled.clone(), pager.key, Value::String(text[..end].to_owned())), kept, parts);
        let size = pretty_len(&page);
        if size <= pager.ceiling {
            if kept == guess {
                return Some(page);
            }
            best = Some((kept, page));
        } else if kept == guess {
            slack += size - pager.ceiling;
        }
        guess = kept;
    }
    best.map(|(_, page)| page)
}

fn bound_whole(tool: &str, class: Class, ceiling: usize, value: &Value) -> Value {
    let notice = |parts: &[Part]| format!("Cut at the ceiling of {ceiling} bytes.{}{}{}", after_cut(tool, class), shortened(parts), other_source(tool));
    let shrunk = shrink(value, None, ceiling, &|candidate, parts| pretty_len(&finish(candidate.clone(), notice(parts), None)) <= ceiling);
    if shrunk.fits {
        return finish(shrunk.value, notice(&shrunk.parts), None);
    }
    only_cut(format!("Cut at the ceiling of {ceiling} bytes: the whole result was left out.{}", after_cut(tool, class)), None, ceiling)
}

fn after_cut(tool: &str, class: Class) -> &'static str {
    match class {
        Class::Write => " The change itself is complete: do not send it again.",
        _ if tool == crate::settings_tools::READ_TOOL => " Pass search to narrow it.",
        _ if tool.starts_with(crate::history_tools::PREFIX) => " Use a narrower query.",
        _ if crate::org_tools::TOOLS.contains(&tool) => " Use a narrower query or lower limit.",
        _ => "",
    }
}

fn other_source(tool: &str) -> &'static str {
    if tool == "notes_read" { " For the rows of a database, call notes_search with database." } else { "" }
}

fn settle(rest: &Value, key: &str, ceiling: usize) -> (Value, Vec<Part>) {
    let half = ceiling / 2;
    if pretty_len(rest) <= half {
        return (rest.clone(), Vec::new());
    }
    let fits = |candidate: &Value, _: &[Part]| pretty_len(candidate) <= half;
    let shrunk = shrink(rest, None, half, &fits);
    let Value::Object(map) = rest else { return (shrunk.value, shrunk.parts) };
    if shrunk.fits {
        return (shrunk.value, shrunk.parts);
    }
    let floor = |name: &String| shrunk.value.get(name.as_str()).map_or(0, pretty_len);
    let mut order: Vec<(usize, &String)> = map.keys().filter(|name| *name != key).map(|name| (floor(name), name)).collect();
    order.sort_by_key(|(size, _)| std::cmp::Reverse(*size));
    let probe = |removed: usize| {
        let gone: HashSet<&String> = order[..removed].iter().map(|(_, name)| *name).collect();
        let is_gone = |name: &String| gone.contains(name);
        let candidate: Map<String, Value> = map.iter().filter(|(name, _)| !is_gone(name)).map(|(name, part)| (name.clone(), part.clone())).collect();
        let shrunk = shrink(&Value::Object(candidate), None, half, &fits);
        shrunk.fits.then(|| {
            let mut parts = shrunk.parts;
            parts.extend(map.keys().filter(|name| is_gone(name)).map(|name| Part::Removed { key: name.clone() }));
            (shrunk.value, parts)
        })
    };
    search(0, order.len(), |kept| probe(order.len() - kept)).unwrap_or((shrunk.value, shrunk.parts))
}

fn without_removed(mut value: Value, parts: &[Part]) -> Value {
    if let Some(map) = value.as_object_mut() {
        let gone: HashSet<&str> = parts.iter().filter_map(|part| if let Part::Removed { key } = part { Some(key.as_str()) } else { None }).collect();
        map.retain(|name, _| !gone.contains(name.as_str()));
    }
    value
}

fn items_within(items: &[Value], ceiling: usize) -> usize {
    let mut total = 0usize;
    items
        .iter()
        .take_while(|item| {
            total = total.saturating_add(compact_len(item));
            total <= ceiling
        })
        .count()
}

struct Pager<'a> {
    tool: &'a str,
    key: &'static str,
    unit: &'static str,
    ceiling: usize,
    offset: u64,
    full: usize,
}

impl Pager<'_> {
    fn next(&self, kept: usize) -> u64 {
        self.offset.saturating_add(u64::try_from(kept).unwrap_or(u64::MAX))
    }

    fn notice(&self, kept: usize, parts: &[Part]) -> String {
        format!(
            "Cut at the ceiling of {} bytes: this reply holds {} and leaves out {}. Call {} again with offset {} and the same other arguments for the rest.{}",
            self.ceiling,
            count(kept, self.unit),
            self.full.saturating_sub(kept),
            self.tool,
            self.next(kept),
            shortened(parts)
        )
    }

    fn finish(&self, value: Value, kept: usize, parts: &[Part]) -> Value {
        if kept == self.full {
            let notice = format!("Cut at the ceiling of {} bytes: this reply holds all {}, and no call with offset returns more.{}{}", self.ceiling, count(kept, self.unit), shortened(parts), other_source(self.tool));
            return finish(value, notice, None);
        }
        self.paged(value, kept, parts)
    }

    fn paged(&self, value: Value, kept: usize, parts: &[Part]) -> Value {
        finish(value, self.notice(kept, parts), Some(self.next(kept)))
    }

    fn single(&self, candidate: &Value, settled: &[Part]) -> Option<Value> {
        let removed: Vec<Part> = settled.iter().filter(|part| matches!(part, Part::Removed { .. })).cloned().collect();
        let all = |parts: &[Part]| [parts, &removed].concat();
        let page = |value: Value, parts: &[Part]| self.finish(value, 1, &all(parts));
        let shrunk = shrink(candidate, Some(self.key), self.ceiling, &|value, parts| pretty_len(&page(value.clone(), parts)) <= self.ceiling);
        shrunk.fits.then(|| page(shrunk.value, &shrunk.parts))
    }

    fn too_large(&self, settled: Value, parts: &[Part]) -> Value {
        let notice = |parts: &[Part]| {
            format!(
                "Cut at the ceiling of {} bytes: the {} at offset {} is too large for one reply and is not in the reply. This reply holds 0 {}s and leaves out {}. Call {} again with offset {} and the same other arguments for the rest.{}",
                self.ceiling,
                self.unit,
                self.offset,
                self.unit,
                self.full,
                self.tool,
                self.next(1),
                shortened(parts)
            )
        };
        let page = finish(with_part(settled, self.key, Value::Array(Vec::new())), notice(parts), Some(self.next(1)));
        if pretty_len(&page) <= self.ceiling {
            return page;
        }
        only_cut(notice(&[]), Some(self.next(1)), self.ceiling)
    }

    fn none_fits(&self) -> Value {
        let text = format!(
            "Cut at the ceiling of {} bytes: not even one {} fits, so this reply leaves out all {}. Call {} again with offset {} to skip it.",
            self.ceiling,
            self.unit,
            count(self.full, self.unit),
            self.tool,
            self.next(1)
        );
        only_cut(text, Some(self.next(1)), self.ceiling)
    }
}

fn count(amount: usize, unit: &str) -> String {
    format!("{amount} {unit}{}", if amount == 1 { "" } else { "s" })
}

fn shortened(parts: &[Part]) -> String {
    if parts.is_empty() {
        return String::new();
    }
    let mut named: Vec<String> = parts.iter().take(NAMED_PARTS).map(Part::describe).collect();
    if parts.len() > NAMED_PARTS {
        named.push(format!("and {} more", parts.len() - NAMED_PARTS));
    }
    format!(" Shortened: {}.", named.join(", "))
}

fn with_part(mut value: Value, key: &str, part: Value) -> Value {
    if let Some(map) = value.as_object_mut() {
        map.insert(key.to_owned(), part);
    }
    value
}

fn finish(value: Value, cut: String, next: Option<u64>) -> Value {
    let mut map = match value {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    map.shift_remove("cut");
    map.shift_remove("next");
    map.insert("cut".to_owned(), Value::String(cut));
    if let Some(offset) = next {
        map.insert("next".to_owned(), json!({"offset": offset}));
    }
    Value::Object(map)
}

fn only_cut(text: String, next: Option<u64>, ceiling: usize) -> Value {
    let room = ceiling.saturating_sub(pretty_len(&finish(Value::Object(Map::new()), String::new(), next)));
    let end = fitting_end(&text, room);
    finish(Value::Object(Map::new()), text[..end].to_owned(), next)
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Part {
    Items { pointer: String, kept: usize, full: usize },
    Text { pointer: String, kept: usize, full: usize },
    Removed { key: String },
}

impl Part {
    fn describe(&self) -> String {
        let (pointer, kept, full, unit) = match self {
            Part::Items { pointer, kept, full } => (pointer, kept, full, "items"),
            Part::Text { pointer, kept, full } => (pointer, kept, full, "bytes"),
            Part::Removed { key } => return format!("{} is left out", char_start(&escape_key(key), POINTER_BYTES)),
        };
        format!("{} keeps {kept} of {full} {unit}", char_start(pointer, POINTER_BYTES))
    }
}

fn escape_key(key: &str) -> String {
    format!("/{}", key.replace('~', "~0").replace('/', "~1"))
}

#[derive(Debug, Clone, Copy)]
struct Caps {
    items: usize,
    bytes: usize,
}

struct Shrunk {
    value: Value,
    parts: Vec<Part>,
    fits: bool,
}

fn shrink(value: &Value, protected: Option<&str>, ceiling: usize, fits: &dyn Fn(&Value, &[Part]) -> bool) -> Shrunk {
    let (longest_list, longest_text) = extent(value, protected);
    let list_high = longest_list.min(ceiling / 4 + 1);
    let text_high = longest_text.min(ceiling.saturating_add(8));
    let probe = |items: usize, bytes: usize| {
        let (candidate, parts) = apply(value, Caps { items, bytes }, protected);
        fits(&candidate, &parts).then_some(Shrunk { value: candidate, parts, fits: true })
    };
    probe(UNCAPPED, UNCAPPED)
        .or_else(|| search(1, list_high, |items| probe(items, UNCAPPED)))
        .or_else(|| search(MIN_TEXT, text_high, |bytes| probe(1, bytes)))
        .or_else(|| probe(0, UNCAPPED))
        .or_else(|| search(MIN_TEXT, text_high, |bytes| probe(0, bytes)))
        .or_else(|| search(0, MIN_TEXT.min(text_high), |bytes| probe(0, bytes)))
        .unwrap_or_else(|| {
            let (value, parts) = apply(value, Caps { items: 0, bytes: 0 }, protected);
            Shrunk { value, parts, fits: false }
        })
}

fn search<T>(low: usize, high: usize, probe: impl Fn(usize) -> Option<T>) -> Option<T> {
    if low >= high {
        return None;
    }
    let mut best = probe(low)?;
    let (mut fits, mut fails) = (low, high);
    while fails - fits > 1 {
        let middle = fits + (fails - fits) / 2;
        match probe(middle) {
            Some(found) => {
                best = found;
                fits = middle;
            }
            None => fails = middle,
        }
    }
    Some(best)
}

fn extent(value: &Value, protected: Option<&str>) -> (usize, usize) {
    fn walk(value: &Value, exempt: bool, extent: &mut (usize, usize)) {
        match value {
            Value::Array(items) => {
                if !exempt {
                    extent.0 = extent.0.max(items.len());
                }
                items.iter().for_each(|item| walk(item, false, extent));
            }
            Value::Object(map) => map.values().for_each(|item| walk(item, false, extent)),
            Value::String(text) if !exempt => extent.1 = extent.1.max(text.len()),
            _ => {}
        }
    }
    let mut extent = (0, 0);
    match value {
        Value::Object(map) => map.iter().for_each(|(key, item)| walk(item, Some(key.as_str()) == protected, &mut extent)),
        other => walk(other, false, &mut extent),
    }
    extent
}

fn apply(value: &Value, caps: Caps, protected: Option<&str>) -> (Value, Vec<Part>) {
    let mut cutter = Cutter { caps, protected, path: Vec::new(), parts: Vec::new() };
    let value = cutter.cut(value);
    (value, cutter.parts)
}

enum Step<'a> {
    Key(&'a str),
    Index(usize),
}

struct Cutter<'a> {
    caps: Caps,
    protected: Option<&'a str>,
    path: Vec<Step<'a>>,
    parts: Vec<Part>,
}

impl<'a> Cutter<'a> {
    fn exempt(&self) -> bool {
        matches!((self.path.as_slice(), self.protected), ([Step::Key(key)], Some(protected)) if *key == protected)
    }

    fn named(&self) -> String {
        if self.parts.len() >= NAMED_PARTS {
            return String::new();
        }
        self.path
            .iter()
            .map(|step| match step {
                Step::Key(key) => escape_key(key),
                Step::Index(index) => format!("/{index}"),
            })
            .collect()
    }

    fn cut(&mut self, value: &'a Value) -> Value {
        match value {
            Value::Array(items) => {
                let kept = if self.exempt() { items.len() } else { items.len().min(self.caps.items) };
                if kept < items.len() {
                    self.parts.push(Part::Items { pointer: self.named(), kept, full: items.len() });
                }
                let mut out = Vec::with_capacity(kept);
                for (index, item) in items.iter().take(kept).enumerate() {
                    self.path.push(Step::Index(index));
                    out.push(self.cut(item));
                    self.path.pop();
                }
                Value::Array(out)
            }
            Value::Object(map) => {
                let mut out = Map::new();
                for (key, item) in map {
                    self.path.push(Step::Key(key));
                    out.insert(key.clone(), self.cut(item));
                    self.path.pop();
                }
                Value::Object(out)
            }
            Value::String(text) if text.len() > self.caps.bytes && !self.exempt() => {
                let kept = cut_text(text, self.caps.bytes, MIN_TEXT);
                if kept.len() < text.len() {
                    self.parts.push(Part::Text { pointer: self.named(), kept: kept.len(), full: text.len() });
                }
                Value::String(kept.to_owned())
            }
            other => other.clone(),
        }
    }
}

fn cut_text(text: &str, max_bytes: usize, min_keep: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let start = char_start(text, max_bytes);
    match start.rfind('\n') {
        Some(at) if at + 1 >= min_keep => &text[..=at],
        _ if start.len() < min_keep && max_bytes >= min_keep => {
            let end = (min_keep..=text.len()).find(|end| text.is_char_boundary(*end)).unwrap_or(text.len());
            &text[..end]
        }
        _ => start,
    }
}

fn char_start(text: &str, max_bytes: usize) -> &str {
    let mut end = max_bytes.min(text.len());
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

fn fitting_end(text: &str, room: usize) -> usize {
    let mut used = 0usize;
    for (at, character) in text.char_indices() {
        used += escaped_len(character);
        if used > room {
            return at;
        }
    }
    text.len()
}

fn prefix_end(text: &str, room: usize) -> usize {
    let end = fitting_end(text, room);
    if end == text.len() {
        return end;
    }
    text[..end].rfind('\n').map_or(end, |at| at + 1)
}

fn escaped_len(character: char) -> usize {
    match character {
        '"' | '\\' | '\n' | '\r' | '\t' | '\u{8}' | '\u{c}' => 2,
        control if u32::from(control) < 0x20 => 6,
        other => other.len_utf8(),
    }
}

struct Counter(usize);

impl io::Write for Counter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0 = self.0.saturating_add(buf.len());
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn pretty_len(value: &Value) -> usize {
    let mut counter = Counter(0);
    let mut serializer = serde_json::Serializer::with_formatter(&mut counter, serde_json::ser::PrettyFormatter::new());
    let written = value.serialize(&mut serializer).is_ok();
    debug_assert!(written);
    counter.0
}

fn compact_len(value: &Value) -> usize {
    let mut counter = Counter(0);
    let written = serde_json::to_writer(&mut counter, value).is_ok();
    debug_assert!(written);
    counter.0
}

#[cfg(test)]
#[path = "tool_limit/tests.rs"]
mod tests;
