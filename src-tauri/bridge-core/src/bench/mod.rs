//! Bridge Bench: a personal benchmark built from the person's own chats.
//!
//! * `mining`: which chats can be replayed, and why the others cannot.
//! * `replay`: an isolated copy of the repository and a model at work in it.
//! * `grade`: what the replay is worth, and on what evidence.
//! * `session`: one metered conversation, which both of those run on.
//! * `models`: model families, the judge, and the estimate.
//! * `store`: tasks, runs and results.
//! * `report`: a run in numbers, and when two runs may be compared.
//! * `runner`: the calls a client makes, and the thread that drives a run.

pub mod grade;
pub mod mining;
pub mod models;
pub mod replay;
pub mod report;
pub mod runner;
pub mod session;
pub mod store;

pub use runner::BenchRuntime;

#[cfg(test)]
mod evals;
#[cfg(test)]
pub(crate) mod fixtures;
