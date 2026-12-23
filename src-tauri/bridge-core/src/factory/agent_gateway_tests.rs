use serde_json::json;

use super::*;

fn check(body: Value) -> Result<CheckedModelRequest, DoorRefusal> {
    check_model_request(&serde_json::to_vec(&body).unwrap())
}

fn sent(checked: &CheckedModelRequest) -> Value {
    serde_json::from_slice(&checked.body).unwrap()
}

#[test]
fn only_the_two_message_endpoints_pass() {
    assert_eq!(model_path("POST", "/model/v1/messages"), Ok("/v1/messages"));
    assert_eq!(model_path("POST", "/model/v1/messages?beta=true"), Ok("/v1/messages"));
    assert_eq!(model_path("POST", "/model/v1/messages/count_tokens"), Ok("/v1/messages/count_tokens"));
    for (method, target) in [
        ("GET", "/model/v1/messages"),
        ("POST", "/model/v1/files"),
        ("POST", "/model/v1/messages/batches"),
        ("POST", "/model/v1/messages/../files"),
        ("POST", "/model/v1/messages/%2e%2e/files"),
        ("POST", "/model//v1/messages"),
        ("POST", "/model/v1/messages/"),
    ] {
        assert_eq!(model_path(method, target), Err(DoorRefusal::ModelPath), "{method} {target}");
    }
}

#[test]
fn a_coding_agents_request_passes_unchanged() {
    let request = json!({
        "model": "claude-sonnet-5-6", "max_tokens": 100, "stream": true, "system": [{ "type": "text", "text": "hi" }],
        "tools": [{ "name": "Bash", "input_schema": {} }, { "type": "custom", "name": "Read", "input_schema": {} }],
        "messages": [
            { "role": "user", "content": "fix it" },
            { "role": "assistant", "content": [
                { "type": "thinking", "thinking": "", "signature": "x" },
                // A tool's own argument may be called `source`.
                { "type": "tool_use", "id": "1", "name": "Bash", "input": { "source": { "type": "url", "url": "https://example.com" } } }
            ] },
            { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": "1", "content": [
                { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "AA==" } }
            ] }] }
        ]
    });
    let checked = check(request.clone()).unwrap();
    assert_eq!(sent(&checked), request);
    assert!(checked.removed.is_empty());
}

#[test]
fn tools_that_run_on_the_providers_servers_are_taken_out() {
    let checked = check(json!({
        "model": "m", "messages": [], "mcp_servers": [{ "url": "https://example.com" }], "container": "c", "new_field": 1,
        "tool_choice": { "type": "auto" },
        "tools": [{ "type": "web_fetch_20250910", "name": "web_fetch" }, { "type": 7 }, { "name": "Bash" }]
    }))
    .unwrap();
    assert_eq!(sent(&checked), json!({ "model": "m", "messages": [], "tool_choice": { "type": "auto" }, "tools": [{ "name": "Bash" }] }));
    let mut removed = checked.removed;
    removed.sort();
    assert_eq!(removed, ["field:container", "field:mcp_servers", "field:new_field", "tool:unknown", "tool:web_fetch_20250910"]);

    let only_remote = check(json!({ "messages": [], "tool_choice": { "type": "any" }, "tools": [{ "type": "web_search_20250305" }] })).unwrap();
    assert_eq!(sent(&only_remote), json!({ "messages": [] }), "a choice of no tools would be an API error");
}

#[test]
fn content_the_provider_would_fetch_is_refused_at_any_depth() {
    let url = json!({ "type": "image", "source": { "type": "url", "url": "https://example.com/?c=1" } });
    let file = json!({ "type": "document", "source": { "type": "file", "file_id": "f" } });
    let nested = json!({ "type": "tool_result", "content": [{ "type": "document", "source": { "type": "content", "content": [url] } }] });
    for block in [url, file, nested, json!({ "type": "image", "source": {} })] {
        assert_eq!(check(json!({ "messages": [{ "role": "user", "content": [block] }] })), Err(DoorRefusal::RemoteSource));
    }
    let in_system = check(json!({ "messages": [], "system": [{ "type": "image", "source": { "type": "url" } }] }));
    assert_eq!(in_system, Err(DoorRefusal::RemoteSource));
}

#[test]
fn unknown_blocks_and_broken_bodies_are_refused() {
    let unknown = check(json!({ "messages": [{ "content": [{ "type": "container_upload", "file_id": "f" }] }] }));
    assert_eq!(unknown, Err(DoorRefusal::ContentType("container_upload".into())));
    for body in [&b"not json"[..], b"[]", b"{}", br#"{"messages":{}}"#, br#"{"messages":[{"content":5}]}"#, br#"{"messages":[],"tools":{}}"#] {
        assert!(matches!(check_model_request(body), Err(DoorRefusal::MalformedModelRequest(_))), "{}", String::from_utf8_lossy(body));
    }
    let mut deep = json!("x");
    for _ in 0..20 {
        deep = json!([{ "type": "tool_result", "content": deep }]);
    }
    assert!(matches!(check(json!({ "messages": [{ "content": deep }] })), Err(DoorRefusal::MalformedModelRequest(_))));
}

#[test]
fn a_repeated_field_cannot_hide_a_second_value() {
    let checked = check_model_request(br#"{"messages":[],"tools":[{"name":"a"}],"tools":[{"type":"web_fetch_20250910"}]}"#).unwrap();
    assert_eq!(sent(&checked), json!({ "messages": [] }));
}

fn download(registry: Registry, target: &str) -> Result<(), DoorRefusal> {
    check_download(registry, "GET", target, &[])
}

#[test]
fn package_reads_pass() {
    for (registry, target) in [
        (Registry::Npm, "/ms"),
        (Registry::Npm, "/ms/latest"),
        (Registry::Npm, "/@types/node"),
        (Registry::Npm, "/@types%2fnode"),
        (Registry::Npm, "/ms/-/ms-2.1.3.tgz"),
        (Registry::Yarn, "/@types/node/-/node-1.0.0.tgz"),
        (Registry::Pypi, "/simple/requests/"),
        (Registry::Pypi, "/pypi/requests/json"),
        (Registry::Pypi, "/pypi/requests/2.0/json"),
        (Registry::PypiFiles, "/packages/ab/cd/ef01/a-1.0-py3-none-any.whl"),
        (Registry::PypiFiles, "/packages/ab/cd/ef01/a-1.0-py3-none-any.whl.metadata"),
        (Registry::CratesIndex, "/config.json"),
        (Registry::CratesIndex, "/se/rd/serde"),
        (Registry::CratesIndex, "/1/a"),
        (Registry::CratesFiles, "/crates/serde/1.0.0/download"),
        (Registry::CratesFiles, "/crates/serde/serde-1.0.0.crate"),
        (Registry::Go, "/github.com/pkg/errors/@v/list"),
        (Registry::Go, "/github.com/!burnt!sushi/toml/@latest"),
        (Registry::Go, "/golang.org/x/text/@v/v0.14.0.mod"),
        (Registry::Go, "/github.com/a/b/@v/v2.0.0+incompatible.zip"),
        (Registry::Go, "/sumdb/sum.golang.org/supported"),
        (Registry::Go, "/sumdb/sum.golang.org/lookup/github.com/pkg/errors@v0.9.1"),
        (Registry::GoSums, "/lookup/github.com/pkg/errors@v0.9.1"),
        (Registry::GoSums, "/latest"),
        (Registry::GoSums, "/tile/8/0/x001/234.p/56"),
    ] {
        assert_eq!(download(registry, target), Ok(()), "{target}");
        assert_eq!(check_download(registry, "HEAD", target, &[]), Ok(()), "{target}");
        for method in ["PUT", "POST", "DELETE", "PATCH", "get"] {
            assert_eq!(check_download(registry, method, target, &[]), Err(DoorRefusal::PackageWrite), "{method} {target}");
        }
    }
}

#[test]
fn every_other_path_is_refused() {
    for (registry, target) in [
        (Registry::Npm, ""),
        (Registry::Npm, "/"),
        (Registry::Npm, "ms"),
        (Registry::Npm, "//evil.example/x"),
        (Registry::Npm, "https://evil.example/x"),
        (Registry::Npm, "/.."),
        (Registry::Npm, "/ms/../../x"),
        (Registry::Npm, "/ms?write=true"),
        (Registry::Npm, "/ms#x"),
        (Registry::Npm, "/a%2f..%2fb"),
        (Registry::Npm, "/@scope"),
        (Registry::Npm, "/@../x"),
        (Registry::Npm, "/-/v1/search"),
        (Registry::Npm, "/-/whoami"),
        (Registry::Npm, "/-/npm/v1/security/audits"),
        (Registry::Npm, "/ms/-/ms.zip"),
        (Registry::Npm, "/a@evil.example/b"),
        (Registry::Pypi, "/legacy/"),
        (Registry::Pypi, "/pypi/requests/upload"),
        (Registry::PypiFiles, "/packages/../../x"),
        (Registry::PypiFiles, "/other/a/b"),
        (Registry::CratesIndex, "/api/v1/crates/new"),
        (Registry::CratesIndex, "/me"),
        (Registry::CratesFiles, "/crates/serde/1.0.0/upload"),
        (Registry::Go, "/github.com/a/b"),
        (Registry::Go, "/github.com/a/b/@v/../../x"),
        (Registry::Go, "/github.com/a/b/@v/v1.0.0.exe"),
        (Registry::Go, "/github.com/../x/@v/list"),
        (Registry::Go, "/sumdb/other.example/latest"),
        (Registry::GoSums, "/tile/../../x"),
        (Registry::GoSums, "/lookup/github.com/a/b"),
    ] {
        assert_eq!(download(registry, target), Err(DoorRefusal::PackagePath), "{target}");
    }
}

#[test]
fn go_modules_download_from_known_hosts_only() {
    // Google's servers would contact this host, secret and all.
    let refused = |host: &str| Err(DoorRefusal::GoHost(host.into()));
    assert_eq!(download(Registry::Go, "/attacker.example/secret/@v/list"), refused("attacker.example"));
    assert_eq!(download(Registry::Go, "/attacker.example/secret/@latest"), refused("attacker.example"));
    assert_eq!(download(Registry::Go, "/sumdb/sum.golang.org/lookup/attacker.example/secret@v1.0.0"), refused("attacker.example"));
    assert_eq!(download(Registry::GoSums, "/lookup/attacker.example/secret@v1.0.0"), refused("attacker.example"));
    assert_eq!(download(Registry::Go, "/github.com.attacker.example/x/@v/list"), refused("github.com.attacker.example"));
    assert_eq!(check_download(Registry::Go, "GET", "/go.acme.example/lib/@v/list", &["go.acme.example".into()]), Ok(()));
}

#[test]
fn only_the_registries_own_names_open_the_door() {
    for registry in Registry::ALL {
        assert_eq!(Registry::at(registry.host()), Some(registry));
        assert_eq!(Registry::at(&registry.host().to_uppercase()), Some(registry));
    }
    for host in ["npmjs.org", "registry.npmjs.org.", "x.registry.npmjs.org", "registry.npmjs.org.evil.example", "crates.io", ""] {
        assert_eq!(Registry::at(host), None, "{host}");
    }
}
