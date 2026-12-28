//! Bridge Cloud projects: one signed-in call to the projects server
//! (`cloud/projects/`), which owns every rule about them. What a person pastes
//! there passes through here and is never kept, logged or put in an error.

use std::sync::Arc;
use std::time::Duration;

use bridge_protocol::messages as wire;
use reqwest::Method;

use super::config::Config;
use super::insights::with_signed_in_at;
use crate::runtime::BridgeCore;
use crate::BridgeError;

const NOT_SET_UP: &str = "Cloud projects are not available in this version of Bridge.";
pub(crate) const SIGN_IN: &str = "Sign in to Bridge to use cloud projects.";
const CONNECT: Duration = Duration::from_secs(10);
/// Signing in to Claude on a cloud computer answers only once it is done.
const ANSWER: Duration = Duration::from_secs(120);

/// Whether `path` stays under the server's `/v1/`, with nothing that a URL
/// parser could read as another place.
fn allowed(path: &str) -> bool {
    path.len() <= 200
        && path.starts_with("/v1/")
        && !path.contains("//")
        && !path.contains("..")
        && path.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"/_-?=".contains(&byte))
}

pub(crate) fn call(core: &Arc<BridgeCore>, params: &wire::CallCloudProjectsParams) -> Result<wire::CloudProjectsAnswer, BridgeError> {
    if !allowed(&params.path) {
        return Err(BridgeError::Invalid("That is not a cloud projects address.".into()));
    }
    let method = match params.verb {
        wire::CloudProjectsVerb::Get => Method::GET,
        wire::CloudProjectsVerb::Post => Method::POST,
        wire::CloudProjectsVerb::Delete => Method::DELETE,
    };
    let (status, body) = with_signed_in_at(core, Config::projects, (CONNECT, ANSWER), NOT_SET_UP, SIGN_IN, |cloud| {
        cloud.answer(method, &params.path, params.body.as_ref())
    })
    .and_then(|answer| answer)
    .map_err(BridgeError::Invalid)?;
    Ok(wire::CloudProjectsAnswer { status, body })
}

#[cfg(test)]
mod tests {
    use super::allowed;

    #[test]
    fn a_path_cannot_leave_the_projects_api() {
        for path in ["/v1/home", "/v1/projects/0a1b/keys", "/v1/projects/0a1b?after=12"] {
            assert!(allowed(path), "{path}");
        }
        for path in ["", "/", "/github/create", "v1/home", "/v1/../github/create", "/v1//evil.example", "/v1/home#x", "/v1/@evil.example", "/v1/%2e%2e/x", "/v1/home\r\nx: y"] {
            assert!(!allowed(path), "{path}");
        }
    }
}
