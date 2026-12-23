//! The certificates and VM settings behind a closed sandbox's downloads.
//!
//! A closed sandbox sends its HTTPS through the egress proxy. For the package
//! registries the proxy ends the TLS connection itself, so it can hold every
//! request to `agent_gateway`'s rules. It signs with an authority made for
//! that one sandbox: the key never leaves this process, and nothing but that
//! VM is told to trust it.

use std::collections::HashMap;
use std::net::SocketAddrV4;
use std::sync::{Arc, Mutex, PoisonError};

use rcgen::{BasicConstraints, CertificateParams, DnType, ExtendedKeyUsagePurpose, IsCa, Issuer, KeyPair, KeyUsagePurpose};
use rustls::pki_types::{PrivateKeyDer, PrivatePkcs8KeyDer};
use rustls::ServerConfig;

use super::agent_gateway::Registry;

#[derive(Debug, thiserror::Error)]
#[error("Bridge could not make a sandbox's download certificate: {0}")]
pub struct CertificateError(String);

impl From<rcgen::Error> for CertificateError {
    fn from(error: rcgen::Error) -> Self {
        Self(error.to_string())
    }
}

/// One sandbox's package downloads.
pub struct PackageDoor {
    /// Go module hosts the person approved for this repository.
    pub go_hosts: Vec<String>,
    /// Stands in for every registry in tests; `None` is the real ones.
    pub upstream: Option<String>,
    issuer: Issuer<'static, KeyPair>,
    authority: String,
    /// Made on first use, then kept: a big install opens hundreds of tunnels.
    configs: Mutex<HashMap<Registry, Arc<ServerConfig>>>,
}

impl PackageDoor {
    pub fn new(go_hosts: Vec<String>) -> Result<Self, CertificateError> {
        let key = KeyPair::generate()?;
        let mut params = CertificateParams::default();
        params.distinguished_name.push(DnType::CommonName, "Bridge sandbox downloads");
        params.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
        params.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
        let authority = params.self_signed(&key)?.pem();
        Ok(Self { go_hosts, upstream: None, issuer: Issuer::new(params, key), authority, configs: Mutex::default() })
    }

    /// The certificate the VM must trust, in PEM.
    pub fn authority(&self) -> &str {
        &self.authority
    }

    /// The TLS settings that answer as `registry`.
    pub fn server_config(&self, registry: Registry) -> Result<Arc<ServerConfig>, CertificateError> {
        let mut configs = self.configs.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(config) = configs.get(&registry) {
            return Ok(config.clone());
        }
        let key = KeyPair::generate()?;
        let mut params = CertificateParams::new(vec![registry.host().to_string()])?;
        params.distinguished_name.push(DnType::CommonName, registry.host());
        params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
        params.use_authority_key_identifier_extension = true;
        let certificate = params.signed_by(&key, &self.issuer)?;
        let tls = |error: rustls::Error| CertificateError(error.to_string());
        let mut config = ServerConfig::builder_with_provider(Arc::new(rustls::crypto::aws_lc_rs::default_provider()))
            .with_safe_default_protocol_versions()
            .map_err(tls)?
            .with_no_client_auth()
            .with_single_cert(vec![certificate.der().clone()], PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key.serialize_der())))
            .map_err(tls)?;
        config.alpn_protocols = vec![b"http/1.1".to_vec()];
        let config = Arc::new(config);
        configs.insert(registry, config.clone());
        Ok(config)
    }
}

/// The shell script, run once as root in a closed VM, that sends its HTTPS
/// through the door at `door`. Login shells read the settings, so the agent
/// and everything it starts get them. The repository is not touched.
///
/// `sandbox_id` and `pass` go into a URL and a script: both must be plain
/// letters, digits and `-`, as Bridge makes them.
pub fn vm_setup_script(door: SocketAddrV4, sandbox_id: &str, pass: &str, authority: &str) -> Option<String> {
    let plain = |text: &str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
    if !plain(sandbox_id) || !plain(pass) {
        return None;
    }
    let proxy = format!("http://{sandbox_id}:{pass}@{door}");
    let direct = format!("localhost,127.0.0.1,::1,{}", door.ip());
    Some(format!(
        r#"set -e
cert=/usr/local/share/ca-certificates/bridge-downloads.crt
bundle=/etc/ssl/certs/ca-certificates.crt
mkdir -p "$(dirname "$cert")" "$(dirname "$bundle")" /etc/profile.d
cat > "$cert" <<'PEM'
{authority}
PEM
cat "$cert" >> "$bundle"
cat > /etc/profile.d/bridge-downloads.sh <<ENV
export HTTPS_PROXY='{proxy}' https_proxy='{proxy}'
export NO_PROXY='{direct}' no_proxy='{direct}'
export SSL_CERT_FILE=$bundle CURL_CA_BUNDLE=$bundle REQUESTS_CA_BUNDLE=$bundle CARGO_HTTP_CAINFO=$bundle
export NODE_EXTRA_CA_CERTS=$cert
export NPM_CONFIG_AUDIT=false NPM_CONFIG_FUND=false NPM_CONFIG_UPDATE_NOTIFIER=false
ENV
"#
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_sandbox_gets_its_own_authority_and_reuses_its_certificates() {
        let (one, two) = (PackageDoor::new(Vec::new()).unwrap(), PackageDoor::new(Vec::new()).unwrap());
        assert_ne!(one.authority(), two.authority());
        assert!(!one.authority().contains("PRIVATE"), "the VM never sees the key");
        let first = one.server_config(Registry::Npm).unwrap();
        assert!(Arc::ptr_eq(&first, &one.server_config(Registry::Npm).unwrap()));
        assert!(!Arc::ptr_eq(&first, &one.server_config(Registry::Pypi).unwrap()));
    }

    #[test]
    fn the_setup_script_takes_only_plain_credentials() {
        let door = "172.16.0.5:9000".parse().unwrap();
        let script = vm_setup_script(door, "fx-1", "abc123", "CERT").unwrap();
        assert!(script.contains("HTTPS_PROXY='http://fx-1:abc123@172.16.0.5:9000'"));
        assert!(script.contains("NO_PROXY='localhost,127.0.0.1,::1,172.16.0.5'"));
        for bad in ["", "a'b", "a$b", "a@b", "a b", "a\nb"] {
            assert_eq!(vm_setup_script(door, bad, "abc", "CERT"), None, "{bad:?}");
            assert_eq!(vm_setup_script(door, "fx-1", bad, "CERT"), None, "{bad:?}");
        }
    }
}
