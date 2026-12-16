//! Live co-editing of a synced page (artifacts A7, `docs/artifacts.md`).

use std::sync::Arc;

use bridge_protocol::messages as wire;

use crate::runtime::BridgeCore;
use crate::BridgeError;

pub fn set_active_page(_core: &Arc<BridgeCore>, params: &wire::SetActivePageParams) -> Result<wire::ActivePage, BridgeError> {
    Ok(wire::ActivePage { page_id: params.page_id.clone(), live: wire::LivePageState::Off })
}
