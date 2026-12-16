//! Comment threads on synced pages and requests for the owner's agent
//! (artifacts A8, `docs/artifacts.md`).

use std::sync::Arc;

use bridge_protocol::messages as wire;

use crate::runtime::BridgeCore;
use crate::BridgeError;

fn not_yet() -> BridgeError {
    BridgeError::Invalid("Comments are not available yet.".into())
}

pub(crate) fn list(_core: &Arc<BridgeCore>, _page_id: &str) -> Result<wire::PageComments, BridgeError> {
    Err(not_yet())
}

pub(crate) fn add(_core: &Arc<BridgeCore>, _params: &wire::AddPageCommentParams) -> Result<wire::PageComments, BridgeError> {
    Err(not_yet())
}

pub(crate) fn resolve(_core: &Arc<BridgeCore>, _page_id: &str, _thread_id: &str, _resolved: bool) -> Result<wire::PageComments, BridgeError> {
    Err(not_yet())
}

pub(crate) fn dispatch(_core: &Arc<BridgeCore>, _page_id: &str, _comment_id: &str) -> Result<wire::PageComments, BridgeError> {
    Err(not_yet())
}

pub(crate) fn decide(_core: &Arc<BridgeCore>, _page_id: &str, _dispatch_id: &str, _decision: wire::CommentDispatchDecision) -> Result<wire::PageComments, BridgeError> {
    Err(not_yet())
}
