//! Default-deny egress for Factory sandboxes.
//!
//! A sandbox reaches the network only through Bridge's egress proxy, and the
//! proxy asks this module twice for every connection: once for the name the
//! sandbox asked for ([`EgressPolicy::check_destination`]), and once for
//! every address the proxy resolved that name to
//! ([`EgressPolicy::check_addresses`]). The proxy then connects to an address
//! it checked, so DNS cannot change the answer in between.
//!
//! Some addresses are refused whatever any policy says: cloud metadata
//! services, loopback, link-local, unspecified, multicast and reserved space.
//! Private networks (RFC 1918, CGNAT, IPv6 ULA) are refused unless the locked
//! org policy lists a CIDR that covers them, for a staging twin. An IPv4
//! address carried inside an IPv6 one is judged as the IPv4 address.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use ipnet::{IpNet, Ipv4Net, Ipv6Net};

/// The port a host rule allows when it names none.
pub const DEFAULT_PORT: u16 = 443;
/// Rules one policy may hold.
pub const MAX_RULES: usize = 64;
/// Org-permitted private CIDRs one policy may hold.
pub const MAX_PRIVATE_CIDRS: usize = 32;
const MAX_HOST_CHARS: usize = 253;
const MAX_LABEL_CHARS: usize = 63;

/// Why a connection was refused. The code is stable: it goes into the
/// proxy's `X-Bridge-Egress-Denied` header, the denial log and audit events.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Denial {
    /// No rule names this host.
    HostNotDeclared,
    /// A rule names the host, but not on this port.
    PortNotDeclared,
    /// Not a hostname or IP address Bridge will connect to.
    InvalidHost,
    /// A cloud metadata service. Never allowed.
    MetadataAddress,
    /// A private network no org policy opened.
    PrivateAddress,
    /// Loopback, link-local or unspecified. Never allowed.
    LocalAddress,
    /// Multicast, broadcast, documentation or other reserved space. Never
    /// allowed.
    ReservedAddress,
    /// The name resolved to nothing.
    NoAddress,
}

impl Denial {
    pub fn code(self) -> &'static str {
        match self {
            Self::HostNotDeclared => "host_not_declared",
            Self::PortNotDeclared => "port_not_declared",
            Self::InvalidHost => "invalid_host",
            Self::MetadataAddress => "metadata_address",
            Self::PrivateAddress => "private_address",
            Self::LocalAddress => "local_address",
            Self::ReservedAddress => "reserved_address",
            Self::NoAddress => "no_address",
        }
    }
}

impl std::fmt::Display for Denial {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.code())
    }
}

/// Why a policy could not be built.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum EgressError {
    #[error("`{rule}` is not a host rule: {reason}.")]
    InvalidRule { rule: String, reason: &'static str },
    #[error("`{cidr}` is not a private network an org may open: {reason}.")]
    InvalidCidr { cidr: String, reason: &'static str },
    #[error("An egress policy holds at most {max} {what}.")]
    TooMany { what: &'static str, max: usize },
}

impl EgressError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidRule { .. } => "invalid_egress_rule",
            Self::InvalidCidr { .. } => "invalid_cidr",
            Self::TooMany { .. } => "too_many_egress_rules",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum HostPattern {
    Exact(String),
    /// `*.example.com`, stored as `.example.com`: any subdomain, never the
    /// apex.
    Subdomains(String),
}

/// One declared destination: a hostname or `*.` wildcard and a port.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct HostRule {
    pattern: HostPattern,
    port: u16,
}

impl HostRule {
    /// Parse `host`, `host:port`, `*.host` or `*.host:port`. Hosts are ASCII
    /// and compared lowercase; IP literals are not rules.
    pub fn parse(rule: &str) -> Result<Self, EgressError> {
        let invalid = |reason| EgressError::InvalidRule { rule: rule.to_string(), reason };
        let trimmed = rule.trim();
        let (host, port) = match trimmed.rsplit_once(':') {
            Some((host, port)) => {
                let port = port.parse::<u16>().ok().filter(|port| *port != 0).ok_or_else(|| invalid("the port must be 1 to 65535"))?;
                (host, port)
            }
            None => (trimmed, DEFAULT_PORT),
        };
        let host = host.to_ascii_lowercase();
        let (wildcard, name) = match host.strip_prefix("*.") {
            Some(rest) => (true, rest),
            None => (false, host.as_str()),
        };
        if name.contains('*') {
            return Err(invalid("a wildcard may only be a leading `*.`"));
        }
        if name.parse::<IpAddr>().is_ok() {
            return Err(invalid("rules name hosts; private addresses are opened by org CIDRs"));
        }
        let name = normalize_hostname(name).ok_or_else(|| invalid("it is not a valid hostname"))?;
        if !name.contains('.') {
            return Err(invalid("it needs a domain, such as `registry.npmjs.org`"));
        }
        let pattern = if wildcard { HostPattern::Subdomains(format!(".{name}")) } else { HostPattern::Exact(name) };
        Ok(Self { pattern, port })
    }

    fn name_matches(&self, host: &str) -> bool {
        match &self.pattern {
            HostPattern::Exact(name) => host == name,
            HostPattern::Subdomains(suffix) => host.len() > suffix.len() && host.ends_with(suffix.as_str()),
        }
    }

    pub fn port(&self) -> u16 {
        self.port
    }
}

impl std::fmt::Display for HostRule {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match &self.pattern {
            HostPattern::Exact(name) => write!(f, "{name}:{}", self.port),
            HostPattern::Subdomains(suffix) => write!(f, "*{suffix}:{}", self.port),
        }
    }
}

/// Lowercase ASCII hostname rules: labels of `[a-z0-9-]`, not starting or
/// ending with `-`, 1 to 63 chars; at most 253 chars; a top label that is not
/// all digits (so `127.1` is never a name). One trailing dot is dropped.
pub fn normalize_hostname(host: &str) -> Option<String> {
    let host = host.strip_suffix('.').unwrap_or(host).to_ascii_lowercase();
    if host.is_empty() || host.len() > MAX_HOST_CHARS {
        return None;
    }
    let valid_label = |label: &str| {
        !label.is_empty()
            && label.len() <= MAX_LABEL_CHARS
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    };
    if !host.split('.').all(valid_label) {
        return None;
    }
    let top = host.rsplit('.').next().unwrap_or_default();
    if top.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some(host)
}

/// Where a connection is going, once its name passed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Destination {
    /// A declared hostname, normalized. The proxy resolves it and checks the
    /// addresses.
    Name(String),
    /// An IP literal inside an org-permitted private network.
    Literal(IpAddr),
}

/// What an address is, for the decision. Embedded IPv4 is unwrapped first.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AddressClass {
    Public,
    Metadata,
    Private,
    Local,
    Reserved,
}

/// The address a decision is made on: an IPv4 address carried in an IPv6 one
/// (mapped, compatible, NAT64 or 6to4) becomes that IPv4 address.
pub fn effective_address(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V4(_) => ip,
        IpAddr::V6(v6) => embedded_v4(v6).map_or(ip, IpAddr::V4),
    }
}

fn embedded_v4(v6: Ipv6Addr) -> Option<Ipv4Addr> {
    let s = v6.segments();
    let tail = Ipv4Addr::new((s[6] >> 8) as u8, s[6] as u8, (s[7] >> 8) as u8, s[7] as u8);
    // ::ffff:a.b.c.d (mapped)
    if s[..5] == [0, 0, 0, 0, 0] && s[5] == 0xffff {
        return Some(tail);
    }
    // ::a.b.c.d (compatible, deprecated), but not :: or ::1.
    if s[..6] == [0, 0, 0, 0, 0, 0] && !(s[6] == 0 && s[7] <= 1) {
        return Some(tail);
    }
    // 64:ff9b::a.b.c.d (NAT64 well-known prefix)
    if s[..6] == [0x64, 0xff9b, 0, 0, 0, 0] {
        return Some(tail);
    }
    // 2002:AABB:CCDD::/48 (6to4)
    if s[0] == 0x2002 {
        return Some(Ipv4Addr::new((s[1] >> 8) as u8, s[1] as u8, (s[2] >> 8) as u8, s[2] as u8));
    }
    None
}

fn v4(a: u8, b: u8, c: u8, d: u8, prefix: u8) -> Ipv4Net {
    Ipv4Net::new_assert(Ipv4Addr::new(a, b, c, d), prefix)
}

fn v6(segments: [u16; 8], prefix: u8) -> Ipv6Net {
    let [a, b, c, d, e, f, g, h] = segments;
    Ipv6Net::new_assert(Ipv6Addr::new(a, b, c, d, e, f, g, h), prefix)
}

/// Networks an org may open for a staging twin. Everything else that is not
/// public stays closed.
fn private_v4() -> [Ipv4Net; 4] {
    [v4(10, 0, 0, 0, 8), v4(172, 16, 0, 0, 12), v4(192, 168, 0, 0, 16), v4(100, 64, 0, 0, 10)]
}

fn private_v6() -> Ipv6Net {
    v6([0xfc00, 0, 0, 0, 0, 0, 0, 0], 7)
}

fn classify_v4(ip: Ipv4Addr) -> AddressClass {
    let o = ip.octets();
    // Metadata first: these sit inside ranges that are otherwise private or
    // reserved, and must never be opened by an org CIDR.
    if o[0] == 169 && o[1] == 254 // AWS, GCP, Azure, ECS, EKS: all of link-local
        || o == [100, 100, 100, 200] // Alibaba Cloud
        || o == [192, 0, 0, 192]
    // Oracle Cloud
    {
        return AddressClass::Metadata;
    }
    if o[0] == 0 || o[0] == 127 {
        return AddressClass::Local;
    }
    if private_v4().iter().any(|net| net.contains(&ip)) {
        return AddressClass::Private;
    }
    let reserved = [
        v4(192, 0, 0, 0, 24),    // IETF protocol assignments
        v4(192, 0, 2, 0, 24),    // TEST-NET-1
        v4(198, 18, 0, 0, 15),   // benchmarking
        v4(198, 51, 100, 0, 24), // TEST-NET-2
        v4(203, 0, 113, 0, 24),  // TEST-NET-3
        v4(192, 88, 99, 0, 24),  // 6to4 relay anycast (deprecated)
        v4(224, 0, 0, 0, 4),     // multicast
        v4(240, 0, 0, 0, 4),     // reserved, broadcast included
    ];
    if reserved.iter().any(|net| net.contains(&ip)) {
        return AddressClass::Reserved;
    }
    AddressClass::Public
}

fn classify_v6(ip: Ipv6Addr) -> AddressClass {
    if ip == Ipv6Addr::new(0xfd00, 0xec2, 0, 0, 0, 0, 0, 0x254) {
        return AddressClass::Metadata;
    }
    if ip.is_unspecified() || ip.is_loopback() || v6([0xfe80, 0, 0, 0, 0, 0, 0, 0], 10).contains(&ip) {
        return AddressClass::Local;
    }
    if private_v6().contains(&ip) {
        return AddressClass::Private;
    }
    let reserved = [
        v6([0xff00, 0, 0, 0, 0, 0, 0, 0], 8),        // multicast
        v6([0xfec0, 0, 0, 0, 0, 0, 0, 0], 10),       // site-local (deprecated)
        v6([0x2001, 0xdb8, 0, 0, 0, 0, 0, 0], 32),   // documentation
        v6([0x2001, 0, 0, 0, 0, 0, 0, 0], 32),       // Teredo: the client address is obfuscated
        v6([0x0100, 0, 0, 0, 0, 0, 0, 0], 64),       // discard
        v6([0x64, 0xff9b, 0x1, 0, 0, 0, 0, 0], 48),  // local-use NAT64
    ];
    if reserved.iter().any(|net| net.contains(&ip)) {
        return AddressClass::Reserved;
    }
    // Only global unicast is public; anything outside 2000::/3 is unassigned.
    if v6([0x2000, 0, 0, 0, 0, 0, 0, 0], 3).contains(&ip) {
        AddressClass::Public
    } else {
        AddressClass::Reserved
    }
}

/// Classify `ip` after unwrapping any IPv4 address it carries.
pub fn classify(ip: IpAddr) -> AddressClass {
    match effective_address(ip) {
        IpAddr::V4(v4) => classify_v4(v4),
        IpAddr::V6(v6) => classify_v6(v6),
    }
}

/// Parse an org-permitted CIDR: it must lie inside a private network
/// (RFC 1918, CGNAT or IPv6 ULA). Host bits are cleared.
pub fn parse_private_cidr(cidr: &str) -> Result<IpNet, EgressError> {
    let invalid = |reason| EgressError::InvalidCidr { cidr: cidr.to_string(), reason };
    let net: IpNet = cidr.trim().parse().map_err(|_| invalid("it is not a CIDR such as 10.20.0.0/16"))?;
    let inside = match net.trunc() {
        IpNet::V4(net) => private_v4().iter().any(|range| range.contains(&net)),
        IpNet::V6(net) => private_v6().contains(&net),
    };
    if !inside {
        return Err(invalid("only RFC 1918, 100.64.0.0/10 and fc00::/7 networks can be opened"));
    }
    Ok(net.trunc())
}

/// How an egress policy treats public internet destinations.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum EgressMode {
    /// Allow public internet destinations by default (web search, docs,
    /// package installs), while blocking cloud metadata, loopback, link-local,
    /// reserved, and unopened private networks.
    Guardrail,
    /// Default-deny: only explicitly declared host rules (and org-opened
    /// private CIDRs) are allowed.
    #[default]
    Allowlist,
}

/// The destinations one sandbox may reach.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct EgressPolicy {
    mode: EgressMode,
    rules: Vec<HostRule>,
    private: Vec<IpNet>,
}

impl EgressPolicy {
    /// Guardrail default: public internet allowed, SSRF/metadata/local/private
    /// destinations refused.
    pub fn guardrail() -> Self {
        Self { mode: EgressMode::Guardrail, rules: Vec::new(), private: Vec::new() }
    }

    /// Guardrail mode with org-permitted private CIDRs opened alongside public
    /// internet access.
    pub fn guardrail_with_private(private: &[String]) -> Result<Self, EgressError> {
        let mut policy = Self::parse(&[], private)?;
        policy.mode = EgressMode::Guardrail;
        Ok(policy)
    }

    /// Strict default-deny: no destination at all.
    pub fn deny_all() -> Self {
        Self::default()
    }

    pub fn new(rules: Vec<HostRule>, private: Vec<IpNet>) -> Result<Self, EgressError> {
        if rules.len() > MAX_RULES {
            return Err(EgressError::TooMany { what: "host rules", max: MAX_RULES });
        }
        if private.len() > MAX_PRIVATE_CIDRS {
            return Err(EgressError::TooMany { what: "private CIDRs", max: MAX_PRIVATE_CIDRS });
        }
        for net in &private {
            parse_private_cidr(&net.to_string())?;
        }
        let mut rules = rules;
        rules.sort_by_key(ToString::to_string);
        rules.dedup();
        Ok(Self { mode: EgressMode::Allowlist, rules, private })
    }

    /// Build a strict allowlist policy from rule strings and CIDR strings.
    pub fn parse(rules: &[String], private: &[String]) -> Result<Self, EgressError> {
        let rules = rules.iter().map(|rule| HostRule::parse(rule)).collect::<Result<Vec<_>, _>>()?;
        let private = private.iter().map(|cidr| parse_private_cidr(cidr)).collect::<Result<Vec<_>, _>>()?;
        Self::new(rules, private)
    }

    pub fn mode(&self) -> EgressMode {
        self.mode
    }

    pub fn rules(&self) -> &[HostRule] {
        &self.rules
    }

    pub fn private_networks(&self) -> &[IpNet] {
        &self.private
    }

    /// The first check: is `host` (a name, or an IP literal, with or without
    /// IPv6 brackets) allowed on `port`?
    pub fn check_destination(&self, host: &str, port: u16) -> Result<Destination, Denial> {
        let bare = host.strip_prefix('[').and_then(|rest| rest.strip_suffix(']')).unwrap_or(host);
        if let Ok(ip) = bare.parse::<IpAddr>() {
            if port == 0 {
                return Err(Denial::InvalidHost);
            }
            self.check_address(ip)?;
            return match classify(ip) {
                AddressClass::Private => Ok(Destination::Literal(ip)),
                AddressClass::Public if self.mode == EgressMode::Guardrail => Ok(Destination::Literal(ip)),
                _ => Err(Denial::HostNotDeclared),
            };
        }
        if port == 0 {
            return Err(Denial::InvalidHost);
        }
        let name = normalize_hostname(bare).ok_or(Denial::InvalidHost)?;
        if self.mode == EgressMode::Guardrail {
            // Resolution is checked too (`check_addresses`); these names are
            // refused before any lookup so the reason is the right one.
            if name == "localhost" || name.ends_with(".localhost") || name == "metadata.google.internal" || name == "metadata.goog" {
                return Err(Denial::LocalAddress);
            }
            return Ok(Destination::Name(name));
        }
        let mut named = false;
        for rule in &self.rules {
            if rule.name_matches(&name) {
                if rule.port == port {
                    return Ok(Destination::Name(name));
                }
                named = true;
            }
        }
        Err(if named { Denial::PortNotDeclared } else { Denial::HostNotDeclared })
    }

    /// One resolved address.
    pub fn check_address(&self, ip: IpAddr) -> Result<(), Denial> {
        match classify(ip) {
            AddressClass::Public => Ok(()),
            AddressClass::Metadata => Err(Denial::MetadataAddress),
            AddressClass::Local => Err(Denial::LocalAddress),
            AddressClass::Reserved => Err(Denial::ReservedAddress),
            AddressClass::Private => {
                let effective = effective_address(ip);
                if self.private.iter().any(|net| net.contains(&effective)) {
                    Ok(())
                } else {
                    Err(Denial::PrivateAddress)
                }
            }
        }
    }

    /// The second check: every address a name resolved to. One refused
    /// address refuses them all, so a resolver cannot slip an internal
    /// address in beside a public one.
    pub fn check_addresses(&self, addresses: &[IpAddr]) -> Result<(), Denial> {
        if addresses.is_empty() {
            return Err(Denial::NoAddress);
        }
        addresses.iter().try_for_each(|ip| self.check_address(*ip))
    }
}

#[cfg(test)]
#[path = "egress_tests.rs"]
mod tests;
