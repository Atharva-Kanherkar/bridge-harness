//! One frame from Slack's socket. No frame may panic, and a message, click or
//! Stop that is accepted holds only plain ids and bounded text.
#![no_main]

use bridge_core::slack_bot::event::{decode, plain_text, Frame};
use libfuzzer_sys::fuzz_target;

fn plain(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b".-_".contains(&b))
}

fuzz_target!(|data: &[u8]| {
    let Frame::Envelope { id, ask } = decode(&String::from_utf8_lossy(data)) else { return };
    assert!(plain(&id));
    let Some(ask) = ask else { return };
    for id in [&ask.event_id, &ask.team_id, &ask.user, &ask.channel, &ask.ts].into_iter().chain(&ask.thread_ts) {
        assert!(plain(id), "{id:?}");
    }
    assert!(ask.text.chars().count() <= 12_000);
    assert!(ask.files.len() <= 10 && ask.files.iter().all(|name| name.chars().count() <= 120 && !name.contains(char::is_control)));
    if let Some(press) = &ask.press {
        assert!(plain(&press.plan) && ask.text.is_empty());
    }
    if ask.stopped {
        assert!(ask.thread_ts.is_some() && ask.text.is_empty() && ask.press.is_none());
    }
    let _ = plain_text(&ask.text, "UBOT");
});
