//! Features that are kept but do not run for now. Set one to `false` to bring
//! it back; its code, its data and its tests stay as they are.

/// Taste rules proposed from pull request reviews. Rules from the person's own
/// corrections in chats go on, and so do the rules reviews already gave.
pub const LEARNING_FROM_REVIEWS: bool = true;

/// Learning which model suits which task. Picking an agent for a task by its
/// tier, the person's pins and what they excluded goes on. The app hides the
/// settings with its own switch in `src/paused.ts`.
pub const ROUTING_LEARNING: bool = true;

/// Factory runs. The sandboxes it shares with Auto go on.
pub const FACTORY: bool = true;
