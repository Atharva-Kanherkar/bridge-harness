//! Bridge Factory: the owner-scoped control plane that turns a goal into
//! shipped work. See `testing/feat-factory-p1-core.md`.
//!
//! Models propose and Rust decides. `machine` is the pure reducer that owns
//! every run state change, `policy_merge` the precedence lattice that caps a
//! run's autonomy, and `canonical` the hashing both rely on.

pub mod blueprint;
pub mod canonical;
pub mod machine;
pub mod policy_merge;
pub mod store;
