//! One answer as Slack shows it while the agent writes: what may go out now,
//! and how the stored answer ends it. Nothing here talks to Slack.

use super::format;
use super::locked;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Slack takes 12,000 characters of Markdown in one stream.
pub(super) const MESSAGE_CHARS: usize = 11_000;
/// Slack ends a stream 10 minutes after it starts.
pub(super) const MESSAGE_TIME: Duration = Duration::from_secs(9 * 60);
/// For all answers together: four at once stay under Slack's limit on appends.
const APPEND_EVERY: Duration = Duration::from_millis(700);
const BETWEEN_MESSAGES: &str = "\n\n";
const KEY_START: &str = "-----BEGIN";
const KEY_END: &str = "-----END";

/// What to do for Slack next.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Next {
    Nothing,
    Send(String),
    /// Go on in a new message: this one is full or about to end.
    Roll,
}

#[derive(Debug, Default)]
pub(super) struct Text {
    /// The agent's text so far, its messages one after another.
    raw: String,
    message: Option<String>,
    /// Where the agent's newest message starts in `raw`.
    last: usize,
    /// What Slack shows, across every message of this answer.
    sent: String,
    /// Where each of Slack's messages starts in `sent`, the current one last.
    starts: Vec<usize>,
    opened: Option<Instant>,
    /// The end is known, so nothing is held back.
    whole: bool,
    /// What was sent can no longer be trusted: nothing more goes out live.
    broken: bool,
}

impl Text {
    /// Text the agent wrote in its message `message`.
    pub fn said(&mut self, message: &str, text: &str) {
        if self.whole {
            return;
        }
        if self.message.as_deref() != Some(message) {
            if !self.raw.trim().is_empty() {
                self.raw.push_str(BETWEEN_MESSAGES);
            }
            self.last = self.raw.len();
            self.message = Some(message.to_owned());
        }
        self.raw.push_str(text);
    }

    /// Some of the agent's text never arrived.
    pub fn lost(&mut self) {
        self.broken = true;
    }

    pub fn broken(&self) -> bool {
        self.broken
    }

    /// A new Slack message starts now.
    pub fn opened(&mut self, now: Instant) {
        self.starts.push(self.sent.len());
        self.opened = Some(now);
    }

    pub fn next(&mut self, now: Instant) -> Next {
        if self.broken {
            return Next::Nothing;
        }
        let shown = shown(&self.raw, self.whole);
        let Some(new) = shown.strip_prefix(self.sent.as_str()) else {
            self.broken = true;
            return Next::Nothing;
        };
        if new.is_empty() {
            return Next::Nothing;
        }
        if self.opened.is_some_and(|at| now.saturating_duration_since(at) >= MESSAGE_TIME) {
            return Next::Roll;
        }
        let here = self.starts.last().copied().unwrap_or(0);
        let used = self.sent[here..].chars().count();
        let piece = cut(new, MESSAGE_CHARS.saturating_sub(used), used == 0);
        if piece.is_empty() { Next::Roll } else { Next::Send(piece.to_owned()) }
    }

    /// Slack shows `piece` now.
    pub fn took(&mut self, piece: &str) {
        self.sent.push_str(piece);
    }

    /// What each of Slack's messages shows, oldest first.
    pub fn parts(&self) -> Vec<&str> {
        let ends = self.starts.iter().skip(1).copied().chain([self.sent.len()]);
        self.starts.iter().zip(ends).map(|(&start, end)| &self.sent[start..end]).collect()
    }

    /// The stored answer, after the remarks the agent made before it.
    pub fn answer(&self, answer: &str) -> String {
        if self.broken { answer.to_owned() } else { format!("{}{answer}", &self.raw[..self.last]) }
    }

    /// What the agent wrote, then `note`. What was written stays as it is,
    /// so that Slack only adds the note.
    pub fn noted(&self, note: &str) -> String {
        if self.broken || self.raw.trim().is_empty() { note.to_owned() } else { format!("{}{BETWEEN_MESSAGES}{note}", self.raw) }
    }

    /// `markdown` is what the answer says in the end. True when it goes on
    /// from what Slack shows, so that only the rest has to be sent.
    pub fn close(&mut self, markdown: &str) -> bool {
        self.raw = markdown.to_owned();
        self.whole = true;
        !self.broken && shown(markdown, true).starts_with(self.sent.as_str())
    }
}

/// What Slack may show of `raw`: scrubbed and escaped, and while it is not
/// whole, without an end that could still turn out to be part of a secret or
/// of a code span.
fn shown(raw: &str, whole: bool) -> String {
    let clean = crate::history_tools::scrub(raw.trim_start());
    let clean = if whole {
        clean.trim_end()
    } else {
        let end = held(&clean);
        &clean[..format::open_span(&clean[..end]).unwrap_or(end)]
    };
    format::live(clean)
}

/// Where the part that may go out ends: after the last whole word, and before
/// a private key that is not closed yet.
fn held(text: &str) -> usize {
    let end = text.char_indices().rev().find(|(_, c)| c.is_whitespace()).map_or(0, |(at, c)| at + c.len_utf8());
    let closed = text[..end].rfind(KEY_END).map_or(0, |at| at + KEY_END.len());
    text[closed..end].find(KEY_START).map_or(end, |start| closed + start)
}

/// At most `room` characters of `text`, ending after a whole word. A message
/// that has nothing yet takes a word too long for it in part, but never cuts
/// an escape such as `&amp;`.
fn cut(text: &str, room: usize, empty: bool) -> &str {
    let Some((end, _)) = text.char_indices().nth(room) else { return text };
    if let Some((at, c)) = text[..end].char_indices().rev().find(|(_, c)| c.is_whitespace()) {
        return &text[..at + c.len_utf8()];
    }
    if !empty {
        return "";
    }
    match text[..end].rfind('&') {
        Some(at) if at > 0 && !text[at..end].contains(';') => &text[..at],
        _ => &text[..end],
    }
}

/// Appends for every answer, one at a time.
#[derive(Default)]
pub(super) struct Gate(Mutex<Option<Instant>>);

impl Gate {
    pub fn admit(&self, now: Instant) -> bool {
        let mut next = locked(&self.0);
        if next.is_some_and(|at| now < at) {
            return false;
        }
        *next = Some(now + APPEND_EVERY);
        true
    }

    /// Wait for a turn.
    pub fn wait(&self) {
        while !self.admit(Instant::now()) {
            std::thread::sleep(APPEND_EVERY / 10);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sent(text: &mut Text, now: Instant) -> String {
        let mut all = String::new();
        loop {
            match text.next(now) {
                Next::Send(piece) => {
                    text.took(&piece);
                    all.push_str(&piece);
                }
                Next::Roll => text.opened(now),
                Next::Nothing => return all,
            }
        }
    }

    fn opened() -> (Text, Instant) {
        let now = Instant::now();
        let mut text = Text::default();
        text.opened(now);
        (text, now)
    }

    #[test]
    fn only_whole_words_go_out() {
        let (mut text, now) = opened();
        text.said("m", "The lim");
        assert_eq!(sent(&mut text, now), "The ");
        text.said("m", "it is 40");
        assert_eq!(sent(&mut text, now), "limit is ");
        assert!(text.close("The limit is 40."));
        assert_eq!(sent(&mut text, now), "40.");
    }

    #[test]
    fn each_message_keeps_the_part_it_showed() {
        let now = Instant::now();
        let mut text = Text::default();
        assert!(text.parts().is_empty());
        text.opened(now);
        text.said("m1", "one two ");
        sent(&mut text, now);
        text.opened(now);
        text.said("m1", "three four");
        assert!(text.close("one two three four"));
        sent(&mut text, now);
        assert_eq!(text.parts(), ["one two ", "three four"]);
    }

    #[test]
    fn a_secret_split_anywhere_never_goes_out_in_part() {
        let secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
        let answer = format!("The token is {secret} and it works.");
        for at in 1..answer.len() {
            let (mut text, now) = opened();
            text.said("m", &answer[..at]);
            let mut all = sent(&mut text, now);
            text.said("m", &answer[at..]);
            all.push_str(&sent(&mut text, now));
            assert!(text.close(&answer), "split at {at}");
            all.push_str(&sent(&mut text, now));
            assert!(!all.contains("abcdefgh"), "split at {at}: {all}");
            assert!(all.ends_with("and it works."), "split at {at}: {all}");
        }
    }

    #[test]
    fn a_private_key_waits_until_it_closes() {
        let (mut text, now) = opened();
        text.said("m", "Here:\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA0Z3VS5JJcds3xfn ");
        assert_eq!(sent(&mut text, now), "Here:\n");
        text.said("m", "\n-----END RSA PRIVATE KEY-----\nDone. ");
        let rest = sent(&mut text, now);
        assert!(!rest.contains("MIIE"), "{rest}");
        assert!(rest.ends_with("Done. "), "{rest}");
    }

    #[test]
    fn every_piece_is_escaped_and_a_quote_stays_a_quote() {
        let (mut text, now) = opened();
        text.said("m", "Ask <@U1> about a < b & c <!channel> ");
        text.said("m", "\n> said so ");
        let all = sent(&mut text, now);
        assert_eq!(all, "Ask &lt;@U1&gt; about a &lt; b &amp; c &lt;!channel&gt; \n> said so ");
    }

    #[test]
    fn code_goes_out_as_written_once_its_span_is_closed() {
        let (mut text, now) = opened();
        text.said("m", "Find `<<<<<<< HEAD` and `a <b ");
        assert_eq!(sent(&mut text, now), "Find `<<<<<<< HEAD` and ");
        text.said("m", "c>` now ");
        assert_eq!(sent(&mut text, now), "`a <b c>` now ");
        assert!(text.close(&text.answer("Find `<<<<<<< HEAD` and `a <b c>` now done")));
    }

    #[test]
    fn a_tick_that_nothing_closes_is_sent_as_text_when_its_line_ends() {
        let (mut text, now) = opened();
        text.said("m", "It's `odd <x> ");
        assert_eq!(sent(&mut text, now), "It's ");
        text.said("m", "\nnext ");
        assert_eq!(sent(&mut text, now), "`odd &lt;x&gt; \nnext ");
    }

    #[test]
    fn the_stored_answer_sends_only_what_is_missing() {
        let (mut text, now) = opened();
        text.said("m", "Line one\nline ");
        sent(&mut text, now);
        assert!(text.close(&text.answer("Line one\nline two")));
        assert_eq!(sent(&mut text, now), "two");
    }

    #[test]
    fn a_stored_answer_unlike_the_text_replaces_it() {
        let (mut text, now) = opened();
        text.said("m", "Maybe it is 30 ");
        sent(&mut text, now);
        let answer = text.answer("It is 40.");
        assert_eq!(answer, "It is 40.");
        assert!(!text.close(&answer));
    }

    #[test]
    fn text_that_scrubs_differently_later_stops_the_live_text() {
        let (mut text, now) = opened();
        text.said("m", "deadbeefdeadbeefdeadbeef ");
        assert_eq!(sent(&mut text, now), "deadbeefdeadbeefdeadbeef ");
        let mut longer = Text { raw: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef ".into(), ..Text::default() };
        longer.sent = text.sent.clone();
        if crate::history_tools::scrub(&longer.raw) != longer.raw {
            assert_eq!(longer.next(now), Next::Nothing);
            assert!(longer.broken());
            assert!(!longer.close("anything"));
        }
        assert!(!text.broken());
        text.lost();
        assert!(text.broken());
        assert_eq!(text.next(now), Next::Nothing);
        assert!(!text.close("deadbeefdeadbeefdeadbeef more"));
        assert_eq!(text.answer("Final."), "Final.");
        assert_eq!(text.noted("Stopped."), "Stopped.");
    }

    #[test]
    fn a_remark_stays_above_the_answer() {
        let (mut text, now) = opened();
        text.said("a", "Let me look.");
        text.said("b", "It is ");
        assert_eq!(sent(&mut text, now), "Let me look.\n\nIt is ");
        let answer = text.answer("It is 40.");
        assert_eq!(answer, "Let me look.\n\nIt is 40.");
        assert!(text.close(&answer));
        assert_eq!(sent(&mut text, now), "40.");
        assert_eq!(text.noted("Stopped."), "Let me look.\n\nIt is 40.\n\nStopped.");
        let (mut text, now) = opened();
        text.said("a", "Looking ");
        sent(&mut text, now);
        assert!(text.close(&text.noted("Stopped.")), "a note goes after what Slack shows");
    }

    #[test]
    fn nothing_written_is_only_the_note() {
        let (text, _) = opened();
        assert_eq!(text.noted("Stopped."), "Stopped.");
        assert_eq!(text.answer("It is 40."), "It is 40.");
    }

    #[test]
    fn a_full_or_old_message_goes_on_in_a_new_one() {
        let (mut text, now) = opened();
        let word = "word ".repeat(MESSAGE_CHARS / 5 + 10);
        text.said("m", &word);
        let Next::Send(first) = text.next(now) else { panic!() };
        assert_eq!(first.chars().count(), MESSAGE_CHARS);
        text.took(&first);
        assert_eq!(text.next(now), Next::Roll);
        text.opened(now);
        assert!(matches!(text.next(now), Next::Send(rest) if rest.len() == word.len() - first.len()));

        let (mut text, now) = opened();
        text.said("m", "late ");
        assert_eq!(text.next(now + MESSAGE_TIME), Next::Roll);
        assert!(matches!(text.next(now + MESSAGE_TIME - Duration::from_secs(1)), Next::Send(_)));
        assert!(MESSAGE_TIME > Duration::from_secs(8 * 60) && MESSAGE_TIME < Duration::from_secs(10 * 60), "a message goes on before Slack ends it, not long before");
    }

    #[test]
    fn a_word_too_long_for_a_message_is_cut_only_in_a_new_message() {
        let (mut text, now) = opened();
        let word = "z".repeat(MESSAGE_CHARS + 5);
        text.said("m", &format!("{word} "));
        let Next::Send(first) = text.next(now) else { panic!("a new message takes part of the word") };
        assert_eq!(first.chars().count(), MESSAGE_CHARS);
        text.took(&first);
        assert_eq!(text.next(now), Next::Roll);
        text.opened(now);
        assert_eq!(text.next(now), Next::Send("zzzzz ".into()));

        let (mut text, now) = opened();
        text.said("m", "Short ");
        text.took("Short ");
        text.said("m", &format!("{word} "));
        assert_eq!(text.next(now), Next::Roll, "a message that has text starts a new one rather than cut the word");
    }

    #[test]
    fn a_closed_block_does_not_hold_back_what_follows() {
        let (mut text, now) = opened();
        let block = "-----BEGIN NOTE-----\nçava éééé\n-----END NOTE-----\nok ";
        text.said("m", &format!("{block}-----BEGIN NOTE-----\nmore "));
        assert_eq!(sent(&mut text, now), block);
    }

    #[test]
    fn a_word_longer_than_a_message_is_cut_but_not_inside_an_escape() {
        assert_eq!(cut("aaaa&amp;b", 6, true), "aaaa");
        assert_eq!(cut("aaaaaaaaaa", 4, true), "aaaa");
        assert_eq!(cut("aaaaaaaaaa", 4, false), "");
        assert_eq!(cut("aa bbbbbbb", 4, false), "aa ");
        assert_eq!(cut("&amp;", 3, true), "&am");
        assert_eq!(cut("abc", 3, false), "abc");
    }

    #[test]
    fn an_empty_end_is_nothing_to_send() {
        let (mut text, now) = opened();
        text.said("m", "word");
        assert_eq!(text.next(now), Next::Nothing);
        assert!(text.close("   "));
        assert_eq!(text.next(now), Next::Nothing);
    }

    #[test]
    fn all_answers_share_one_pace() {
        let gate = Gate::default();
        let now = Instant::now();
        assert!(gate.admit(now));
        assert!(!gate.admit(now + APPEND_EVERY - Duration::from_millis(1)));
        assert!(gate.admit(now + APPEND_EVERY));
        let gate = Gate::default();
        let start = Instant::now();
        gate.wait();
        gate.wait();
        let took = start.elapsed();
        assert!(took >= APPEND_EVERY && took < APPEND_EVERY * 2, "{took:?}");
    }
}
