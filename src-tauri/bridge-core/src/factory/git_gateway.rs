use super::git_tokens::{RepoSlug, TaskBranch};

pub const MAX_PKT_LEN: usize = 65520;
pub const MAX_REF_UPDATES: usize = 64;
pub const MAX_COMMAND_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Pkt<'a> {
    Data(&'a [u8]),
    Flush,
    Delim,
    ResponseEnd,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum GatewayRefusal {
    #[error("The push is not a well-formed list of ref updates: {0}.")]
    MalformedPush(&'static str),
    #[error("This task may only push {granted}; the push updates {requested}.")]
    RefNotGranted { granted: String, requested: String },
    #[error("A task may not delete {0}.")]
    RefDeleteRefused(String),
    #[error("Only the task's repository is reachable through the git gateway.")]
    RepoNotGranted,
    #[error("The git gateway serves only smart-HTTP fetch and push.")]
    NotGitEndpoint,
}

impl GatewayRefusal {
    pub fn code(&self) -> &'static str {
        match self {
            Self::MalformedPush(_) => "malformed_push",
            Self::RefNotGranted { .. } => "ref_not_granted",
            Self::RefDeleteRefused(_) => "ref_delete_refused",
            Self::RepoNotGranted => "repo_not_granted",
            Self::NotGitEndpoint => "not_git_endpoint",
        }
    }
}

pub fn read_pkt(buf: &[u8]) -> Result<Option<(Pkt<'_>, usize)>, GatewayRefusal> {
    let Some(prefix) = buf.get(..4) else { return Ok(None) };
    let text = std::str::from_utf8(prefix).map_err(|_| GatewayRefusal::MalformedPush("a length is not hex"))?;
    if !text.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(GatewayRefusal::MalformedPush("a length is not hex"));
    }
    let len = usize::from_str_radix(text, 16).map_err(|_| GatewayRefusal::MalformedPush("a length is not hex"))?;
    match len {
        0 => return Ok(Some((Pkt::Flush, 4))),
        1 => return Ok(Some((Pkt::Delim, 4))),
        2 => return Ok(Some((Pkt::ResponseEnd, 4))),
        3 => return Err(GatewayRefusal::MalformedPush("a pkt-line is shorter than its length")),
        _ if len > MAX_PKT_LEN => return Err(GatewayRefusal::MalformedPush("a pkt-line is longer than git allows")),
        _ => {}
    }
    match buf.get(4..len) {
        Some(data) => Ok(Some((Pkt::Data(data), len))),
        None => Ok(None),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RefUpdate {
    pub old: String,
    pub new: String,
    pub name: String,
}

impl RefUpdate {
    pub fn is_delete(&self) -> bool {
        self.new.bytes().all(|b| b == b'0')
    }
}

fn is_object_id(text: &str) -> bool {
    (text.len() == 40 || text.len() == 64) && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn parse_command(line: &[u8], first: bool) -> Result<RefUpdate, GatewayRefusal> {
    let malformed = GatewayRefusal::MalformedPush;
    let line = line.strip_suffix(b"\n").unwrap_or(line);
    let line = match (first, line.iter().position(|b| *b == 0)) {
        (true, Some(nul)) => &line[..nul],
        (false, Some(_)) => return Err(malformed("only the first command may carry capabilities")),
        (_, None) => line,
    };
    let line = std::str::from_utf8(line).map_err(|_| malformed("a command is not UTF-8"))?;
    let mut parts = line.splitn(3, ' ');
    let (Some(old), Some(new), Some(name)) = (parts.next(), parts.next(), parts.next()) else {
        return Err(malformed("a command is not `old new ref`"));
    };
    if !is_object_id(old) || !is_object_id(new) || old.len() != new.len() {
        return Err(malformed("a command's object ids are not hex of one length"));
    }
    if name.is_empty() || name.bytes().any(|b| b.is_ascii_control() || b == b' ') {
        return Err(malformed("a command's ref name is not valid"));
    }
    Ok(RefUpdate { old: old.to_string(), new: new.to_string(), name: name.to_string() })
}

pub fn parse_ref_updates(body: &[u8]) -> Result<Option<Vec<RefUpdate>>, GatewayRefusal> {
    let mut offset = 0;
    let mut updates = Vec::new();
    loop {
        if offset > MAX_COMMAND_BYTES {
            return Err(GatewayRefusal::MalformedPush("the command list is too long"));
        }
        let Some((pkt, used)) = read_pkt(&body[offset..])? else {
            return if body.len() > MAX_COMMAND_BYTES {
                Err(GatewayRefusal::MalformedPush("the command list is too long"))
            } else {
                Ok(None)
            };
        };
        offset += used;
        match pkt {
            Pkt::Flush => return Ok(Some(updates)),
            Pkt::Delim | Pkt::ResponseEnd => return Err(GatewayRefusal::MalformedPush("a push has no delimiter packets")),
            Pkt::Data(line) => {
                if line.starts_with(b"push-cert") {
                    return Err(GatewayRefusal::MalformedPush("signed pushes are not supported"));
                }
                if let Some(id) = line.strip_prefix(b"shallow ") {
                    let id = id.strip_suffix(b"\n").unwrap_or(id);
                    if updates.is_empty() && std::str::from_utf8(id).is_ok_and(is_object_id) {
                        continue;
                    }
                    return Err(GatewayRefusal::MalformedPush("a shallow line is out of place"));
                }
                if updates.len() == MAX_REF_UPDATES {
                    return Err(GatewayRefusal::MalformedPush("the push updates too many refs"));
                }
                updates.push(parse_command(line, updates.is_empty())?);
            }
        }
    }
}

pub fn check_ref_updates(updates: &[RefUpdate], branch: &TaskBranch) -> Result<(), GatewayRefusal> {
    let granted = branch.full_ref();
    for update in updates {
        if update.name != granted {
            return Err(GatewayRefusal::RefNotGranted { granted, requested: update.name.clone() });
        }
        if update.is_delete() {
            return Err(GatewayRefusal::RefDeleteRefused(update.name.clone()));
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GitService {
    UploadPack,
    ReceivePack,
}

impl GitService {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::UploadPack => "git-upload-pack",
            Self::ReceivePack => "git-receive-pack",
        }
    }

    fn parse(text: &str) -> Option<Self> {
        match text {
            "git-upload-pack" => Some(Self::UploadPack),
            "git-receive-pack" => Some(Self::ReceivePack),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GitCall {
    Advertise(GitService),
    Rpc(GitService),
}

impl GitCall {
    pub fn upstream_suffix(self) -> String {
        match self {
            Self::Advertise(service) => format!("/info/refs?service={}", service.as_str()),
            Self::Rpc(service) => format!("/{}", service.as_str()),
        }
    }
}

pub const GATEWAY_PREFIX: &str = "/git/";

pub fn parse_route(method: &str, target: &str, repo: &RepoSlug) -> Result<GitCall, GatewayRefusal> {
    let rest = target.strip_prefix(GATEWAY_PREFIX).ok_or(GatewayRefusal::NotGitEndpoint)?;
    let (path, query) = match rest.split_once('?') {
        Some((path, query)) => (path, Some(query)),
        None => (rest, None),
    };
    let mut parts = path.splitn(3, '/');
    let (Some(owner), Some(name), Some(endpoint)) = (parts.next(), parts.next(), parts.next()) else {
        return Err(GatewayRefusal::NotGitEndpoint);
    };
    let name = name.strip_suffix(".git").unwrap_or(name);
    let named = RepoSlug::parse(&format!("{owner}/{name}")).map_err(|_| GatewayRefusal::RepoNotGranted)?;
    if !repo.same_as(named.owner(), named.name()) {
        return Err(GatewayRefusal::RepoNotGranted);
    }
    match (method, endpoint, query) {
        ("GET", "info/refs", Some(query)) => {
            let service = query.strip_prefix("service=").and_then(GitService::parse).ok_or(GatewayRefusal::NotGitEndpoint)?;
            Ok(GitCall::Advertise(service))
        }
        ("POST", endpoint, None) => GitService::parse(endpoint).map(GitCall::Rpc).ok_or(GatewayRefusal::NotGitEndpoint),
        _ => Err(GatewayRefusal::NotGitEndpoint),
    }
}

#[cfg(test)]
#[path = "git_gateway_tests.rs"]
mod tests;
