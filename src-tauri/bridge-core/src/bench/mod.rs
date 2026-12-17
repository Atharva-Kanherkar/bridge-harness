//! Bridge Bench: a personal benchmark built from the person's own chats.
//!
//! * `store`: tasks, runs and results.
//! * `report`: a run in numbers, and when two runs may be compared.

pub mod report;
pub mod store;

#[cfg(test)]
pub(crate) mod fixtures;
