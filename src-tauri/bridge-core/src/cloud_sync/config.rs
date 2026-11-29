//! Where Bridge Cloud is. Baked into the build like the WorkOS client id, and
//! overridable at run time to point a build at staging or a test server.

/// Overrides the address baked in at build time.
pub const CLOUD_URL_ENV: &str = "BRIDGE_CLOUD_URL";
const BAKED_CLOUD_URL: Option<&str> = option_env!("BRIDGE_CLOUD_URL");
/// A debug build with no address set talks to staging, never to production.
const DEBUG_DEFAULT: &str = "https://bridge-cloud-staging.agentclash.dev";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Config {
    /// An origin with no trailing slash, such as `https://host`.
    pub base_url: String,
}

impl Config {
    /// The configured address, or `None` when this build has none: then sync
    /// does not exist and Bridge behaves exactly as before.
    pub fn resolve() -> Option<Self> {
        let env = std::env::var(CLOUD_URL_ENV).ok();
        Self::from_values(env.as_deref(), BAKED_CLOUD_URL, cfg!(debug_assertions))
    }

    pub(crate) fn from_values(env: Option<&str>, baked: Option<&str>, debug: bool) -> Option<Self> {
        let chosen = [env, baked]
            .into_iter()
            .flatten()
            .map(str::trim)
            .find(|value| !value.is_empty())
            .or(debug.then_some(DEBUG_DEFAULT))?;
        Self::parse(chosen)
    }

    /// Only an `https://` origin, or plain `http://` to `127.0.0.1` for tests.
    /// A path, query, fragment or credentials make it no address at all.
    pub fn parse(raw: &str) -> Option<Self> {
        let url = reqwest::Url::parse(raw.trim()).ok()?;
        let bare = url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
            && matches!(url.path(), "" | "/");
        let host = url.host_str()?;
        let allowed = match url.scheme() {
            "https" => true,
            "http" => host == "127.0.0.1",
            _ => false,
        };
        (bare && allowed).then(|| Self { base_url: url.origin().ascii_serialization() })
    }
}
