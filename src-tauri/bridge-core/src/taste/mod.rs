//! The taste layer: what a person corrects, edits and drops, learned once and
//! taught to every agent (#1196). This module holds its decision log; rules
//! live on the memory ledger with `layer = taste`.

pub mod chat_rules;
pub mod commit_hook;
pub mod corrections;
pub mod export;
pub mod learn;
pub mod permissions;
pub mod replay;
pub mod repository;
pub mod review_rules;
pub mod rule_reminders;
pub mod score;
pub mod signals;
pub mod suppress;
