//! An answer that Slack shows while the agent writes it.

use super::answers::{deliver, insist, Call};
use super::steps::Cards;
use super::stream::{Next, Text};
use super::turn::{Step, Watch};
use super::web::SlackError;
use crate::runtime::BridgeCore;
use serde_json::json;
use std::time::Instant;

const CARD: &str = "work";
const WORKING: &str = "Working on it";

pub(super) struct Reply<'a> {
    core: &'a BridgeCore,
    call: &'a Call<'a>,
    pub text: Text,
    /// Slack's messages of this answer, oldest first. Only the last one may
    /// still be written to.
    messages: Vec<String>,
    open: bool,
    cards: Cards,
}

/// How an answer ends in Slack.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Outcome {
    Done,
    Failed,
}

/// The card above the steps, there from the start. Slack shows a card's title
/// as written: it reads no mention there, and an escape would show.
fn card(status: &str) -> serde_json::Value {
    json!({ "type": "task_update", "id": CARD, "title": WORKING, "status": status })
}

fn markdown(text: &str) -> serde_json::Value {
    json!({ "type": "markdown_text", "text": text })
}

impl<'a> Reply<'a> {
    /// Start the answer's message in the question's thread. `Ok(Err(code))`
    /// when Slack refuses to stream here: the answer then shows once it is done.
    pub fn start(core: &'a BridgeCore, call: &'a Call<'a>) -> Result<Result<Self, String>, SlackError> {
        let private = call.ask.direct && call.ask.user == call.owner();
        let mut reply = Self { core, call, text: Text::default(), messages: Vec::new(), open: false, cards: Cards::new(private) };
        match reply.open_message() {
            Ok(()) => Ok(Ok(reply)),
            Err(SlackError::Refused(code)) => Ok(Err(code)),
            Err(error) => Err(error),
        }
    }

    /// The first message, which a second try of the question goes on in.
    pub fn first(&self) -> &str {
        &self.messages[0]
    }

    fn open_message(&mut self) -> Result<(), SlackError> {
        let ts = self.started()?;
        self.opened(ts);
        Ok(())
    }

    fn started(&self) -> Result<String, SlackError> {
        let ask = self.call.ask;
        let asker = (!ask.direct).then_some((ask.user.as_str(), ask.team_id.as_str()));
        let mut chunks = vec![card("in_progress")];
        chunks.extend(self.cards.running());
        let chunks = serde_json::Value::from(chunks).to_string();
        self.call.web.start_stream(self.call.token, &ask.channel, ask.thread(), asker, &chunks)
    }

    fn opened(&mut self, ts: String) {
        self.messages.push(ts);
        self.open = true;
        self.text.opened(Instant::now());
    }

    fn last(&self) -> &str {
        self.messages.last().map_or("", String::as_str)
    }

    fn append(&self, chunks: &[serde_json::Value]) -> Result<(), SlackError> {
        self.call.web.append_stream(self.call.token, &self.call.ask.channel, self.last(), &serde_json::Value::from(chunks).to_string())
    }

    fn close_message(&mut self, status: &str) -> Result<(), SlackError> {
        self.open = false;
        self.stopped(status)?;
        self.cards.took();
        Ok(())
    }

    /// End Slack's current message. No card is left in progress there.
    fn stopped(&self, status: &str) -> Result<(), SlackError> {
        let mut chunks = self.cards.closing();
        chunks.push(card(status));
        self.call.web.stop_stream(self.call.token, &self.call.ask.channel, self.last(), Some(&serde_json::Value::from(chunks).to_string()))
    }

    /// Go on in a new message of the same thread.
    fn roll(&mut self) -> Result<(), SlackError> {
        self.close_message("complete").ok();
        self.open_message()
    }

    /// At most one append, when it is this answer's turn.
    fn tick(&mut self, now: Instant) {
        if !self.open {
            return;
        }
        let mut next = self.text.next(now);
        if next == Next::Roll {
            if self.roll().is_err() {
                self.text.lost();
                return;
            }
            next = self.text.next(now);
        }
        let piece = match next {
            Next::Send(piece) => Some(piece),
            Next::Nothing | Next::Roll => None,
        };
        let mut chunks = self.cards.changed();
        if (piece.is_none() && chunks.is_empty()) || !self.core.slack.appends.admit(now) {
            return;
        }
        chunks.extend(piece.as_deref().map(markdown));
        match self.append(&chunks) {
            Ok(()) => {
                self.cards.took();
                if let Some(piece) = piece {
                    self.text.took(&piece);
                }
            }
            Err(SlackError::Unreachable | SlackError::RateLimited(_)) => {}
            Err(error) => {
                eprintln!("[bridge] Slack stopped showing an answer while it was written: {}", error.message());
                self.text.lost();
            }
        }
    }

    /// End the answer with `answer`, the whole of it in Markdown.
    pub fn finish(mut self, answer: &str, outcome: Outcome) -> Result<(), SlackError> {
        let status = if outcome == Outcome::Done { "complete" } else { "error" };
        if self.open && self.text.close(answer) && self.drain().is_ok() && insist(self.core, || self.stopped(status)).is_ok() {
            if outcome == Outcome::Done {
                self.tidy();
            }
            return Ok(());
        }
        // Slack's Stop button ends the stream and leaves the session in
        // progress: the answer goes on, and only Bridge can say it ended.
        if self.open && self.close_message(status).is_err() {
            self.call.idle();
        }
        for extra in &self.messages[1..] {
            insist(self.core, || self.call.web.delete(self.call.token, &self.call.ask.channel, extra)).ok();
        }
        let mut cards = Vec::new();
        if outcome == Outcome::Failed {
            cards.push(json!({ "type": "task_card", "task_id": CARD, "title": WORKING, "status": status }));
            cards.extend(self.cards.blocks());
        }
        deliver(self.core, self.call, self.first(), answer, Some(&cards))
    }

    /// Take the steps of an answer that went well away: each message keeps
    /// only its text, and a later message with none goes. The first one
    /// stays, as the answer's place in the thread. A failure keeps its steps,
    /// to show where the work stopped.
    fn tidy(&self) {
        let (token, channel) = (self.call.token, self.call.ask.channel.as_str());
        for (at, (ts, text)) in self.messages.iter().zip(self.text.parts()).enumerate() {
            let tidied = if !text.trim().is_empty() {
                let blocks = json!([{ "type": "markdown", "text": text }]).to_string();
                insist(self.core, || self.call.web.update(token, channel, ts, text, &blocks))
            } else if at > 0 {
                insist(self.core, || self.call.web.delete(token, channel, ts))
            } else {
                Ok(())
            };
            if let Err(error) = tidied {
                eprintln!("[bridge] the Slack bot could not take the steps off its answer: {}", error.message());
            }
        }
    }

    /// Send what Slack does not show yet.
    fn drain(&mut self) -> Result<(), SlackError> {
        loop {
            match self.text.next(Instant::now()) {
                Next::Nothing if self.text.broken() => return Err(SlackError::Malformed),
                Next::Nothing => return Ok(()),
                Next::Roll => {
                    self.close_message("complete").ok();
                    let ts = insist(self.core, || self.started())?;
                    self.opened(ts);
                }
                Next::Send(piece) => {
                    self.core.slack.appends.wait();
                    insist(self.core, || self.append(&[markdown(&piece)]))?;
                    self.text.took(&piece);
                }
            }
        }
    }
}

impl Watch for Reply<'_> {
    fn step(&mut self, step: &Step) {
        self.cards.heard(step);
    }

    fn said(&mut self, message: &str, text: &str) {
        self.text.said(message, text);
    }

    fn lost(&mut self) {
        self.text.lost();
    }

    fn looked(&mut self) {
        self.tick(Instant::now());
    }
}
