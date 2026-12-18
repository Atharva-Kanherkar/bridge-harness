use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use ipnet::{IpNet, Ipv4Net, Ipv6Net};

pub const DEFAULT_PORT: u16 = 443;
pub const MAX_RULES: usize = 64;
pub const MAX_PRIVATE_CIDRS: usize = 32;
const MAX_HOST_CHARS: usize = 253;
const MAX_LABEL_CHARS: usize = 63;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Denial {
    HostNotDeclared,
    PortNotDeclared,
    InvalidHost,
    MetadataAddress,
    PrivateAddress,
    LocalAddress,
    ReservedAddress,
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
    Subdomains(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct HostRule {
    pattern: HostPattern,
    port: u16,
}

impl HostRule {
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Destination {
    Name(String),
    Literal(IpAddr),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AddressClass {
    Public,
    Metadata,
    Private,
    Local,
    Reserved,
}

pub fn effective_address(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V4(_) => ip,
        IpAddr::V6(v6) => embedded_v4(v6).map_or(ip, IpAddr::V4),
    }
}

fn embedded_v4(v6: Ipv6Addr) -> Option<Ipv4Addr> {
    let s = v6.segments();
    let tail = Ipv4Addr::new((s[6] >> 8) as u8, s[6] as u8, (s[7] >> 8) as u8, s[7] as u8);
    if s[..5] == [0, 0, 0, 0, 0] && s[5] == 0xffff {
        return Some(tail);
    }
    if s[..6] == [0, 0, 0, 0, 0, 0] && !(s[6] == 0 && s[7] <= 1) {
        return Some(tail);
    }
    if s[..6] == [0x64, 0xff9b, 0, 0, 0, 0] {
        return Some(tail);
    }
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

fn private_v4() -> [Ipv4Net; 4] {
    [v4(10, 0, 0, 0, 8), v4(172, 16, 0, 0, 12), v4(192, 168, 0, 0, 16), v4(100, 64, 0, 0, 10)]
}

fn private_v6() -> Ipv6Net {
    v6([0xfc00, 0, 0, 0, 0, 0, 0, 0], 7)
}

fn classify_v4(ip: Ipv4Addr) -> AddressClass {
    let o = ip.octets();
    if o[0] == 169 && o[1] == 254
        || o == [100, 100, 100, 200]
        || o == [192, 0, 0, 192]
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
        v4(192, 0, 0, 0, 24),
        v4(192, 0, 2, 0, 24),
        v4(198, 18, 0, 0, 15),
        v4(198, 51, 100, 0, 24),
        v4(203, 0, 113, 0, 24),
        v4(192, 88, 99, 0, 24),
        v4(224, 0, 0, 0, 4),
        v4(240, 0, 0, 0, 4),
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
        v6([0xff00, 0, 0, 0, 0, 0, 0, 0], 8),
        v6([0xfec0, 0, 0, 0, 0, 0, 0, 0], 10),
        v6([0x2001, 0xdb8, 0, 0, 0, 0, 0, 0], 32),
        v6([0x2001, 0, 0, 0, 0, 0, 0, 0], 32),
        v6([0x0100, 0, 0, 0, 0, 0, 0, 0], 64),
        v6([0x64, 0xff9b, 0x1, 0, 0, 0, 0, 0], 48),
    ];
    if reserved.iter().any(|net| net.contains(&ip)) {
        return AddressClass::Reserved;
    }
    if v6([0x2000, 0, 0, 0, 0, 0, 0, 0], 3).contains(&ip) {
        AddressClass::Public
    } else {
        AddressClass::Reserved
    }
}

pub fn classify(ip: IpAddr) -> AddressClass {
    match effective_address(ip) {
        IpAddr::V4(v4) => classify_v4(v4),
        IpAddr::V6(v6) => classify_v6(v6),
    }
}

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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum EgressMode {
    Guardrail,
    #[default]
    Allowlist,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct EgressPolicy {
    mode: EgressMode,
    rules: Vec<HostRule>,
    private: Vec<IpNet>,
}

impl EgressPolicy {
    pub fn guardrail() -> Self {
        Self { mode: EgressMode::Guardrail, rules: Vec::new(), private: Vec::new() }
    }

    pub fn guardrail_with_private(private: &[String]) -> Result<Self, EgressError> {
        let mut policy = Self::parse(&[], private)?;
        policy.mode = EgressMode::Guardrail;
        Ok(policy)
    }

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
