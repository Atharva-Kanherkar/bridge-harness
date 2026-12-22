//! Finds VS Code color themes on Open VSX and downloads them. Everything that
//! comes back is untrusted: requests go to two hosts only, whatever a redirect
//! says; every answer has a size and a time limit; a package has to match its
//! checksum; and it is read in memory, never written to disk.
//! Follows T3 Code's packages/shared/src/openVsxThemes.ts at
//! 39bff0816bc46d55cc957d49cfb7530c5088e094 (MIT, see THIRD_PARTY_NOTICES.md).

pub mod archive;
pub mod pack;

use std::io::Read;
use std::sync::{LazyLock, Mutex, TryLockError};
use std::time::{Duration, Instant};

use bridge_protocol::messages::{OpenVsxExtension, OpenVsxPack, OpenVsxSort};
use reqwest::blocking::{Client, Response};
use reqwest::{redirect, Url};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

/// Where Open VSX is, and where it sends every file request on to.
const ORIGINS: [&str; 2] = ["https://open-vsx.org", "https://openvsx.eclipsecontent.org"];
const MAX_REDIRECTS: usize = 4;
const MAX_ANSWER: u64 = 512 * 1024;
pub const MAX_PACKAGE: u64 = 20 * 1024 * 1024;
const MAX_CHECKSUM: u64 = 1_024;
const ANSWER_TIME: Duration = Duration::from_secs(10);
const PACKAGE_TIME: Duration = Duration::from_secs(60);
const MAX_QUERY: usize = 200;
/// How many finds are looked into, and how many of those are shown.
const LOOKED_AT: usize = 16;
const SHOWN: usize = 8;

const UNREADABLE: &str = "Open VSX sent an answer Bridge cannot read.";

/// One download at a time. A second is refused, not queued: a request that
/// waits here would keep one of the few connections of the app busy.
static DOWNLOAD: Mutex<()> = Mutex::new(());

pub struct OpenVsx {
    client: Client,
    origins: [String; 2],
}

/// An extension and the addresses its files are at.
struct Found {
    extension: OpenVsxExtension,
    manifest: Url,
    package: Url,
    checksum: Url,
    license: Option<Url>,
    size: Option<u64>,
}

fn unreachable(error: &reqwest::Error) -> String {
    if error.is_timeout() {
        "Open VSX took too long to answer.".into()
    } else if error.is_redirect() {
        "Open VSX sent Bridge to an address it does not allow.".into()
    } else {
        "Bridge cannot reach Open VSX right now.".into()
    }
}

/// A publisher or extension name, safe to put in an address.
fn is_name(name: &str) -> bool {
    name.len() <= 128 && name.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_') && name.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
}

fn text<'a>(value: &'a Map<String, Value>, field: &str) -> &'a str {
    value.get(field).and_then(Value::as_str).map(str::trim).unwrap_or_default()
}

fn short(text: &str, most: usize) -> String {
    text.chars().filter(|c| !c.is_control()).take(most).collect()
}

impl OpenVsx {
    pub fn new(origins: [String; 2]) -> Result<Self, String> {
        let allowed = origins.clone();
        let redirects = redirect::Policy::custom(move |attempt| {
            if attempt.previous().len() > MAX_REDIRECTS || !allowed.contains(&attempt.url().origin().ascii_serialization()) {
                attempt.error("not an address of Open VSX")
            } else {
                attempt.follow()
            }
        });
        let client = Client::builder().user_agent("bridge").redirect(redirects).build().map_err(|error| unreachable(&error))?;
        Ok(Self { client, origins })
    }

    fn get(&self, url: Url, most: u64, time: Duration) -> Result<Vec<u8>, String> {
        let deadline = Instant::now() + time;
        let mut response = self.client.get(url).timeout(time).send().and_then(Response::error_for_status).map_err(|error| unreachable(&error))?;
        let mut content = Vec::new();
        let mut part = vec![0; 64 * 1024];
        // The limits are on what arrives, not on what the answer says of itself.
        loop {
            if Instant::now() > deadline {
                return Err("Open VSX took too long to answer.".into());
            }
            match response.read(&mut part).map_err(|_| "The connection to Open VSX broke off.")? {
                0 => return Ok(content),
                read => content.extend_from_slice(&part[..read]),
            }
            if content.len() as u64 > most {
                return Err("Open VSX sent more than Bridge accepts.".into());
            }
        }
    }

    fn json(&self, url: Url) -> Result<Map<String, Value>, String> {
        let answer = self.get(url, MAX_ANSWER, ANSWER_TIME)?;
        std::str::from_utf8(&answer).ok().and_then(pack::jsonc).ok_or_else(|| UNREADABLE.into())
    }

    fn address(&self, path: &str) -> Result<Url, String> {
        Url::parse(&format!("{}{path}", self.origins[0])).map_err(|_| UNREADABLE.into())
    }

    /// The extension `publisher`.`name` as Open VSX lists it now.
    fn find(&self, publisher: &str, name: &str) -> Result<Found, String> {
        if !is_name(publisher) || !is_name(name) {
            return Err(UNREADABLE.into());
        }
        let detail = self.json(self.address(&format!("/api/{publisher}/{name}"))?)?;
        let (publisher, name, version) = (text(&detail, "namespace"), text(&detail, "name"), text(&detail, "version"));
        if !is_name(publisher) || !is_name(name) || version.is_empty() || version.len() > 128 {
            return Err(UNREADABLE.into());
        }
        let file = |kind: &str| {
            let url = detail.get("files").and_then(|files| files.get(kind)).and_then(Value::as_str).and_then(|url| Url::parse(url).ok());
            url.filter(|url| url.origin().ascii_serialization() == self.origins[0]).ok_or(UNREADABLE)
        };
        let label = text(&detail, "displayName");
        Ok(Found {
            manifest: file("manifest")?,
            package: file("download")?,
            checksum: file("sha256")?,
            license: file("license").ok(),
            size: detail.get("downloadSizes").and_then(|sizes| sizes.get("universal")).and_then(Value::as_u64),
            extension: OpenVsxExtension {
                id: format!("{publisher}.{name}"),
                name: short(if label.is_empty() { name } else { label }, 120),
                publisher: publisher.into(),
                description: short(text(&detail, "description"), 300),
                downloads: detail.get("downloadCount").and_then(Value::as_u64).unwrap_or_default(),
                version: version.into(),
                license: text(&detail, "license").into(),
                url: format!("https://open-vsx.org/extension/{publisher}/{name}"),
            },
        })
    }

    /// `None` when the extension has no themes that can be added.
    fn addable(&self, publisher: &str, name: &str) -> Result<Option<OpenVsxExtension>, String> {
        let found = self.find(publisher, name)?;
        if pack::stated(&found.extension.license) == pack::Stated::Other || found.size.is_some_and(|size| size > MAX_PACKAGE) {
            return Ok(None);
        }
        let manifest = self.json(found.manifest)?;
        if !(1..=pack::MAX_THEMES).contains(&pack::contributed(&manifest).len()) {
            return Ok(None);
        }
        let own = text(&manifest, "license");
        let file = match (pack::stated(own), found.license) {
            (pack::Stated::SeeFile, Some(url)) => Some(self.get(url, MAX_ANSWER, ANSWER_TIME)?),
            _ => None,
        };
        let license = pack::license(&manifest, file.as_deref().map(String::from_utf8_lossy).as_deref());
        Ok(license.ok().map(|license| OpenVsxExtension { license: license.into(), ..found.extension }))
    }

    /// The first extensions for `query` whose themes can be added. Without
    /// words to look for, the first of all.
    pub fn search(&self, query: &str, sort: OpenVsxSort) -> Result<Vec<OpenVsxExtension>, String> {
        let mut url = self.address("/api/-/search")?;
        let sort = match sort {
            OpenVsxSort::Downloads => "downloadCount",
            OpenVsxSort::Rating => "rating",
            OpenVsxSort::Newest => "timestamp",
            OpenVsxSort::Relevance => "relevance",
        };
        url.query_pairs_mut()
            .append_pair("query", &short(query.trim(), MAX_QUERY))
            .append_pair("category", "Themes")
            .append_pair("sortBy", sort)
            .append_pair("sortOrder", "desc")
            .append_pair("size", &LOOKED_AT.to_string());
        let answer = self.json(url)?;
        let found = answer.get("extensions").and_then(Value::as_array).ok_or(UNREADABLE)?;
        let looked: Vec<_> = std::thread::scope(|scope| {
            let threads: Vec<_> = found.iter().take(LOOKED_AT).filter_map(Value::as_object).map(|each| scope.spawn(|| self.addable(text(each, "namespace"), text(each, "name")))).collect();
            threads.into_iter().map(|thread| thread.join().unwrap_or_else(|_| Err(UNREADABLE.into()))).collect()
        });
        // One that fails is left out. When every one does, it is not them.
        if let (false, Some(Err(error))) = (looked.iter().any(Result::is_ok), looked.first()) {
            return Err(error.clone());
        }
        Ok(looked.into_iter().flatten().flatten().take(SHOWN).collect())
    }

    /// Every theme of the extension `id`, such as `dracula-theme.theme-dracula`.
    pub fn download(&self, id: &str) -> Result<OpenVsxPack, String> {
        let _one = match DOWNLOAD.try_lock() {
            Err(TryLockError::WouldBlock) => return Err("Bridge is still downloading another theme. Try again in a moment.".into()),
            held => held,
        };
        let (publisher, name) = id.split_once('.').ok_or("That is not the name of an extension.")?;
        let Found { extension, package, checksum, .. } = self.find(publisher, name)?;
        if pack::stated(&extension.license) == pack::Stated::Other {
            return Err(format!("That extension's license ({}) is not one Bridge can copy themes under.", short(&extension.license, 60)));
        }
        let checksum = self.get(checksum, MAX_CHECKSUM, ANSWER_TIME)?;
        let package = self.get(package, MAX_PACKAGE, PACKAGE_TIME)?;
        let checksum = String::from_utf8_lossy(&checksum);
        let sum: String = Sha256::digest(&package).iter().map(|byte| format!("{byte:02x}")).collect();
        if !checksum.split_whitespace().next().is_some_and(|stated| stated.eq_ignore_ascii_case(&sum)) {
            return Err("That theme package does not match its checksum, so Bridge did not open it.".into());
        }
        let wanted = pack::Wanted { publisher: &extension.publisher, name: name_of(&extension.id), version: &extension.version, license: &extension.license };
        let pack::Themes { themes, license, copyright } = pack::read(&package, &wanted)?;
        Ok(OpenVsxPack { extension: OpenVsxExtension { license: license.into(), ..extension }, copyright, themes })
    }
}

/// Publisher names have no dot in them; extension names may.
fn name_of(id: &str) -> &str {
    id.split_once('.').map_or(id, |(_, name)| name)
}

/// Open VSX itself.
pub fn open_vsx() -> Result<&'static OpenVsx, String> {
    static OPEN_VSX: LazyLock<Result<OpenVsx, String>> = LazyLock::new(|| OpenVsx::new(ORIGINS.map(str::to_owned)));
    OPEN_VSX.as_ref().map_err(Clone::clone)
}

#[cfg(test)]
#[path = "open_vsx/tests.rs"]
mod tests;
