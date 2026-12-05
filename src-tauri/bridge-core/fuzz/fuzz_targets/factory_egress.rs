//! A sandbox's CONNECT target and the addresses its name resolved to, against
//! a policy built from arbitrary rules and org CIDRs. Nothing panics, and an
//! address in an always-refused range is never allowed, whatever the policy:
//! the cloud metadata service, loopback, link-local, unspecified and
//! multicast, including when carried inside an IPv6 address.
//!
//! Input: newline-separated text, then a 0xFF byte, then address bytes. Text
//! lines are `r:<host rule>`, `c:<cidr>`, `h:<host>` and `p:<port>`; address
//! bytes are a tag (even: IPv4, odd: IPv6) followed by 4 or 16 bytes.
#![no_main]

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use bridge_core::factory::egress::{classify, effective_address, AddressClass, Denial, Destination, EgressPolicy};
use libfuzzer_sys::fuzz_target;

fn addresses(mut bytes: &[u8]) -> Vec<IpAddr> {
    let mut out = Vec::new();
    while let Some((&tag, rest)) = bytes.split_first() {
        let width = if tag % 2 == 0 { 4 } else { 16 };
        let Some(raw) = rest.get(..width) else { break };
        out.push(if width == 4 {
            IpAddr::V4(Ipv4Addr::new(raw[0], raw[1], raw[2], raw[3]))
        } else {
            IpAddr::V6(Ipv6Addr::from(<[u8; 16]>::try_from(raw).unwrap()))
        });
        bytes = &rest[width..];
    }
    out
}

/// An independent oracle for the ranges no policy may open.
fn always_refused(ip: IpAddr) -> bool {
    match effective_address(ip) {
        IpAddr::V4(v4) => {
            let [a, b, ..] = v4.octets();
            a == 0 || a == 127 || (a == 169 && b == 254) || a >= 224 || v4 == Ipv4Addr::new(100, 100, 100, 200)
                || v4 == Ipv4Addr::new(192, 0, 0, 192)
        }
        IpAddr::V6(v6) => {
            v6.is_loopback() || v6.is_unspecified() || v6.is_multicast() || (v6.segments()[0] & 0xffc0) == 0xfe80
                || v6 == "fd00:ec2::254".parse::<Ipv6Addr>().unwrap()
        }
    }
}

/// From a rule's display form, `name:port` or `*.suffix:port`. A wildcard
/// never matches its apex.
fn rule_allows(rule: &str, name: &str, port: u16) -> bool {
    let Some((pattern, rule_port)) = rule.rsplit_once(':') else { return false };
    rule_port.parse::<u16>() == Ok(port)
        && match pattern.strip_prefix('*') {
            Some(suffix) => name.len() > suffix.len() && name.ends_with(suffix),
            None => name == pattern,
        }
}

fn check_address(policy: &EgressPolicy, ip: IpAddr) {
    let verdict = policy.check_address(ip);
    if always_refused(ip) {
        assert!(verdict.is_err(), "{ip} is always refused");
    }
    if classify(ip) == AddressClass::Metadata {
        assert_eq!(verdict, Err(Denial::MetadataAddress), "{ip}: metadata wins over any CIDR");
    }
    if verdict.is_ok() {
        let class = classify(ip);
        let effective = effective_address(ip);
        assert!(
            class == AddressClass::Public
                || (class == AddressClass::Private && policy.private_networks().iter().any(|net| net.contains(&effective))),
            "{ip} allowed as {class:?}"
        );
    }
}

fuzz_target!(|data: &[u8]| {
    let split = data.iter().position(|b| *b == 0xff).unwrap_or(data.len());
    let text = String::from_utf8_lossy(&data[..split]);
    let addresses = addresses(data.get(split + 1..).unwrap_or_default());
    let (mut rules, mut cidrs, mut host, mut port) = (Vec::new(), Vec::new(), String::new(), 443u16);
    for line in text.lines() {
        match line.split_at_checked(2) {
            Some(("r:", rule)) => rules.push(rule.to_string()),
            Some(("c:", cidr)) => cidrs.push(cidr.to_string()),
            Some(("h:", name)) => host = name.to_string(),
            Some(("p:", number)) => port = number.parse().unwrap_or(0),
            _ => {}
        }
    }
    let policy = EgressPolicy::parse(&rules, &cidrs).unwrap_or_else(|_| EgressPolicy::deny_all());
    for ip in &addresses {
        check_address(&policy, *ip);
    }
    let all = policy.check_addresses(&addresses);
    if all.is_ok() {
        assert!(!addresses.is_empty());
        assert!(addresses.iter().all(|ip| policy.check_address(*ip).is_ok()), "one refused address refuses them all");
    }
    match policy.check_destination(&host, port) {
        Ok(Destination::Literal(ip)) => {
            assert!(!always_refused(ip));
            assert_eq!(classify(ip), AddressClass::Private, "a public literal is never declared");
            assert!(policy.check_address(ip).is_ok());
        }
        Ok(Destination::Name(name)) => {
            assert_ne!(port, 0);
            assert!(policy.rules().iter().any(|rule| rule_allows(&rule.to_string(), &name, port)), "{name}:{port}");
            assert!(name.parse::<IpAddr>().is_err());
        }
        Err(_) => {}
    }
    // With no rules and no CIDRs nothing is reachable.
    assert!(EgressPolicy::deny_all().check_destination(&host, port).is_err());
});
