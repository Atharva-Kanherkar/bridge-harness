//! Trails: one page per piece of work. See `docs/trails.md`.
//!
//! A trail joins records Bridge already keeps (chats, notes pages, pull
//! request links, drafted messages) without copying them. `store` owns the
//! rows, `timeline` derives what a page shows, `auto` follows hard links,
//! `issues` keeps what GitHub last said about issue members,
//! `candidates` lists what a person can add by hand, `grouping` and `place`
//! make trails on their own for a person who groups the sidebar by them,
//! `brief` carries the trail into a new chat, and `live` runs the sweep when
//! the records move.

pub mod auto;
pub mod brief;
pub mod candidates;
pub mod grouping;
pub mod issues;
#[cfg(test)]
mod eval;
pub mod live;
pub mod place;
#[cfg(test)]
mod place_eval;
pub mod store;
pub mod timeline;

pub use timeline::NoteSource;
