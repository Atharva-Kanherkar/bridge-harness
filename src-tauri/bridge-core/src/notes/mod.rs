//! Bridge Notes: a local-first notes store that people and agents both write.
//!
//! Every page is a `yrs` document whose changes are appended to a log in
//! `notes.db`, mirrored to a Markdown file. People capture and edit through
//! the `notes/*` protocol methods; agents use the same write path through the
//! notes tools on Bridge's tool server. Model passes (Structure, Turn into
//! tasks) run only when someone asks. See issue #865 and
//! `testing/feat-notes-backend.md`.

pub mod agent;
pub mod assets;
pub mod database;
pub mod drawing;
mod drawing_check;
mod drawing_layout;
pub mod doc;
pub mod publish;
#[cfg(test)]
mod evals;
pub mod guards;
pub mod html_block;
pub mod ids;
pub mod jobs;
pub mod live;
pub mod links;
pub mod markdown;
pub mod notices;
pub mod projector;
pub mod query;
pub mod realtime;
pub mod revision;
pub mod service;
pub(crate) mod sketch;
pub mod store;
pub mod structure;
pub(crate) mod sync;
pub mod tasks;
pub mod tool;
pub mod tool_db;
pub mod wire;
