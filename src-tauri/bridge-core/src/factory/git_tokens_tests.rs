use std::collections::HashMap;
use std::process::Command;
use std::sync::{Arc, Mutex};

use ring::signature::{UnparsedPublicKey, RSA_PKCS1_2048_8192_SHA256};

use super::*;

#[test]
fn task_branches_live_under_factory_and_follow_ref_rules() {
    for good in ["factory/run-1/task-a", "factory/x", "factory/a.b/c_d-e"] {
        let branch = TaskBranch::new(good).unwrap();
        assert_eq!(branch.full_ref(), format!("refs/heads/{good}"));
    }
    let long = format!("factory/{}", "a".repeat(200));
    for bad in [
        "main",
        "master",
        "HEAD",
        "factory/",
        "factory",
        "Factory/x",
        "feature/factory/x",
        "factory/a..b",
        "factory/a@{1}",
        "factory//a",
        "factory/a/",
        "factory/a.",
        "factory/a.lock",
        "factory/a.lock/b",
        "factory/.hidden",
        "factory/a b",
        "factory/a~1",
        "factory/a^",
        "factory/a:b",
        "factory/a?",
        "factory/a*",
        "factory/a[",
        "factory/a\\b",
        "factory/a\tb",
        "factory/é",
        long.as_str(),
    ] {
        assert_eq!(TaskBranch::new(bad).unwrap_err().code(), "invalid_branch", "{bad:?}");
    }
}

#[test]
fn repositories_are_owner_slash_name_and_compare_case_insensitively() {
    let repo = RepoSlug::parse("Acme/App").unwrap();
    assert_eq!(repo.to_string(), "Acme/App");
    assert!(repo.same_as("acme", "app"));
    assert!(!repo.same_as("acme", "app2"));
    for bad in ["acme", "acme/app/x", "../app", "acme/app.git", "-acme/app", ""] {
        assert_eq!(RepoSlug::parse(bad).unwrap_err().code(), "invalid_repo", "{bad}");
    }
}

#[test]
fn a_token_never_prints_its_value() {
    let token = EphemeralToken::new("ghs_supersecretvalue".into(), RepoSlug::parse("acme/app").unwrap(), Utc::now());
    let debug = format!("{token:?}");
    assert!(!debug.contains("supersecret"), "{debug}");
    assert!(debug.contains("<redacted>"));
    assert_eq!(token.basic_auth().as_str(), format!("Basic {}", STANDARD.encode("x-access-token:ghs_supersecretvalue")));
}

/// A fresh RSA key from `openssl`, in PKCS#8 and PKCS#1 PEM. Generated per
/// run so no private key is ever committed.
fn generated_keys() -> (String, String) {
    let dir = tempfile::tempdir().unwrap();
    let pkcs8 = dir.path().join("key8.pem");
    let pkcs1 = dir.path().join("key1.pem");
    let status = Command::new("openssl")
        .args(["genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048", "-out"])
        .arg(&pkcs8)
        .status()
        .expect("openssl is needed to generate a test key");
    assert!(status.success());
    // OpenSSL 3 writes PKCS#8 unless told `-traditional`; LibreSSL writes
    // PKCS#1 and does not know the flag.
    let traditional = Command::new("openssl").args(["rsa", "-traditional", "-in"]).arg(&pkcs8).arg("-out").arg(&pkcs1).output().unwrap();
    if !traditional.status.success() {
        assert!(Command::new("openssl").args(["rsa", "-in"]).arg(&pkcs8).arg("-out").arg(&pkcs1).status().unwrap().success());
    }
    let pkcs8 = std::fs::read_to_string(pkcs8).unwrap();
    let pkcs1 = std::fs::read_to_string(pkcs1).unwrap();
    assert!(pkcs8.contains("BEGIN PRIVATE KEY"), "{}", &pkcs8[..40]);
    assert!(pkcs1.contains("BEGIN RSA PRIVATE KEY"), "{}", &pkcs1[..40]);
    (pkcs8, pkcs1)
}

fn minter(pem: &str, api_base: &str) -> GithubAppMinter {
    GithubAppMinter::new(GithubAppConfig {
        app_id: "12345".into(),
        installation_id: 678,
        key_pem: Zeroizing::new(pem.to_string()),
        api_base: api_base.to_string(),
    })
    .unwrap()
}

#[test]
fn keys_load_from_pkcs1_and_pkcs8_and_junk_is_refused() {
    let (pkcs8, pkcs1) = generated_keys();
    assert!(load_rsa_key(&pkcs8).is_ok());
    assert!(load_rsa_key(&pkcs1).is_ok());
    for junk in ["", "not a key", "-----BEGIN RSA PRIVATE KEY-----\n!!!\n-----END RSA PRIVATE KEY-----", "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----"] {
        assert_eq!(load_rsa_key(junk).err().unwrap().code(), "github_app_config");
    }
}

#[test]
fn the_app_jwt_is_rs256_with_the_claims_github_expects_and_verifies() {
    let (_, pkcs1) = generated_keys();
    let minter = minter(&pkcs1, "http://unused");
    let now = DateTime::parse_from_rfc3339("2026-12-05T10:00:00Z").unwrap().with_timezone(&Utc);
    let jwt = minter.app_jwt(now).unwrap();
    let parts: Vec<&str> = jwt.split('.').collect();
    assert_eq!(parts.len(), 3);
    let header: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[0]).unwrap()).unwrap();
    assert_eq!(header, json!({"alg": "RS256", "typ": "JWT"}));
    let claims: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[1]).unwrap()).unwrap();
    assert_eq!(claims["iss"], "12345");
    assert_eq!(claims["iat"], now.timestamp() - 60);
    assert_eq!(claims["exp"], now.timestamp() + 9 * 60);
    let signature = URL_SAFE_NO_PAD.decode(parts[2]).unwrap();
    let public = load_rsa_key(&pkcs1).unwrap().public().as_ref().to_vec();
    UnparsedPublicKey::new(&RSA_PKCS1_2048_8192_SHA256, public)
        .verify(format!("{}.{}", parts[0], parts[1]).as_bytes(), &signature)
        .expect("the signature verifies with the key's public half");
}

#[derive(Debug, Clone)]
struct Seen {
    method: String,
    url: String,
    headers: HashMap<String, String>,
    body: String,
}

/// A fake GitHub API on loopback answering each request with the next
/// canned `(status, body)`.
fn fake_api(responses: Vec<(u16, &'static str)>) -> (String, Arc<Mutex<Vec<Seen>>>) {
    let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let base = format!("http://{}", server.server_addr().to_ip().unwrap());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    std::thread::spawn(move || {
        for (status, body) in responses {
            let Ok(mut request) = server.recv() else { return };
            let mut text = String::new();
            request.as_reader().read_to_string(&mut text).unwrap();
            log.lock().unwrap().push(Seen {
                method: request.method().to_string(),
                url: request.url().to_string(),
                headers: request.headers().iter().map(|h| (h.field.to_string().to_ascii_lowercase(), h.value.to_string())).collect(),
                body: text,
            });
            request.respond(tiny_http::Response::from_string(body).with_status_code(status)).unwrap();
        }
    });
    (base, seen)
}

#[test]
fn minting_asks_for_one_repository_with_contents_write_and_revoking_deletes_it() {
    let (_, pkcs1) = generated_keys();
    let (base, seen) = fake_api(vec![
        (201, r#"{"token":"ghs_minted","expires_at":"2026-12-05T11:00:00Z","repositories":[{"name":"app"}]}"#),
        (204, ""),
    ]);
    let minter = minter(&pkcs1, &base);
    let repo = RepoSlug::parse("acme/app").unwrap();
    let token = minter.mint(&repo).unwrap();
    assert_eq!(token.expose(), "ghs_minted");
    assert_eq!(token.repo, repo);
    assert_eq!(token.expires_at.to_rfc3339(), "2026-12-05T11:00:00+00:00");
    minter.revoke(&token).unwrap();

    let seen = seen.lock().unwrap();
    assert_eq!(seen[0].method, "POST");
    assert_eq!(seen[0].url, "/app/installations/678/access_tokens");
    let bearer = seen[0].headers["authorization"].strip_prefix("Bearer ").unwrap();
    assert_eq!(bearer.split('.').count(), 3);
    assert_eq!(seen[0].headers["x-github-api-version"], "2022-11-28");
    let body: Value = serde_json::from_str(&seen[0].body).unwrap();
    assert_eq!(body, json!({"repositories": ["app"], "permissions": {"contents": "write", "metadata": "read"}}));
    assert_eq!(seen[1].method, "DELETE");
    assert_eq!(seen[1].url, "/installation/token");
    assert_eq!(seen[1].headers["authorization"], "Bearer ghs_minted");
}

#[test]
fn retargeting_a_pull_request_uses_a_pull_requests_only_token_and_revokes_it() {
    let (_, pkcs1) = generated_keys();
    let token = r#"{"token":"ghs_pr","expires_at":"2026-12-05T11:00:00Z"}"#;
    let (base, seen) = fake_api(vec![
        (201, token),
        (200, r#"{"number":12}"#),
        (204, ""),
        (201, token),
        (422, r#"{"message":"Validation Failed"}"#),
        (204, ""),
    ]);
    let minter = minter(&pkcs1, &base);
    let repo = RepoSlug::parse("acme/app").unwrap();
    minter.retarget_pull_request(&repo, 12, "main").unwrap();
    let refused = minter.retarget_pull_request(&repo, 12, "gone").unwrap_err();
    assert_eq!(refused, TokenError::Refused { status: 422, message: "Validation Failed".into() });

    let seen = seen.lock().unwrap();
    let body: Value = serde_json::from_str(&seen[0].body).unwrap();
    assert_eq!(body, json!({"repositories": ["app"], "permissions": {"pull_requests": "write", "metadata": "read"}}));
    assert_eq!((seen[1].method.as_str(), seen[1].url.as_str()), ("PATCH", "/repos/acme/app/pulls/12"));
    assert_eq!(seen[1].headers["authorization"], "Bearer ghs_pr");
    assert_eq!(serde_json::from_str::<Value>(&seen[1].body).unwrap(), json!({"base": "main"}));
    assert_eq!((seen[2].method.as_str(), seen[2].url.as_str()), ("DELETE", "/installation/token"));
    assert_eq!(seen[5].method, "DELETE", "revoked even when GitHub refused the change");
    assert_eq!(seen.len(), 6);
}

#[test]
fn a_refusal_or_a_tokenless_answer_is_an_error_and_an_expired_revoke_is_fine() {
    let (_, pkcs1) = generated_keys();
    let (base, _) = fake_api(vec![
        (403, r#"{"message":"Resource not accessible by integration"}"#),
        (201, r#"{"expires_at":"2026-12-05T11:00:00Z"}"#),
        (401, r#"{"message":"Bad credentials"}"#),
        (500, r#"{"message":"boom"}"#),
    ]);
    let minter = minter(&pkcs1, &base);
    let repo = RepoSlug::parse("acme/app").unwrap();
    let refused = minter.mint(&repo).unwrap_err();
    assert_eq!(refused, TokenError::Refused { status: 403, message: "Resource not accessible by integration".into() });
    assert_eq!(minter.mint(&repo).unwrap_err().code(), "github_bad_response");
    let token = EphemeralToken::new("ghs_old".into(), repo, Utc::now());
    assert!(minter.revoke(&token).is_ok(), "401: already gone");
    assert_eq!(minter.revoke(&token).unwrap_err().code(), "github_token_refused");
}

#[test]
fn configuration_comes_from_the_environment_whole_or_not_at_all() {
    let (_, pkcs1) = generated_keys();
    let dir = tempfile::tempdir().unwrap();
    let key = dir.path().join("app.pem");
    std::fs::write(&key, &pkcs1).unwrap();
    let env = |pairs: Vec<(&'static str, String)>| move |name: &str| pairs.iter().find(|(k, _)| *k == name).map(|(_, v)| v.clone());

    assert!(GithubAppConfig::from_env(env(vec![])).is_none());
    assert!(GithubAppConfig::from_env(env(vec![(APP_ID_ENV, "  ".into())])).is_none());
    let partial = GithubAppConfig::from_env(env(vec![(APP_ID_ENV, "1".into())])).unwrap();
    assert!(matches!(partial, Err(TokenError::Config(ref message)) if message.contains(INSTALLATION_ID_ENV)));
    let bad_id = GithubAppConfig::from_env(env(vec![
        (APP_ID_ENV, "1".into()),
        (INSTALLATION_ID_ENV, "abc".into()),
        (APP_KEY_FILE_ENV, key.display().to_string()),
    ]))
    .unwrap();
    assert!(bad_id.is_err());
    let config = GithubAppConfig::from_env(env(vec![
        (APP_ID_ENV, "Iv1abc".into()),
        (INSTALLATION_ID_ENV, "42".into()),
        (APP_KEY_FILE_ENV, key.display().to_string()),
    ]))
    .unwrap()
    .unwrap();
    assert_eq!(config.installation_id, 42);
    assert_eq!(config.api_base, GITHUB_API);
    assert!(GithubAppMinter::new(config).is_ok());
}

#[test]
fn commit_checks_read_runs_and_statuses_with_a_read_only_token_and_revoke_it() {
    let (_, pkcs1) = generated_keys();
    let token = r#"{"token":"ghs_ci","expires_at":"2026-12-05T11:00:00Z"}"#;
    let runs = r#"{"total_count":2,"check_runs":[{"name":"test","status":"completed","conclusion":"success"},{"name":"lint","status":"in_progress","conclusion":null}]}"#;
    let statuses = r#"{"state":"pending","statuses":[{"context":"ci/legacy","state":"failure"}]}"#;
    let (base, seen) = fake_api(vec![(201, token), (200, runs), (200, statuses), (204, ""), (201, token), (404, r#"{"message":"No commit found"}"#), (204, "")]);
    let minter = minter(&pkcs1, &base);
    let repo = RepoSlug::parse("acme/app").unwrap();
    let sha = "a".repeat(40);
    let checks = minter.commit_checks(&repo, &sha).unwrap();
    assert_eq!(
        checks.runs,
        vec![
            CheckRunState { name: "test".into(), status: "completed".into(), conclusion: Some("success".into()) },
            CheckRunState { name: "lint".into(), status: "in_progress".into(), conclusion: None },
        ]
    );
    assert_eq!(checks.statuses, vec![CommitStatusState { context: "ci/legacy".into(), state: "failure".into() }]);
    assert_eq!(minter.commit_checks(&repo, &sha).unwrap_err().code(), "github_token_refused");

    let seen = seen.lock().unwrap();
    let body: Value = serde_json::from_str(&seen[0].body).unwrap();
    assert_eq!(body["permissions"], json!({"checks": "read", "statuses": "read", "metadata": "read"}));
    assert_eq!(seen[1].url, format!("/repos/acme/app/commits/{sha}/check-runs?per_page=100"));
    assert_eq!(seen[2].url, format!("/repos/acme/app/commits/{sha}/status?per_page=100"));
    assert_eq!((seen[3].method.as_str(), seen[6].method.as_str()), ("DELETE", "DELETE"), "revoked both times");
    assert_eq!(seen.len(), 7);
}
