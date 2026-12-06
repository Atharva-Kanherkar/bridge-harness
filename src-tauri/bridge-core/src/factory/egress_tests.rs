use super::*;

fn ip(text: &str) -> IpAddr {
    text.parse().unwrap()
}

fn policy(rules: &[&str], private: &[&str]) -> EgressPolicy {
    EgressPolicy::parse(
        &rules.iter().map(ToString::to_string).collect::<Vec<_>>(),
        &private.iter().map(ToString::to_string).collect::<Vec<_>>(),
    )
    .unwrap()
}

#[test]
fn host_rules_parse_names_wildcards_and_ports() {
    assert_eq!(HostRule::parse("registry.npmjs.org").unwrap().to_string(), "registry.npmjs.org:443");
    assert_eq!(HostRule::parse(" Registry.NPMJS.org. ").unwrap().to_string(), "registry.npmjs.org:443");
    assert_eq!(HostRule::parse("*.githubusercontent.com").unwrap().to_string(), "*.githubusercontent.com:443");
    assert_eq!(HostRule::parse("proxy.golang.org:8443").unwrap().port(), 8443);
    for bad in [
        "",
        "*",
        "*.",
        "*.com.*",
        "a.*.com",
        "localhost",
        "10.0.0.1",
        "::1",
        "[::1]:443",
        "127.1",
        "example.com:0",
        "example.com:65536",
        "example.com:x",
        "-bad.example.com",
        "bad-.example.com",
        "under_score.example.com",
        "exa mple.com",
        "bücher.example",
        "a..b.com",
    ] {
        let error = HostRule::parse(bad).unwrap_err();
        assert_eq!(error.code(), "invalid_egress_rule", "{bad}");
    }
    let long_label = format!("{}.com", "a".repeat(64));
    assert!(HostRule::parse(&long_label).is_err());
    assert!(HostRule::parse(&format!("{}.com", "a".repeat(63))).is_ok(), "63 is the longest label");
    let longest_host = format!("{}com", "abcdefghi.".repeat(25));
    assert_eq!(longest_host.len(), 253);
    assert!(HostRule::parse(&longest_host).is_ok(), "253 is the longest host");
    let long_host = format!("{}com", "abcdefghi.".repeat(26));
    assert!(long_host.len() > 253);
    assert!(HostRule::parse(&long_host).is_err());
}

#[test]
fn a_wildcard_matches_subdomains_but_never_the_apex() {
    let policy = policy(&["*.example.com"], &[]);
    assert_eq!(policy.check_destination("a.example.com", 443), Ok(Destination::Name("a.example.com".into())));
    assert_eq!(policy.check_destination("A.B.Example.COM.", 443), Ok(Destination::Name("a.b.example.com".into())));
    assert_eq!(policy.check_destination("example.com", 443), Err(Denial::HostNotDeclared));
    assert_eq!(policy.check_destination("evilexample.com", 443), Err(Denial::HostNotDeclared));
    assert_eq!(policy.check_destination("example.com.evil.net", 443), Err(Denial::HostNotDeclared));
}

#[test]
fn names_need_a_declared_port_and_a_valid_shape() {
    let policy = policy(&["registry.npmjs.org", "proxy.golang.org:8443"], &[]);
    assert!(policy.check_destination("registry.npmjs.org", 443).is_ok());
    assert_eq!(policy.check_destination("registry.npmjs.org", 80), Err(Denial::PortNotDeclared));
    assert_eq!(policy.check_destination("proxy.golang.org", 443), Err(Denial::PortNotDeclared));
    assert!(policy.check_destination("proxy.golang.org", 8443).is_ok());
    assert_eq!(policy.check_destination("pypi.org", 443), Err(Denial::HostNotDeclared));
    assert_eq!(policy.check_destination("registry.npmjs.org", 0), Err(Denial::InvalidHost));
    for bad in ["", "exa mple.com", "a..b", "127.1", "x_y.com", "bücher.example"] {
        assert_eq!(policy.check_destination(bad, 443), Err(Denial::InvalidHost), "{bad}");
    }
    assert_eq!(EgressPolicy::deny_all().check_destination("registry.npmjs.org", 443), Err(Denial::HostNotDeclared));
}

#[test]
fn metadata_loopback_link_local_and_reserved_space_are_always_refused() {
    let open = policy(&["example.com"], &["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "fc00::/7"]);
    let cases = [
        ("169.254.169.254", Denial::MetadataAddress),
        ("169.254.170.2", Denial::MetadataAddress),
        ("169.254.0.1", Denial::MetadataAddress),
        ("100.100.100.200", Denial::MetadataAddress),
        ("192.0.0.192", Denial::MetadataAddress),
        ("fd00:ec2::254", Denial::MetadataAddress),
        ("::ffff:169.254.169.254", Denial::MetadataAddress),
        ("64:ff9b::a9fe:a9fe", Denial::MetadataAddress),
        ("2002:a9fe:a9fe::1", Denial::MetadataAddress),
        ("127.0.0.1", Denial::LocalAddress),
        ("127.255.255.254", Denial::LocalAddress),
        ("0.0.0.0", Denial::LocalAddress),
        ("0.1.2.3", Denial::LocalAddress),
        ("::1", Denial::LocalAddress),
        ("::", Denial::LocalAddress),
        ("fe80::1", Denial::LocalAddress),
        ("::ffff:127.0.0.1", Denial::LocalAddress),
        ("::127.0.0.1", Denial::LocalAddress),
        ("224.0.0.1", Denial::ReservedAddress),
        ("239.255.255.250", Denial::ReservedAddress),
        ("255.255.255.255", Denial::ReservedAddress),
        ("240.0.0.1", Denial::ReservedAddress),
        ("192.0.2.1", Denial::ReservedAddress),
        ("198.51.100.7", Denial::ReservedAddress),
        ("203.0.113.9", Denial::ReservedAddress),
        ("198.18.0.1", Denial::ReservedAddress),
        ("ff02::1", Denial::ReservedAddress),
        ("2001:db8::1", Denial::ReservedAddress),
        ("2001:0:4136:e378:8000:63bf:3fff:fdd2", Denial::ReservedAddress),
        ("fec0::1", Denial::ReservedAddress),
        ("100::1", Denial::ReservedAddress),
        ("4000::1", Denial::ReservedAddress),
    ];
    for (address, denial) in cases {
        assert_eq!(open.check_address(ip(address)), Err(denial), "{address}");
        assert_eq!(open.check_destination(address, 443), Err(denial), "{address} as a literal");
    }
}

#[test]
fn an_org_cidr_never_opens_metadata() {
    // The parse refuses link-local outright...
    assert_eq!(parse_private_cidr("169.254.0.0/16").unwrap_err().code(), "invalid_cidr");
    // ...and a CGNAT grant still leaves Alibaba's metadata address closed.
    let cgnat = policy(&[], &["100.64.0.0/10"]);
    assert_eq!(cgnat.check_address(ip("100.100.100.200")), Err(Denial::MetadataAddress));
    assert_eq!(cgnat.check_address(ip("100.100.100.201")), Ok(()));
}

#[test]
fn private_networks_are_closed_until_an_org_cidr_opens_them() {
    let closed = policy(&["example.com"], &[]);
    for address in ["10.0.0.5", "172.16.0.1", "172.31.255.255", "192.168.1.1", "100.64.0.1", "fd12:3456::1", "::ffff:10.0.0.5", "64:ff9b::a00:5", "2002:a00:5::1"] {
        assert_eq!(closed.check_address(ip(address)), Err(Denial::PrivateAddress), "{address}");
    }
    // Just outside the private ranges is public.
    for address in ["172.15.255.255", "172.32.0.0", "100.63.255.255", "100.128.0.0", "11.0.0.1", "1.1.1.1", "169.1.2.3", "168.254.0.1", "8.254.1.1", "2606:4700::1111"] {
        assert_eq!(closed.check_address(ip(address)), Ok(()), "{address}");
    }
    let staging = policy(&["example.com"], &["10.20.0.0/16"]);
    assert_eq!(staging.private_networks().iter().map(ToString::to_string).collect::<Vec<_>>(), ["10.20.0.0/16"]);
    assert_eq!(staging.check_address(ip("10.20.3.4")), Ok(()));
    assert_eq!(staging.check_address(ip("::ffff:10.20.3.4")), Ok(()));
    assert_eq!(staging.check_address(ip("10.21.0.1")), Err(Denial::PrivateAddress));
    assert_eq!(staging.check_destination("10.20.3.4", 8080), Ok(Destination::Literal(ip("10.20.3.4"))));
    assert_eq!(staging.check_destination("10.20.3.4", 0), Err(Denial::InvalidHost));
    assert_eq!(staging.check_destination("10.21.0.1", 443), Err(Denial::PrivateAddress));
    let ula = policy(&[], &["fd12::/16"]);
    assert_eq!(ula.check_destination("[fd12::7]", 443), Ok(Destination::Literal(ip("fd12::7"))));
}

#[test]
fn a_public_ip_literal_is_not_a_declared_host() {
    let policy = policy(&["example.com"], &["10.0.0.0/8"]);
    assert_eq!(policy.check_destination("93.184.215.14", 443), Err(Denial::HostNotDeclared));
    assert_eq!(policy.check_destination("[2606:4700::1111]", 443), Err(Denial::HostNotDeclared));
}

#[test]
fn one_refused_address_refuses_the_whole_answer() {
    let policy = policy(&["example.com"], &[]);
    assert_eq!(policy.check_addresses(&[ip("93.184.215.14"), ip("2606:4700::1111")]), Ok(()));
    assert_eq!(policy.check_addresses(&[ip("93.184.215.14"), ip("10.0.0.5")]), Err(Denial::PrivateAddress));
    assert_eq!(policy.check_addresses(&[ip("169.254.169.254"), ip("93.184.215.14")]), Err(Denial::MetadataAddress));
    assert_eq!(policy.check_addresses(&[]), Err(Denial::NoAddress));
}

#[test]
fn org_cidrs_must_be_private_and_are_normalized() {
    assert_eq!(parse_private_cidr("10.20.3.4/16").unwrap().to_string(), "10.20.0.0/16");
    assert_eq!(parse_private_cidr("fd00::/8").unwrap().to_string(), "fd00::/8");
    for bad in ["8.8.8.0/24", "0.0.0.0/0", "10.0.0.0/7", "172.0.0.0/8", "::/0", "fe80::/10", "127.0.0.0/8", "10.0.0.1", "nonsense", "::ffff:10.0.0.0/104"] {
        assert_eq!(parse_private_cidr(bad).unwrap_err().code(), "invalid_cidr", "{bad}");
    }
}

#[test]
fn a_policy_is_bounded_and_deduplicated() {
    let rules: Vec<String> = (0..=MAX_RULES).map(|i| format!("h{i}.example.com")).collect();
    assert_eq!(EgressPolicy::parse(&rules, &[]).unwrap_err().code(), "too_many_egress_rules");
    let twice = policy(&["example.com", "EXAMPLE.com", "example.com:443"], &[]);
    assert_eq!(twice.rules().len(), 1);
}

#[test]
fn every_denial_has_a_distinct_stable_code() {
    let all = [
        Denial::HostNotDeclared,
        Denial::PortNotDeclared,
        Denial::InvalidHost,
        Denial::MetadataAddress,
        Denial::PrivateAddress,
        Denial::LocalAddress,
        Denial::ReservedAddress,
        Denial::NoAddress,
    ];
    let codes: std::collections::BTreeSet<_> = all.iter().map(|denial| denial.code()).collect();
    assert_eq!(codes.len(), all.len());
    assert_eq!(Denial::MetadataAddress.to_string(), "metadata_address");
}

#[test]
fn embedded_ipv4_is_extracted_byte_for_byte() {
    for (v6, v4) in [
        ("::ffff:1.2.3.4", "1.2.3.4"),
        ("::1.2.3.4", "1.2.3.4"),
        ("64:ff9b::1.2.3.4", "1.2.3.4"),
        ("2002:102:304::1", "1.2.3.4"),
        ("::ffff:203.0.113.77", "203.0.113.77"),
        ("2002:cb00:714d::", "203.0.113.77"),
    ] {
        assert_eq!(effective_address(ip(v6)), ip(v4), "{v6}");
    }
    for unchanged in ["::", "::1", "2001:db8::1", "2001:db8::ffff:102:304", "64:ff9b:1::102:304", "::fffe:102:304"] {
        assert_eq!(effective_address(ip(unchanged)), ip(unchanged), "{unchanged}");
    }
    // Exact single-address metadata endpoints, reached through an embedding.
    let open = policy(&[], &["100.64.0.0/10"]);
    assert_eq!(open.check_address(ip("::ffff:100.100.100.200")), Err(Denial::MetadataAddress));
    assert_eq!(open.check_address(ip("::ffff:100.100.100.201")), Ok(()));
}

#[test]
fn guardrail_mode_allows_public_internet_and_blocks_ssrf_targets() {
    let g = EgressPolicy::guardrail();
    assert_eq!(g.mode(), EgressMode::Guardrail);
    // Web search, docs, package registries, and public IPs work by default.
    assert_eq!(g.check_destination("docs.rs", 443), Ok(Destination::Name("docs.rs".into())));
    assert_eq!(g.check_destination("registry.npmjs.org", 443), Ok(Destination::Name("registry.npmjs.org".into())));
    assert_eq!(g.check_destination("1.1.1.1", 443), Ok(Destination::Literal(ip("1.1.1.1"))));
    // Loopback, metadata, and private networks stay blocked.
    assert_eq!(g.check_destination("localhost", 8080), Err(Denial::LocalAddress));
    assert_eq!(g.check_destination("foo.localhost", 80), Err(Denial::LocalAddress));
    assert_eq!(g.check_destination("metadata.google.internal", 80), Err(Denial::LocalAddress));
    assert_eq!(g.check_destination("169.254.169.254", 80), Err(Denial::MetadataAddress));
    assert_eq!(g.check_destination("127.0.0.1", 8080), Err(Denial::LocalAddress));
    assert_eq!(g.check_destination("10.0.0.5", 443), Err(Denial::PrivateAddress));
    assert_eq!(g.check_addresses(&[ip("1.1.1.1"), ip("169.254.169.254")]), Err(Denial::MetadataAddress));

    let with_staging = EgressPolicy::guardrail_with_private(&["10.20.0.0/16".into()]).unwrap();
    assert_eq!(with_staging.check_destination("10.20.1.5", 443), Ok(Destination::Literal(ip("10.20.1.5"))));
    assert_eq!(with_staging.check_destination("10.21.1.5", 443), Err(Denial::PrivateAddress));
    assert_eq!(with_staging.check_destination("169.254.169.254", 80), Err(Denial::MetadataAddress));
}
