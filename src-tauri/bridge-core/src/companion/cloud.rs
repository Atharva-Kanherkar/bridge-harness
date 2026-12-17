//! The paired-phone routes of Bridge Cloud (`cloud/src/companion.ts`). Every
//! call goes through sync's session, so an expired token is refreshed once
//! and a change of signed-in person stops it. No token, pairing code or push
//! token reaches an error string.

use crate::cloud_sync::client::{CallError, Refusal};
use crate::cloud_sync::engine::{Auth, PassError, Session};
use crate::cloud_sync::Config;
use crate::runtime::BridgeCore;
use bridge_protocol::messages::Companion;
use reqwest::Method;
use serde::Deserialize;
use serde_json::Value;

/// Why a call did not go through, in a form the page and the relay can word.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Failure {
    Pass(PassError),
    Refused(Refusal),
}

impl From<PassError> for Failure {
    fn from(error: PassError) -> Self {
        Self::Pass(error)
    }
}

impl From<CallError> for Failure {
    fn from(error: CallError) -> Self {
        Self::Pass(error.into())
    }
}

impl Failure {
    /// In plain words. Never a token or a body.
    pub fn message(&self) -> String {
        match self {
            Self::Refused(Refusal { code, .. }) if code == "push_unavailable" => {
                "Bridge Cloud is not set up to reach iPhones yet.".into()
            }
            Self::Refused(Refusal { code, .. }) if code == "too_many_pairings" => {
                "Too many pairing codes are waiting. Use the one on screen, or wait ten minutes.".into()
            }
            Self::Refused(Refusal { status: 404, .. }) => "That iPhone is no longer paired.".into(),
            Self::Refused(Refusal { status, .. }) if *status == 429 || *status >= 500 => {
                format!("Bridge Cloud had a problem (error {status}). Try again.")
            }
            Self::Refused(Refusal { status, .. }) => format!("Bridge Cloud refused the request (error {status})."),
            Self::Pass(PassError::SignInAgain) => "Bridge Cloud did not accept your sign-in. Sign in to Bridge again.".into(),
            Self::Pass(PassError::DeviceRevoked) => "Bridge Cloud removed this Mac from your devices. Sign in to Bridge again.".into(),
            Self::Pass(PassError::Unreachable) => "Bridge could not reach Bridge Cloud.".into(),
            Self::Pass(PassError::TimedOut) => "Bridge Cloud is busy and did not answer in time. Try again.".into(),
            Self::Pass(PassError::Server(status)) => format!("Bridge Cloud had a problem (error {status}). Try again."),
            Self::Pass(PassError::Rejected(status)) => format!("Bridge Cloud refused a request from this version of Bridge (error {status})."),
            Self::Pass(PassError::Malformed) => "Bridge Cloud sent an answer this version of Bridge cannot read.".into(),
            Self::Pass(PassError::PersonChanged) => "Someone else signed in to Bridge, so nothing was changed.".into(),
            Self::Pass(PassError::Local(message)) => message.clone(),
        }
    }

    /// Worth trying again on a timer.
    pub fn transient(&self) -> bool {
        match self {
            Self::Pass(error) => error.transient(),
            Self::Refused(Refusal { status, code, .. }) => *status == 429 || (*status >= 500 && code != "push_unavailable"),
        }
    }
}

/// One pairing code, as the cloud handed it out.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub(crate) struct PairingCode {
    pub hub: String,
    pub code: String,
    pub expires_at: String,
}

impl PairingCode {
    /// Only plain ids go into a link the phone opens.
    fn plain(&self) -> bool {
        self.hub.len() == 64
            && self.hub.bytes().all(|byte| byte.is_ascii_hexdigit())
            && self.code.len() == 27
            && self.code.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    }
}

/// What the cloud did with one event.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub(crate) struct Delivery {
    pub companions: u32,
    pub delivered: u32,
}

#[derive(Deserialize)]
struct ListAnswer {
    companions: Vec<CloudCompanion>,
}

#[derive(Deserialize)]
struct CloudCompanion {
    id: String,
    name: String,
    platform: String,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    app_version: Option<String>,
    paired_at: String,
    #[serde(default)]
    last_seen_at: Option<String>,
    notifications: bool,
    live_activity: bool,
}

impl From<CloudCompanion> for Companion {
    fn from(c: CloudCompanion) -> Self {
        Self {
            id: c.id,
            name: c.name,
            platform: c.platform,
            model: c.model,
            app_version: c.app_version,
            paired_at: c.paired_at,
            last_seen_at: c.last_seen_at,
            notifications: c.notifications,
            live_activity: c.live_activity,
        }
    }
}

fn plain_companion_id(id: &str) -> bool {
    id.len() == 36 && id.starts_with("cmp_") && id[4..].bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// Bridge Cloud for one call: where it is and whose token to use.
pub(crate) struct Cloud<'a> {
    pub config: &'a Config,
    pub auth: &'a dyn Auth,
}

impl Cloud<'_> {
    fn call<T: serde::de::DeserializeOwned>(
        &self,
        session: &mut Session<'_>,
        method: Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<T, Failure> {
        let answer = session.call(|client, token, device| client.json_call(method.clone(), path, token, device, body))?;
        let value = answer.map_err(Failure::Refused)?;
        serde_json::from_value(value).map_err(|_| Failure::Pass(PassError::Malformed))
    }

    pub fn list(&self, core: &BridgeCore) -> Result<Vec<Companion>, Failure> {
        let mut session = Session::open(core, self.config, self.auth)?;
        let answer: ListAnswer = self.call(&mut session, Method::GET, "/v1/companions", None)?;
        Ok(answer.companions.into_iter().map(Companion::from).collect())
    }

    /// A pairing code. The route needs this Mac registered as the person's
    /// device, so it asks `/v1/me` first, as a sync pass would.
    pub fn begin_pairing(&self, core: &BridgeCore) -> Result<PairingCode, Failure> {
        let _exclusive = core.sync.exclusive();
        let mut session = Session::open(core, self.config, self.auth)?;
        session.me()?;
        let code: PairingCode = self.call(&mut session, Method::POST, "/v1/companions/pairings", None)?;
        if !code.plain() {
            return Err(Failure::Pass(PassError::Malformed));
        }
        Ok(code)
    }

    pub fn remove(&self, core: &BridgeCore, companion_id: &str) -> Result<(), Failure> {
        if !plain_companion_id(companion_id) {
            return Err(Failure::Refused(Refusal::new(404, "not_found")));
        }
        let mut session = Session::open(core, self.config, self.auth)?;
        let _: Value = self.call(&mut session, Method::DELETE, &format!("/v1/companions/{companion_id}"), None)?;
        Ok(())
    }

    pub fn send(&self, core: &BridgeCore, event: &Value) -> Result<Delivery, Failure> {
        let mut session = Session::open(core, self.config, self.auth)?;
        self.call(&mut session, Method::POST, "/v1/companions/events", Some(event))
    }
}

/// The link the phone opens: the cloud it pairs with, the hub, the code.
pub(crate) fn pairing_url(config: &Config, code: &PairingCode) -> String {
    let query: String = reqwest::Url::parse_with_params(
        "https://query.invalid/",
        [("v", "1"), ("cloud", config.base_url.as_str()), ("hub", code.hub.as_str()), ("code", code.code.as_str())],
    )
    .ok()
    .and_then(|url| url.query().map(str::to_owned))
    .unwrap_or_default();
    format!("bridge-companion://pair?{query}")
}
