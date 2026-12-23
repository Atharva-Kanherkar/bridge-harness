use serde_json::json;

use super::*;

const BASE: &str = "http://10.0.0.1:9000/pkg/sbx-1/pass";

fn check(body: Value) -> Result<CheckedModelRequest, DoorRefusal> {
    check_model_request(&serde_json::to_vec(&body).unwrap())
}

fn sent(checked: &CheckedModelRequest) -> Value {
    serde_json::from_slice(&checked.body).unwrap()
}

fn package(rest: &str) -> Result<PackageCall, DoorRefusal> {
    package_call("GET", rest, BASE, &PackageHosts::default())
}

fn archive(url: &str) -> Result<PackageCall, DoorRefusal> {
    Ok(PackageCall::Archive { url: url.into() })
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

#[test]
fn packages_resolve_to_their_registry_and_links_come_back_here() {
    let npm = |url: &str| Ok(PackageCall::Index { url: url.into(), from: "https://registry.npmjs.org".into(), to: format!("{BASE}/npm") });
    assert_eq!(package("npm/ms"), npm("https://registry.npmjs.org/ms"));
    assert_eq!(package("npm/@types/node"), npm("https://registry.npmjs.org/@types%2fnode"));
    assert_eq!(package("npm/@types%2fnode"), npm("https://registry.npmjs.org/@types%2fnode"));
    assert_eq!(package("npm/ms/-/ms-2.1.3.tgz"), archive("https://registry.npmjs.org/ms/-/ms-2.1.3.tgz"));
    assert_eq!(package("npm/@types/node/-/node-1.0.0.tgz"), archive("https://registry.npmjs.org/@types/node/-/node-1.0.0.tgz"));
    assert_eq!(
        package("pypi/simple/requests/"),
        Ok(PackageCall::Index { url: "https://pypi.org/simple/requests/".into(), from: "https://files.pythonhosted.org".into(), to: format!("{BASE}/pypi-files") })
    );
    assert_eq!(package("pypi-files/packages/ab/cd/ef01/a-1.0-py3-none-any.whl"), archive("https://files.pythonhosted.org/packages/ab/cd/ef01/a-1.0-py3-none-any.whl"));
    assert_eq!(package("crates/se/rd/serde"), archive("https://index.crates.io/se/rd/serde"));
    assert_eq!(package("crates/1/a"), archive("https://index.crates.io/1/a"));
    assert_eq!(package("crates-files/serde/1.0.0/download"), archive("https://static.crates.io/crates/serde/1.0.0/download"));
    assert_eq!(package("crates/config.json"), Ok(PackageCall::Inline { body: format!("{{\"dl\":\"{BASE}/crates-files\"}}") }));
}

#[test]
fn uploads_and_every_other_path_are_refused() {
    for method in ["PUT", "POST", "DELETE", "PATCH"] {
        assert_eq!(package_call(method, "npm/ms", BASE, &PackageHosts::default()), Err(DoorRefusal::PackageWrite));
    }
    for rest in [
        "npm",
        "npm/",
        "npm/..",
        "npm/../x",
        "npm/ms/../../x",
        "npm/ms?write=true",
        "npm/a%2f..%2fb",
        "npm/@scope",
        "npm/@../x",
        "npm/-/v1/search",
        "npm/-/npm/v1/security/audits",
        "npm/ms/-/ms.zip",
        "npm/a@evil.example/b",
        "pypi/pypi/requests/json",
        "pypi/legacy/",
        "pypi-files/packages/../../x",
        "pypi-files/other/a/b",
        "crates/api/v1/crates/new",
        "crates/me",
        "crates-files/serde/1.0.0/upload",
        "go/github.com/a/b",
        "go/github.com/a/b/@v/../../x",
        "go/github.com/a/b/@v/v1.0.0.exe",
        "go/github.com/../x/@v/list",
        "go/sumdb/other.example/latest",
        "go/sumdb/sum.golang.org/tile/../../x",
        "go/sumdb/sum.golang.org/lookup/github.com/a/b",
        "https://example.com/x",
    ] {
        assert_eq!(package(rest), Err(DoorRefusal::PackagePath), "{rest}");
    }
}

#[test]
fn go_modules_download_from_known_hosts_only() {
    for path in ["github.com/pkg/errors/@v/list", "github.com/!burnt!sushi/toml/@latest", "golang.org/x/text/@v/v0.14.0.mod", "github.com/a/b/@v/v2.0.0+incompatible.zip"] {
        assert_eq!(package(&format!("go/{path}")), archive(&format!("https://proxy.golang.org/{path}")));
    }
    for path in ["lookup/github.com/pkg/errors@v0.9.1", "latest", "tile/8/0/x001/234.p/56", "tile/8/data/001"] {
        assert_eq!(package(&format!("go/sumdb/sum.golang.org/{path}")), archive(&format!("https://sum.golang.org/{path}")));
    }
    assert_eq!(package("go/sumdb/sum.golang.org/supported"), Ok(PackageCall::Inline { body: String::new() }));

    // Google's servers would contact this host, secret and all.
    let attacker = || Err(DoorRefusal::GoHost("attacker.example".into()));
    assert_eq!(package("go/attacker.example/secret/@v/list"), attacker());
    assert_eq!(package("go/attacker.example/secret/@latest"), attacker());
    assert_eq!(package("go/sumdb/sum.golang.org/lookup/attacker.example/secret@v1.0.0"), attacker());
    assert_eq!(package("go/github.com.attacker.example/x/@v/list"), Err(DoorRefusal::GoHost("github.com.attacker.example".into())));

    let approved = PackageHosts { go_hosts: vec!["go.acme.example".into()], ..PackageHosts::default() };
    assert!(package_call("GET", "go/go.acme.example/lib/@v/list", BASE, &approved).is_ok());
}

#[test]
fn the_package_address_carries_the_sandboxs_credentials() {
    assert_eq!(package_credentials("/pkg/sbx-1/pass/npm/ms"), Some(("sbx-1", "pass", "npm/ms")));
    assert_eq!(package_credentials("/pkg/sbx-1/pass"), None);
    assert_eq!(package_credentials("/git/sbx-1/pass/npm"), None);
}
