//! Where Bridge Cloud is. Baked into the build like the WorkOS client id, and
//! overridable at run time to point a build at staging or a test server.

/// Overrides the address baked in at build time.
pub const CLOUD_URL_ENV: &str = "BRIDGE_CLOUD_URL";
const BAKED_CLOUD_URL: Option<&str> = option_env!("BRIDGE_CLOUD_URL");
/// A debug build with no address set talks to staging, never to production.
const DEBUG_DEFAULT: &str = "https://bridge-cloud-staging.agentclash.dev";
/// Overrides where the admin console is, for a build pointed at a test server.
pub const CONSOLE_URL_ENV: &str = "BRIDGE_CONSOLE_URL";
/// Each known API's admin console, its `ADMIN_ORIGIN` in `cloud/wrangler.jsonc`.
const KNOWN_CONSOLES: [(&str, &str); 2] = [
    ("https://bridge-cloud.agentclash.dev", "https://bridge-admin.agentclash.dev"),
    ("https://bridge-cloud-staging.agentclash.dev", "https://bridge-admin-staging.agentclash.dev"),
];

/// Overrides where shared pages open, for a build pointed at a test server.
pub const PAGES_URL_ENV: &str = "BRIDGE_PAGES_URL";
/// Each known API's pages host, its `PAGES_ORIGIN` in `cloud/wrangler.jsonc`.
const KNOWN_PAGES: [(&str, &str); 2] = [
    ("https://bridge-cloud.agentclash.dev", "https://bridge-pages.agentclash.dev"),
    ("https://bridge-cloud-staging.agentclash.dev", "https://bridge-pages-staging.agentclash.dev"),
];

/// Overrides where the projects server is, for a build pointed at a test server.
pub const PROJECTS_URL_ENV: &str = "BRIDGE_PROJECTS_URL";
/// Each known API's projects server, its `PUBLIC_ORIGIN` in `cloud/projects/wrangler.jsonc`.
const KNOWN_PROJECTS: [(&str, &str); 1] = [("https://bridge-cloud-staging.agentclash.dev", "https://bridge-projects-preview.agentclash.dev")];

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

    /// Where this API's admin console is: `BRIDGE_CONSOLE_URL`, else the
    /// console of a known API. `None` for any other API, so no link is shown.
    pub fn console_origin(&self) -> Option<String> {
        self.console_from(std::env::var(CONSOLE_URL_ENV).ok().as_deref())
    }

    pub(crate) fn console_from(&self, env: Option<&str>) -> Option<String> {
        if let Some(raw) = env.map(str::trim).filter(|value| !value.is_empty()) {
            // The same rules as the API's address: an origin and nothing else.
            return Self::parse(raw).map(|console| console.base_url);
        }
        KNOWN_CONSOLES.iter().find(|(api, _)| *api == self.base_url).map(|(_, console)| (*console).to_owned())
    }

    /// Where this API's shared pages open: `BRIDGE_PAGES_URL`, else the
    /// pages host of a known API. `None` for any other API, so no pasted
    /// link is taken for a shared page.
    pub fn pages_origin(&self) -> Option<String> {
        self.pages_from(std::env::var(PAGES_URL_ENV).ok().as_deref())
    }

    pub(crate) fn pages_from(&self, env: Option<&str>) -> Option<String> {
        if let Some(raw) = env.map(str::trim).filter(|value| !value.is_empty()) {
            return Self::parse(raw).map(|pages| pages.base_url);
        }
        KNOWN_PAGES.iter().find(|(api, _)| *api == self.base_url).map(|(_, pages)| (*pages).to_owned())
    }

    /// Where this API's projects run: `BRIDGE_PROJECTS_URL`, else the server
    /// of a known API. `None` for any other API: then there are no projects.
    pub fn projects(&self) -> Option<Self> {
        self.projects_from(std::env::var(PROJECTS_URL_ENV).ok().as_deref())
    }

    pub(crate) fn projects_from(&self, env: Option<&str>) -> Option<Self> {
        if let Some(raw) = env.map(str::trim).filter(|value| !value.is_empty()) {
            return Self::parse(raw);
        }
        KNOWN_PROJECTS.iter().find(|(api, _)| *api == self.base_url).and_then(|(_, projects)| Self::parse(projects))
    }
}
