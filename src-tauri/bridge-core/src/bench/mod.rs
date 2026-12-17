//! Bridge Bench: a personal benchmark built from the person's own chats.
//!
//! * `mining`: which chats can be replayed, and why the others cannot.
//! * `replay`: an isolated copy of the repository and a model at work in it.
//! * `session`: one metered conversation.
//! * `store`: tasks, runs and results.
//! * `report`: a run in numbers, and when two runs may be compared.

pub mod mining;
pub mod replay;
pub mod report;
pub mod session;
pub mod store;

#[cfg(test)]
pub(crate) mod fixtures;
