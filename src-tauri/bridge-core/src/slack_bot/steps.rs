//! The agent's steps as the task cards of a streamed answer: which card each
//! step goes on, what it says and when Slack has to hear of it. Nothing here
//! talks to Slack.

use super::turn::{Step, Words};
use serde_json::{json, Value};

/// Slack draws up to 50 tasks in one message.
const CARDS: usize = 45;
const MORE: &str = "more";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum State {
    Running,
    Done,
    Failed,
}

#[derive(Debug)]
struct Card {
    id: String,
    words: Words,
    /// Each step on this card and how it is now.
    steps: Vec<(String, State)>,
    /// Slack does not show this card as it is now.
    changed: bool,
}

impl Card {
    fn status(&self) -> &'static str {
        if self.steps.iter().any(|(_, state)| *state == State::Running) {
            "in_progress"
        } else if self.steps.iter().any(|(_, state)| *state == State::Failed) {
            "error"
        } else {
            "complete"
        }
    }

    fn title(&self, private: bool) -> String {
        let count = self.steps.len();
        if self.id == MORE {
            return if count == 1 { "1 more step".into() } else { format!("{count} more steps") };
        }
        match (count, private) {
            (1, true) => self.words.detail.clone(),
            (1, false) => self.words.plain.clone(),
            _ => self.words.many.map_or_else(|| self.words.plain.clone(), |many| many.replace("{}", &count.to_string())),
        }
    }
}

/// The cards of one answer, oldest first.
#[derive(Debug, Default)]
pub(super) struct Cards {
    cards: Vec<Card>,
    /// Shows the detail of each step: only the owner reads this answer.
    private: bool,
}

impl Cards {
    pub fn new(private: bool) -> Self {
        Self { cards: Vec::new(), private }
    }

    pub fn heard(&mut self, step: &Step) {
        match step {
            Step::Started { id, words } => self.started(id, words),
            Step::Ended { id, failed } => {
                let state = if *failed { State::Failed } else { State::Done };
                for card in &mut self.cards {
                    for (step, now) in &mut card.steps {
                        if step == id && *now == State::Running {
                            *now = state;
                            card.changed = true;
                        }
                    }
                }
            }
        }
    }

    fn started(&mut self, id: &str, words: &Words) {
        let step = (id.to_owned(), State::Running);
        if let Some(last) = self.cards.last_mut().filter(|last| last.id == MORE || last.words.plain == words.plain) {
            last.steps.push(step);
            last.changed = true;
            return;
        }
        let id = if self.cards.len() + 1 < CARDS { id.to_owned() } else { MORE.to_owned() };
        self.cards.push(Card { id, words: words.clone(), steps: vec![step], changed: true });
    }

    fn update(&self, card: &Card, status: &str) -> Value {
        json!({ "type": "task_update", "id": card.id, "title": card.title(self.private), "status": status })
    }

    /// What Slack has to hear: each card that changed since it last took them.
    pub fn changed(&self) -> Vec<Value> {
        self.cards.iter().filter(|card| card.changed).map(|card| self.update(card, card.status())).collect()
    }

    /// Slack shows every card as it is now.
    pub fn took(&mut self) {
        for card in &mut self.cards {
            card.changed = false;
        }
    }

    /// The cards still in progress, to go on in a new message.
    pub fn running(&self) -> Vec<Value> {
        self.cards.iter().filter(|card| card.status() == "in_progress").map(|card| self.update(card, "in_progress")).collect()
    }

    /// Every card as it ends this message: one still in progress is closed as
    /// complete, because Slack draws a failure on a card left open.
    pub fn closing(&self) -> Vec<Value> {
        self.cards
            .iter()
            .filter(|card| card.changed || card.status() == "in_progress")
            .map(|card| self.update(card, if card.status() == "error" { "error" } else { "complete" }))
            .collect()
    }

    /// The cards as blocks, for a message that is replaced in the end.
    pub fn blocks(&self) -> Vec<Value> {
        self.cards
            .iter()
            .map(|card| {
                let status = if card.status() == "error" { "error" } else { "complete" };
                json!({ "type": "task_card", "task_id": card.id, "title": card.title(self.private), "status": status })
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn words(plain: &str, detail: &str, many: Option<&'static str>) -> Words {
        Words { plain: plain.into(), detail: detail.into(), many }
    }

    fn read(file: &str) -> Words {
        words("Reading a file", &format!("Reading {file}"), Some("Reading {} files"))
    }

    fn start(id: &str, words: Words) -> Step {
        Step::Started { id: id.into(), words }
    }

    fn end(id: &str, failed: bool) -> Step {
        Step::Ended { id: id.into(), failed }
    }

    fn shown(chunks: &[Value]) -> Vec<(String, String, String)> {
        chunks.iter().map(|chunk| (chunk["id"].as_str().unwrap().to_owned(), chunk["title"].as_str().unwrap().to_owned(), chunk["status"].as_str().unwrap().to_owned())).collect()
    }

    fn card(id: &str, title: &str, status: &str) -> (String, String, String) {
        (id.into(), title.into(), status.into())
    }

    #[test]
    fn a_card_runs_while_a_step_on_it_runs_and_then_says_how_they_ended() {
        let mut cards = Cards::new(true);
        cards.heard(&start("a", read("a.rs")));
        cards.heard(&start("b", read("b.rs")));
        assert_eq!(shown(&cards.changed()), [card("a", "Reading 2 files", "in_progress")]);
        cards.took();
        assert!(cards.changed().is_empty(), "a card that did not change is not sent again");
        cards.heard(&end("a", true));
        assert_eq!(shown(&cards.changed()), [card("a", "Reading 2 files", "in_progress")]);
        cards.heard(&end("b", false));
        assert_eq!(shown(&cards.changed()), [card("a", "Reading 2 files", "error")]);
        cards.heard(&start("c", words("Running a command", "Running cargo test", Some("Running {} commands"))));
        cards.heard(&end("c", false));
        cards.heard(&end("c", true));
        assert_eq!(shown(&cards.changed()), [card("a", "Reading 2 files", "error"), card("c", "Running cargo test", "complete")], "a step ends once");
    }

    #[test]
    fn only_the_owners_direct_message_shows_the_detail() {
        for (private, title) in [(true, "Searching the project for claim limit"), (false, "Searching the project")] {
            let mut cards = Cards::new(private);
            cards.heard(&start("a", words("Searching the project", "Searching the project for claim limit", None)));
            assert_eq!(shown(&cards.changed()), [card("a", title, "in_progress")]);
            assert_eq!(cards.blocks()[0]["title"], title);
        }
    }

    #[test]
    fn steps_alike_share_a_card_only_while_they_follow_each_other() {
        let mut cards = Cards::new(false);
        let slack = || words("Reading Slack messages", "Reading Slack messages", None);
        for (id, words) in [("a", read("a.rs")), ("b", slack()), ("c", slack()), ("d", read("b.rs"))] {
            cards.heard(&start(id, words));
        }
        let titles: Vec<String> = shown(&cards.changed()).into_iter().map(|(id, title, _)| format!("{id}: {title}")).collect();
        assert_eq!(titles, ["a: Reading a file", "b: Reading Slack messages", "d: Reading a file"]);
    }

    #[test]
    fn past_the_last_card_every_step_goes_on_one_more() {
        let mut cards = Cards::new(false);
        for at in 0..50 {
            let plain = format!("Step {at}");
            cards.heard(&start(&at.to_string(), words(&plain, &plain, None)));
        }
        let all = shown(&cards.changed());
        assert_eq!(all.len(), CARDS);
        assert_eq!(all[CARDS - 2], card("43", "Step 43", "in_progress"));
        assert_eq!(all[CARDS - 1], card(MORE, "6 more steps", "in_progress"));
        cards.took();
        for at in 44..50 {
            cards.heard(&end(&at.to_string(), at == 49));
        }
        assert_eq!(shown(&cards.changed()), [card(MORE, "6 more steps", "error")]);
        let mut one = Cards::new(false);
        for at in 0..CARDS {
            one.heard(&start(&at.to_string(), words(&at.to_string(), "", None)));
        }
        assert_eq!(shown(&one.changed())[CARDS - 1].1, "1 more step");
    }

    #[test]
    fn the_end_closes_what_still_runs_and_keeps_a_failure() {
        let mut cards = Cards::new(false);
        cards.heard(&start("a", read("a.rs")));
        cards.heard(&end("a", true));
        cards.heard(&start("b", words("Running a command", "Running ls", None)));
        cards.heard(&start("c", words("Writing a plan", "Writing a plan", None)));
        cards.heard(&end("c", false));
        cards.took();
        cards.heard(&end("never-started", true));
        assert!(cards.changed().is_empty(), "a step that never started changes nothing");
        assert_eq!(shown(&cards.running()), [card("b", "Running a command", "in_progress")]);
        assert_eq!(shown(&cards.closing()), [card("b", "Running a command", "complete")]);
        let blocks: Vec<(String, String)> = cards.blocks().iter().map(|block| (block["task_id"].as_str().unwrap().to_owned(), block["status"].as_str().unwrap().to_owned())).collect();
        assert_eq!(blocks, [("a".to_owned(), "error".to_owned()), ("b".into(), "complete".into()), ("c".into(), "complete".into())]);
        assert!(cards.blocks().iter().all(|block| block["type"] == "task_card"));
        cards.heard(&end("a", false));
        assert!(cards.changed().is_empty(), "a step that failed stays failed");
        let mut changed = Cards::new(false);
        changed.heard(&start("a", read("a.rs")));
        changed.heard(&end("a", true));
        assert_eq!(shown(&changed.closing()), [card("a", "Reading a file", "error")], "a change Slack has not taken goes out with the end");
    }
}
