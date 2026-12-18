use crate::{
    adapters::ShutdownReason,
    agent::NormalizedEvent,
    backend_binding::{BackendCandidate, BackendError, BackendKind, BackendResolver},
    model::CapabilityTier,
    verified_catalog::{Catalog, IntegrationConfig, VerifiedEntry},
};
use bridge_protocol::messages::{AgentId, BackendId};
use serde::Serialize;
use serde_json::{json, Value};
use std::{collections::BTreeMap, sync::Arc};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IntegrationError {
    Transport { reason: String },
    InterruptUnsupported { backend: String },
    ResumeUnsupported { backend: String },
    CapabilityDrift {
        agent: String,
        undeclared: Vec<String>,
    },
    UnknownExtensionMethod { backend: String, method: String },
    BackendShapeMismatch { expected: String, found: String },
    RuntimeDied { reason: String },
    NoIntegration { agent: String, backend: String },
    DuplicateIntegration { backend: String },
}

impl IntegrationError {
    pub const fn code(&self) -> &'static str {
        match self {
            Self::Transport { .. } => "integration_transport_failed",
            Self::InterruptUnsupported { .. } => "interrupt_unsupported",
            Self::ResumeUnsupported { .. } => "resume_unsupported",
            Self::CapabilityDrift { .. } => "capability_drift",
            Self::UnknownExtensionMethod { .. } => "unknown_extension_method",
            Self::BackendShapeMismatch { .. } => "backend_shape_mismatch",
            Self::RuntimeDied { .. } => "runtime_died",
            Self::NoIntegration { .. } => "no_integration",
            Self::DuplicateIntegration { .. } => "duplicate_integration",
        }
    }
}

impl std::fmt::Display for IntegrationError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Transport { reason } => {
                write!(formatter, "integration transport failed: {reason}")
            }
            Self::InterruptUnsupported { backend } => write!(
                formatter,
                "{backend} cannot interrupt a turn in flight; the turn is still running"
            ),
            Self::ResumeUnsupported { backend } => {
                write!(formatter, "{backend} has no native resume")
            }
            Self::CapabilityDrift { agent, undeclared } => write!(
                formatter,
                "{agent} advertises {} which its verified profile does not list",
                undeclared.join(", ")
            ),
            Self::UnknownExtensionMethod { backend, method } => write!(
                formatter,
                "{backend} received the extension method {method}, which nothing handles"
            ),
            Self::BackendShapeMismatch { expected, found } => write!(
                formatter,
                "this entry names a {expected} backend but the driver is {found}"
            ),
            Self::RuntimeDied { reason } => write!(formatter, "the runtime ended: {reason}"),
            Self::NoIntegration { agent, backend } => write!(
                formatter,
                "{agent} is served by {backend}, which this build has no integration for"
            ),
            Self::DuplicateIntegration { backend } => {
                write!(formatter, "{backend} already has an integration")
            }
        }
    }
}

impl std::error::Error for IntegrationError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InterruptSupport {
    Native,
    Unsupported,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResumeSupport {
    Native,
    None,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PermissionModel {
    RequestsApproval,
    SandboxOnly,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Advertisement {
    pub capabilities: Vec<String>,
    pub extension_methods: Vec<String>,
    pub provider_session_id: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CapabilityReport {
    pub agreed: Vec<String>,
    pub degraded: Vec<String>,
}

pub fn check_capabilities(
    entry: &VerifiedEntry,
    advertised: &Advertisement,
) -> Result<CapabilityReport, IntegrationError> {
    let undeclared: Vec<String> = advertised
        .capabilities
        .iter()
        .filter(|capability| !entry.capabilities.contains(capability))
        .cloned()
        .collect();
    if !undeclared.is_empty() {
        return Err(IntegrationError::CapabilityDrift {
            agent: entry.agent.as_str().to_owned(),
            undeclared,
        });
    }
    let (agreed, degraded) = entry
        .capabilities
        .iter()
        .cloned()
        .partition(|capability| advertised.capabilities.contains(capability));
    Ok(CapabilityReport { agreed, degraded })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IntegrationDescriptor {
    pub agent: AgentId,
    pub backend: BackendId,
    pub kind: BackendKind,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchRequest {
    pub cwd: String,
    pub tier: CapabilityTier,
    pub instructions: Option<String>,
}

pub trait AgentIntegration: Send + Sync {
    fn descriptor(&self) -> IntegrationDescriptor;

    fn model_for(&self, tier: CapabilityTier) -> Option<String>;

    fn startup_frames(&self, request: &LaunchRequest) -> Vec<Value>;

    fn normalize(&self, frame: &Value) -> Vec<NormalizedEvent>;

    fn permissions(&self) -> PermissionModel;

    fn resume(&self) -> ResumeSupport {
        ResumeSupport::Native
    }

    fn handle_extension(&self, _method: &str, _params: &Value) -> Option<Vec<NormalizedEvent>> {
        None
    }
}

pub trait Transport: Send {
    fn handshake(&mut self) -> Result<Advertisement, IntegrationError>;
    fn send(&mut self, frame: Value) -> Result<(), IntegrationError>;
    fn next_frame(&mut self) -> Option<Result<Value, IntegrationError>>;
    fn interrupt(&mut self) -> Result<(), IntegrationError>;
    fn failure_context(&mut self) -> Option<String>;
    fn shutdown(&mut self, reason: ShutdownReason);
}

pub trait BackendDriver: Send + Sync {
    fn kind(&self) -> BackendKind;
    fn interrupt_support(&self) -> InterruptSupport;
    fn resume_support(&self) -> ResumeSupport;
    fn turn_frame(&self, text: &str) -> Value;
    fn decision_frame(&self, request_id: &Value, decision: &str) -> Value;
    fn resume_frame(&self, provider_session_id: &str) -> Value;
}

#[derive(Debug, Clone, Copy, Default)]
pub struct SdkSidecarDriver;

#[derive(Debug, Clone, Copy, Default)]
pub struct StructuredServerDriver;

pub const ACP_CANCELLED_DECISION: &str = "cancelled";

#[derive(Debug, Clone, Copy, Default)]
pub struct AcpDriver;

#[derive(Debug, Clone, Copy, Default)]
pub struct StructuredCliDriver;

impl BackendDriver for SdkSidecarDriver {
    fn kind(&self) -> BackendKind {
        BackendKind::SdkSidecar
    }
    fn interrupt_support(&self) -> InterruptSupport {
        InterruptSupport::Native
    }
    fn resume_support(&self) -> ResumeSupport {
        ResumeSupport::Native
    }
    fn turn_frame(&self, text: &str) -> Value {
        json!({"type": "user", "message": {"role": "user", "content": text}})
    }
    fn decision_frame(&self, request_id: &Value, decision: &str) -> Value {
        json!({"type": "control_response", "request_id": request_id, "response": decision})
    }
    fn resume_frame(&self, provider_session_id: &str) -> Value {
        json!({"type": "resume", "session_id": provider_session_id})
    }
}

impl BackendDriver for StructuredServerDriver {
    fn kind(&self) -> BackendKind {
        BackendKind::StructuredServer
    }
    fn interrupt_support(&self) -> InterruptSupport {
        InterruptSupport::Native
    }
    fn resume_support(&self) -> ResumeSupport {
        ResumeSupport::Native
    }
    fn turn_frame(&self, text: &str) -> Value {
        json!({"jsonrpc": "2.0", "method": "session/prompt", "params": {"text": text}})
    }
    fn decision_frame(&self, request_id: &Value, decision: &str) -> Value {
        json!({"jsonrpc": "2.0", "id": request_id, "result": {"decision": decision}})
    }
    fn resume_frame(&self, provider_session_id: &str) -> Value {
        json!({
            "jsonrpc": "2.0",
            "method": "session/resume",
            "params": {"sessionId": provider_session_id}
        })
    }
}

impl BackendDriver for AcpDriver {
    fn kind(&self) -> BackendKind {
        BackendKind::Acp
    }
    fn interrupt_support(&self) -> InterruptSupport {
        InterruptSupport::Native
    }
    fn resume_support(&self) -> ResumeSupport {
        ResumeSupport::Native
    }
    fn turn_frame(&self, text: &str) -> Value {
        json!({
            "jsonrpc": "2.0",
            "method": "session/prompt",
            "params": {"prompt": [{"type": "text", "text": text}]}
        })
    }
    fn decision_frame(&self, request_id: &Value, decision: &str) -> Value {
        let outcome = if decision == ACP_CANCELLED_DECISION || decision == "cancel" {
            json!({"outcome": "cancelled"})
        } else {
            json!({"outcome": "selected", "optionId": decision})
        };
        json!({"jsonrpc": "2.0", "id": request_id, "result": {"outcome": outcome}})
    }
    fn resume_frame(&self, provider_session_id: &str) -> Value {
        json!({
            "jsonrpc": "2.0",
            "method": "session/load",
            "params": {"sessionId": provider_session_id}
        })
    }
}

impl BackendDriver for StructuredCliDriver {
    fn kind(&self) -> BackendKind {
        BackendKind::StructuredCli
    }
    fn interrupt_support(&self) -> InterruptSupport {
        InterruptSupport::Unsupported
    }
    fn resume_support(&self) -> ResumeSupport {
        ResumeSupport::None
    }
    fn turn_frame(&self, text: &str) -> Value {
        json!({"prompt": text})
    }
    fn decision_frame(&self, request_id: &Value, decision: &str) -> Value {
        json!({"requestId": request_id, "decision": decision})
    }
    fn resume_frame(&self, _provider_session_id: &str) -> Value {
        json!({})
    }
}

pub struct IntegrationSession {
    integration: Arc<dyn AgentIntegration>,
    driver: Box<dyn BackendDriver>,
    transport: Box<dyn Transport>,
    descriptor: IntegrationDescriptor,
    capabilities: CapabilityReport,
    permitted_extensions: Vec<String>,
    config: IntegrationConfig,
    provider_session_id: Option<String>,
}

impl std::fmt::Debug for IntegrationSession {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("IntegrationSession")
            .field("agent", &self.descriptor.agent.as_str())
            .field("backend", &self.descriptor.backend.as_str())
            .field("kind", &self.driver.kind().as_str())
            .field("capabilities", &self.capabilities)
            .field("provider_session_id", &self.provider_session_id)
            .finish()
    }
}

impl IntegrationSession {
    pub fn launch(
        integration: Arc<dyn AgentIntegration>,
        driver: Box<dyn BackendDriver>,
        mut transport: Box<dyn Transport>,
        entry: &VerifiedEntry,
        request: &LaunchRequest,
    ) -> Result<Self, IntegrationError> {
        let expected = BackendKind::from(entry.backend_kind);
        if driver.kind() != expected {
            return Err(IntegrationError::BackendShapeMismatch {
                expected: expected.as_str().to_owned(),
                found: driver.kind().as_str().to_owned(),
            });
        }
        let advertisement = transport.handshake()?;
        let capabilities = check_capabilities(entry, &advertisement)?;
        for frame in integration.startup_frames(request) {
            transport.send(frame)?;
        }
        Ok(Self {
            descriptor: integration.descriptor(),
            integration,
            driver,
            transport,
            capabilities,
            permitted_extensions: entry.integration.extension_methods.clone(),
            config: entry.integration.clone(),
            provider_session_id: advertisement.provider_session_id,
        })
    }

    pub fn descriptor(&self) -> &IntegrationDescriptor {
        &self.descriptor
    }

    pub fn capabilities(&self) -> &CapabilityReport {
        &self.capabilities
    }

    pub fn config(&self) -> &IntegrationConfig {
        &self.config
    }

    pub fn provider_session_id(&self) -> Option<&str> {
        self.provider_session_id.as_deref()
    }

    pub fn send_turn(&mut self, text: &str) -> Result<(), IntegrationError> {
        let frame = self.driver.turn_frame(text);
        self.transport.send(frame)
    }

    pub fn respond(&mut self, request_id: &Value, decision: &str) -> Result<(), IntegrationError> {
        let frame = self.driver.decision_frame(request_id, decision);
        self.transport.send(frame)
    }

    pub fn interrupt(&mut self) -> Result<(), IntegrationError> {
        match self.driver.interrupt_support() {
            InterruptSupport::Native => self.transport.interrupt(),
            InterruptSupport::Unsupported => Err(IntegrationError::InterruptUnsupported {
                backend: self.descriptor.backend.as_str().to_owned(),
            }),
        }
    }

    pub fn resume(&mut self, provider_session_id: &str) -> Result<(), IntegrationError> {
        match self.resume_support() {
            ResumeSupport::Native => {
                let frame = self.driver.resume_frame(provider_session_id);
                self.transport.send(frame)
            }
            ResumeSupport::None => Err(IntegrationError::ResumeUnsupported {
                backend: self.descriptor.backend.as_str().to_owned(),
            }),
        }
    }

    pub fn resume_support(&self) -> ResumeSupport {
        match (self.driver.resume_support(), self.integration.resume()) {
            (ResumeSupport::Native, ResumeSupport::Native) => ResumeSupport::Native,
            _ => ResumeSupport::None,
        }
    }

    pub fn permissions(&self) -> PermissionModel {
        self.integration.permissions()
    }

    pub fn model_for(&self, tier: CapabilityTier) -> Option<String> {
        self.integration.model_for(tier)
    }

    pub fn drain(&mut self) -> Vec<NormalizedEvent> {
        let mut events = Vec::new();
        while let Some(frame) = self.transport.next_frame() {
            match frame {
                Ok(frame) => {
                    let normalized = self.integration.normalize(&frame);
                    if normalized.is_empty() {
                        events.push(unknown_event(&frame));
                    } else {
                        events.extend(normalized);
                    }
                }
                Err(error) => events.push(failure_event(&error)),
            }
        }
        events
    }

    pub fn dispatch_extension(
        &self,
        method: &str,
        params: &Value,
    ) -> Result<Vec<NormalizedEvent>, IntegrationError> {
        let unknown = || IntegrationError::UnknownExtensionMethod {
            backend: self.descriptor.backend.as_str().to_owned(),
            method: method.to_owned(),
        };
        if !self.permitted_extensions.iter().any(|name| name == method) {
            return Err(unknown());
        }
        self.integration
            .handle_extension(method, params)
            .ok_or_else(unknown)
    }

    pub fn failure_context(&mut self) -> Option<String> {
        self.transport.failure_context()
    }

    pub fn shutdown(&mut self, reason: ShutdownReason) {
        self.transport.shutdown(reason);
    }
}

pub fn driver_for(kind: BackendKind) -> Box<dyn BackendDriver> {
    match kind {
        BackendKind::SdkSidecar => Box::new(SdkSidecarDriver),
        BackendKind::StructuredServer => Box::new(StructuredServerDriver),
        BackendKind::Acp => Box::new(AcpDriver),
        BackendKind::StructuredCli => Box::new(StructuredCliDriver),
    }
}

#[derive(Default)]
pub struct IntegrationRegistry {
    integrations: BTreeMap<BackendId, Arc<dyn AgentIntegration>>,
}

impl std::fmt::Debug for IntegrationRegistry {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("IntegrationRegistry")
            .field(
                "backends",
                &self
                    .integrations
                    .keys()
                    .map(BackendId::as_str)
                    .collect::<Vec<_>>(),
            )
            .finish()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogRegistration {
    pub registered: Vec<AgentId>,
    pub skipped: Vec<SkippedEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkippedEntry {
    pub agent: AgentId,
    pub reason: &'static str,
}

impl IntegrationRegistry {
    pub fn empty() -> Self {
        Self::default()
    }

    pub fn register(
        &mut self,
        integration: Arc<dyn AgentIntegration>,
    ) -> Result<(), IntegrationError> {
        let backend = integration.descriptor().backend;
        if self.integrations.contains_key(&backend) {
            return Err(IntegrationError::DuplicateIntegration {
                backend: backend.as_str().to_owned(),
            });
        }
        self.integrations.insert(backend, integration);
        Ok(())
    }

    pub fn get(&self, backend: &BackendId) -> Option<&Arc<dyn AgentIntegration>> {
        self.integrations.get(backend)
    }

    pub fn can_serve(&self, entry: &VerifiedEntry) -> bool {
        self.integrations.contains_key(&entry.backend) && entry.installable_here()
    }

    pub fn launch(
        &self,
        entry: &VerifiedEntry,
        transport: Box<dyn Transport>,
        request: &LaunchRequest,
    ) -> Result<IntegrationSession, IntegrationError> {
        let integration =
            self.get(&entry.backend)
                .cloned()
                .ok_or_else(|| IntegrationError::NoIntegration {
                    agent: entry.agent.as_str().to_owned(),
                    backend: entry.backend.as_str().to_owned(),
                })?;
        IntegrationSession::launch(
            integration,
            driver_for(BackendKind::from(entry.backend_kind)),
            transport,
            entry,
            request,
        )
    }

    pub fn offer_catalog(
        &self,
        catalog: &Catalog,
        resolver: &mut BackendResolver,
    ) -> CatalogRegistration {
        let mut registration = CatalogRegistration::default();
        for entry in catalog.entries() {
            let reason = if !self.integrations.contains_key(&entry.backend) {
                Some("no_integration")
            } else if !entry.installable_here() {
                Some("unsupported_platform")
            } else {
                None
            };
            let outcome = match reason {
                Some(reason) => Err(reason),
                None => resolver
                    .register(
                        &entry.agent,
                        BackendCandidate {
                            backend: entry.backend.clone(),
                            adapter_id: entry.backend.as_str().to_owned(),
                            kind: BackendKind::from(entry.backend_kind),
                        },
                    )
                    .map_err(|_: BackendError| "backend_conflict"),
            };
            match outcome {
                Ok(()) => registration.registered.push(entry.agent.clone()),
                Err(reason) => registration.skipped.push(SkippedEntry {
                    agent: entry.agent.clone(),
                    reason,
                }),
            }
        }
        registration
    }
}

fn unknown_event(frame: &Value) -> NormalizedEvent {
    let mut event = NormalizedEvent::new("provider.unknown");
    event.data = json!({"frame": frame});
    event
}

fn failure_event(error: &IntegrationError) -> NormalizedEvent {
    let mut event = NormalizedEvent::new("runtime.failed");
    event.status = Some("failed".into());
    event.text = Some(error.to_string());
    event.data = json!({"code": error.code()});
    event
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::verified_catalog::{
        CatalogBackendKind, CatalogRecipe, VendorRequirement, Verification, VerificationStatus,
    };
    use bridge_protocol::messages::BackendVersion;
    use std::{collections::BTreeSet, sync::Mutex};

    fn verified_entry(
        agent: &str,
        kind: CatalogBackendKind,
        capabilities: &[&str],
    ) -> VerifiedEntry {
        VerifiedEntry {
            agent: AgentId::parse(agent).unwrap(),
            label: "Fake".into(),
            vendor: "Fake Inc".into(),
            license: "Apache-2.0".into(),
            source_url: "https://example.test/fake".into(),
            version: BackendVersion::parse("1.0.0").unwrap(),
            platforms: vec![],
            recipe: CatalogRecipe::ReleaseArtifact {
                url: "https://example.test/fake.tar.gz".into(),
                sha256: "0".repeat(64),
                archive: crate::verified_catalog::ArchiveKind::TarGz,
                entrypoint: "bin/fake".into(),
            },
            backend: BackendId::parse(&format!("{agent}.backend")).unwrap(),
            backend_kind: kind,
            integration: IntegrationConfig {
                handshake_timeout_ms: Some(5_000),
                multiplexes_sessions: false,
                extension_methods: vec!["fake/officialThing".into()],
            },
            vendor_requirement: VendorRequirement::None,
            capabilities: capabilities
                .iter()
                .map(|name| (*name).to_string())
                .collect(),
            blocked_versions: vec![],
            minimum_bridge_version: "0.1.0".into(),
            verification: Verification {
                status: VerificationStatus::Verified,
                suite_version: 1,
                verified_at: "2026-08-15T00:00:00Z".into(),
                evidence_ref: "evidence-0001".into(),
            },
        }
    }

    #[derive(Default)]
    struct ScriptedTransport {
        advertisement: Advertisement,
        frames: Vec<Result<Value, IntegrationError>>,
        sent: Arc<Mutex<Vec<Value>>>,
        interrupts: Arc<Mutex<usize>>,
        interrupt_fails: bool,
        failure: Option<String>,
        shutdowns: Arc<Mutex<Vec<ShutdownReason>>>,
    }

    impl Transport for ScriptedTransport {
        fn handshake(&mut self) -> Result<Advertisement, IntegrationError> {
            Ok(self.advertisement.clone())
        }
        fn send(&mut self, frame: Value) -> Result<(), IntegrationError> {
            self.sent.lock().unwrap().push(frame);
            Ok(())
        }
        fn next_frame(&mut self) -> Option<Result<Value, IntegrationError>> {
            if self.frames.is_empty() {
                return None;
            }
            Some(self.frames.remove(0))
        }
        fn interrupt(&mut self) -> Result<(), IntegrationError> {
            if self.interrupt_fails {
                return Err(IntegrationError::Transport {
                    reason: "the runtime did not acknowledge the interrupt".into(),
                });
            }
            *self.interrupts.lock().unwrap() += 1;
            Ok(())
        }
        fn failure_context(&mut self) -> Option<String> {
            self.failure.clone()
        }
        fn shutdown(&mut self, reason: ShutdownReason) {
            self.shutdowns.lock().unwrap().push(reason);
        }
    }

    struct FakeIntegration {
        agent: String,
        kind: BackendKind,
        permissions: PermissionModel,
        resume: ResumeSupport,
        extension_calls: Arc<Mutex<Vec<String>>>,
    }

    impl AgentIntegration for FakeIntegration {
        fn descriptor(&self) -> IntegrationDescriptor {
            IntegrationDescriptor {
                agent: AgentId::parse(&self.agent).unwrap(),
                backend: BackendId::parse(&format!("{}.backend", self.agent)).unwrap(),
                kind: self.kind,
                label: "Fake".into(),
            }
        }
        fn model_for(&self, tier: CapabilityTier) -> Option<String> {
            Some(format!("fake-{}", tier.as_str()))
        }
        fn startup_frames(&self, request: &LaunchRequest) -> Vec<Value> {
            vec![json!({"type": "start", "cwd": request.cwd})]
        }
        fn normalize(&self, frame: &Value) -> Vec<NormalizedEvent> {
            match frame.get("type").and_then(Value::as_str) {
                Some("text") => {
                    let mut event = NormalizedEvent::new("message.completed");
                    event.role = Some("assistant".into());
                    event.text = frame.get("text").and_then(Value::as_str).map(str::to_owned);
                    vec![event]
                }
                Some("permission") => {
                    let mut event = NormalizedEvent::new("permission.requested");
                    event.data =
                        json!({"requestId": frame.get("id").cloned().unwrap_or(json!(null))});
                    vec![event]
                }
                _ => vec![],
            }
        }
        fn permissions(&self) -> PermissionModel {
            self.permissions
        }
        fn resume(&self) -> ResumeSupport {
            self.resume
        }
        fn handle_extension(&self, method: &str, _params: &Value) -> Option<Vec<NormalizedEvent>> {
            self.extension_calls.lock().unwrap().push(method.to_owned());
            (method == "fake/officialThing")
                .then(|| vec![NormalizedEvent::new("extension.handled")])
        }
    }

    fn integration(agent: &str, kind: BackendKind) -> Arc<FakeIntegration> {
        Arc::new(FakeIntegration {
            agent: agent.into(),
            kind,
            permissions: PermissionModel::RequestsApproval,
            resume: ResumeSupport::Native,
            extension_calls: Arc::new(Mutex::new(Vec::new())),
        })
    }

    fn integration_without_resume(agent: &str, kind: BackendKind) -> Arc<FakeIntegration> {
        Arc::new(FakeIntegration {
            agent: agent.into(),
            kind,
            permissions: PermissionModel::RequestsApproval,
            resume: ResumeSupport::None,
            extension_calls: Arc::new(Mutex::new(Vec::new())),
        })
    }

    fn driver_for(kind: BackendKind) -> Box<dyn BackendDriver> {
        match kind {
            BackendKind::SdkSidecar => Box::new(SdkSidecarDriver),
            BackendKind::StructuredServer => Box::new(StructuredServerDriver),
            BackendKind::Acp => Box::new(AcpDriver),
            BackendKind::StructuredCli => Box::new(StructuredCliDriver),
        }
    }

    fn catalog_kind(kind: BackendKind) -> CatalogBackendKind {
        match kind {
            BackendKind::SdkSidecar => CatalogBackendKind::SdkSidecar,
            BackendKind::StructuredServer => CatalogBackendKind::StructuredServer,
            BackendKind::Acp => CatalogBackendKind::Acp,
            BackendKind::StructuredCli => CatalogBackendKind::StructuredCli,
        }
    }

    fn request() -> LaunchRequest {
        LaunchRequest {
            cwd: "/tmp/fake".into(),
            tier: CapabilityTier::Standard,
            instructions: None,
        }
    }

    #[test]
    fn three_backend_shapes_run_through_one_control_plane() {
        for kind in [
            BackendKind::SdkSidecar,
            BackendKind::StructuredServer,
            BackendKind::Acp,
        ] {
            let agent = format!("fake-{}", kind.as_str());
            let entry = verified_entry(&agent, catalog_kind(kind), &["messages", "streaming"]);
            let sent = Arc::new(Mutex::new(Vec::new()));
            let shutdowns = Arc::new(Mutex::new(Vec::new()));
            let transport = ScriptedTransport {
                advertisement: Advertisement {
                    capabilities: vec!["messages".into(), "streaming".into()],
                    extension_methods: vec![],
                    provider_session_id: Some("provider-1".into()),
                },
                frames: vec![Ok(json!({"type": "text", "text": "hello"}))],
                sent: sent.clone(),
                shutdowns: shutdowns.clone(),
                ..Default::default()
            };

            let mut session = IntegrationSession::launch(
                integration(&agent, kind),
                driver_for(kind),
                Box::new(transport),
                &entry,
                &request(),
            )
            .unwrap();

            assert_eq!(session.provider_session_id(), Some("provider-1"));
            assert!(session.capabilities().degraded.is_empty());
            assert_eq!(
                session.model_for(CapabilityTier::Strong).as_deref(),
                Some("fake-strong"),
                "the tier mapping is the integration's, reached through the session"
            );

            session.send_turn("do the thing").unwrap();
            let events = session.drain();
            assert_eq!(events.len(), 1, "{kind:?}");
            assert_eq!(events[0].kind, "message.completed");
            assert_eq!(events[0].text.as_deref(), Some("hello"));

            session.interrupt().unwrap();
            session.resume("provider-1").unwrap();
            session.shutdown(ShutdownReason::Completed);

            assert_eq!(sent.lock().unwrap().len(), 3, "{kind:?}");
            assert_eq!(
                shutdowns.lock().unwrap().as_slice(),
                [ShutdownReason::Completed]
            );
        }
    }

    #[test]
    fn an_integration_reports_permissions_rather_than_deciding_them() {
        let entry = verified_entry("fake", CatalogBackendKind::Acp, &["messages"]);
        let sent = Arc::new(Mutex::new(Vec::new()));
        let transport = ScriptedTransport {
            advertisement: Advertisement {
                capabilities: vec!["messages".into()],
                ..Default::default()
            },
            frames: vec![Ok(json!({"type": "permission", "id": 7}))],
            sent: sent.clone(),
            ..Default::default()
        };
        let mut session = IntegrationSession::launch(
            integration("fake", BackendKind::Acp),
            Box::new(AcpDriver),
            Box::new(transport),
            &entry,
            &request(),
        )
        .unwrap();
        assert_eq!(session.permissions(), PermissionModel::RequestsApproval);

        let events = session.drain();
        assert_eq!(events[0].kind, "permission.requested");
        assert_eq!(
            sent.lock().unwrap().len(),
            1,
            "surfacing a permission request must not answer it"
        );

        session.respond(&json!(7), "allow-once").unwrap();
        let frames = sent.lock().unwrap();
        assert_eq!(
            frames[1].pointer("/result/outcome").unwrap(),
            &json!({"outcome": "selected", "optionId": "allow-once"})
        );
    }

    #[test]
    fn an_acp_permission_is_answered_with_a_selection_or_a_cancellation() {
        let driver = AcpDriver;
        assert_eq!(
            driver
                .decision_frame(&json!(11), "reject-always")
                .pointer("/result/outcome")
                .unwrap(),
            &json!({"outcome": "selected", "optionId": "reject-always"}),
            "an option id travels back verbatim under a selected outcome"
        );
        assert_eq!(
            driver
                .decision_frame(&json!(11), ACP_CANCELLED_DECISION)
                .pointer("/result/outcome")
                .unwrap(),
            &json!({"outcome": "cancelled"}),
            "the one reserved decision is the protocol's own cancellation"
        );
        let frame = driver.decision_frame(&json!(11), "allow-once");
        assert_eq!(frame.pointer("/id").unwrap(), &json!(11));
        assert!(
            frame
                .pointer("/result/outcome")
                .unwrap()
                .get("outcome")
                .is_some(),
            "the answer is always an outcome object, never a decision word"
        );
    }

    #[test]
    fn an_interrupt_is_delivered_or_reported_as_unsupported() {
        let entry = verified_entry("fake", CatalogBackendKind::Acp, &["messages"]);
        let interrupts = Arc::new(Mutex::new(0));
        let mut session = IntegrationSession::launch(
            integration("fake", BackendKind::Acp),
            Box::new(AcpDriver),
            Box::new(ScriptedTransport {
                advertisement: Advertisement {
                    capabilities: vec!["messages".into()],
                    ..Default::default()
                },
                interrupts: interrupts.clone(),
                ..Default::default()
            }),
            &entry,
            &request(),
        )
        .unwrap();
        session.interrupt().unwrap();
        assert_eq!(*interrupts.lock().unwrap(), 1);

        let entry = verified_entry("cli", CatalogBackendKind::StructuredCli, &["messages"]);
        let mut session = IntegrationSession::launch(
            integration("cli", BackendKind::StructuredCli),
            Box::new(StructuredCliDriver),
            Box::new(ScriptedTransport {
                advertisement: Advertisement {
                    capabilities: vec!["messages".into()],
                    ..Default::default()
                },
                ..Default::default()
            }),
            &entry,
            &request(),
        )
        .unwrap();
        let error = session.interrupt().unwrap_err();
        assert_eq!(error.code(), "interrupt_unsupported");

        let entry = verified_entry("fake", CatalogBackendKind::Acp, &["messages"]);
        let mut session = IntegrationSession::launch(
            integration("fake", BackendKind::Acp),
            Box::new(AcpDriver),
            Box::new(ScriptedTransport {
                advertisement: Advertisement {
                    capabilities: vec!["messages".into()],
                    ..Default::default()
                },
                interrupt_fails: true,
                ..Default::default()
            }),
            &entry,
            &request(),
        )
        .unwrap();
        assert_eq!(
            session.interrupt().unwrap_err().code(),
            "integration_transport_failed"
        );
    }

    #[test]
    fn resume_semantics_are_declared_and_honoured() {
        let entry = verified_entry("cli", CatalogBackendKind::StructuredCli, &["messages"]);
        let sent = Arc::new(Mutex::new(Vec::new()));
        let mut session = IntegrationSession::launch(
            integration("cli", BackendKind::StructuredCli),
            Box::new(StructuredCliDriver),
            Box::new(ScriptedTransport {
                advertisement: Advertisement {
                    capabilities: vec!["messages".into()],
                    ..Default::default()
                },
                sent: sent.clone(),
                ..Default::default()
            }),
            &entry,
            &request(),
        )
        .unwrap();

        assert_eq!(session.resume_support(), ResumeSupport::None);
        let error = session.resume("provider-1").unwrap_err();
        assert_eq!(error.code(), "resume_unsupported");
        assert_eq!(sent.lock().unwrap().len(), 1, "only the startup frame");

        let entry = verified_entry("fake", CatalogBackendKind::Acp, &["messages"]);
        let sent = Arc::new(Mutex::new(Vec::new()));
        let mut session = IntegrationSession::launch(
            integration_without_resume("fake", BackendKind::Acp),
            Box::new(AcpDriver),
            Box::new(ScriptedTransport {
                advertisement: Advertisement {
                    capabilities: vec!["messages".into()],
                    ..Default::default()
                },
                sent: sent.clone(),
                ..Default::default()
            }),
            &entry,
            &request(),
        )
        .unwrap();
        assert_eq!(
            AcpDriver.resume_support(),
            ResumeSupport::Native,
            "the shape itself can resume"
        );
        assert_eq!(
            session.resume_support(),
            ResumeSupport::None,
            "but the agent declared it cannot, and the narrower answer wins"
        );
        assert_eq!(
            session.resume("provider-1").unwrap_err().code(),
            "resume_unsupported"
        );
        assert_eq!(sent.lock().unwrap().len(), 1, "only the startup frame");
    }

    #[test]
    fn a_fake_integrations_events_are_shaped_like_a_built_in_adapters() {
        let normalizers = include_str!("agent.rs");
        let built_in_kinds: BTreeSet<&str> = normalizers
            .match_indices("with_data(\"")
            .chain(normalizers.match_indices("NormalizedEvent::new(\""))
            .filter_map(|(index, needle)| {
                normalizers[index + needle.len()..]
                    .split('"')
                    .next()
                    .filter(|kind| !kind.is_empty())
            })
            .collect();
        assert!(
            built_in_kinds.len() > 10,
            "expected the built-in event vocabulary, found {built_in_kinds:?}"
        );

        let entry = verified_entry("fake", CatalogBackendKind::Acp, &["messages"]);
        let mut session = IntegrationSession::launch(
            integration("fake", BackendKind::Acp),
            Box::new(AcpDriver),
            Box::new(ScriptedTransport {
                advertisement: Advertisement {
                    capabilities: vec!["messages".into()],
                    ..Default::default()
                },
                frames: vec![
                    Ok(json!({"type": "text", "text": "hello"})),
                    Ok(json!({"type": "permission", "id": 4})),
                    Ok(json!({"type": "somethingNew"})),
                ],
                ..Default::default()
            }),
            &entry,
            &request(),
        )
        .unwrap();
        session.send_turn("do the thing").unwrap();

        let events = session.drain();
        assert_eq!(events.len(), 3);
        for event in &events {
            event
                .validate()
                .unwrap_or_else(|error| panic!("{}: {error}", event.kind));
            assert!(
                built_in_kinds.contains(event.kind.as_str()),
                "{:?} is not a kind a built-in adapter produces; a marketplace \
                 agent must not invent its own vocabulary",
                event.kind
            );
        }
        assert_eq!(events[2].kind, "provider.unknown");
    }

    #[test]
    fn a_dead_process_reports_why_it_died() {
        let entry = verified_entry("fake", CatalogBackendKind::Acp, &["messages"]);
        let mut session = IntegrationSession::launch(
            integration("fake", BackendKind::Acp),
            Box::new(AcpDriver),
            Box::new(ScriptedTransport {
                advertisement: Advertisement {
                    capabilities: vec!["messages".into()],
                    ..Default::default()
                },
                frames: vec![Err(IntegrationError::RuntimeDied {
                    reason: "exit status 1: could not open the workspace".into(),
                })],
                failure: Some("exit status 1: could not open the workspace".into()),
                ..Default::default()
            }),
            &entry,
            &request(),
        )
        .unwrap();

        let events = session.drain();
        assert_eq!(events[0].kind, "runtime.failed");
        assert_eq!(events[0].data["code"], "runtime_died");
        assert!(events[0].text.as_ref().unwrap().contains("exit status 1"));

        assert!(session
            .failure_context()
            .unwrap()
            .contains("could not open the workspace"));
    }

    #[test]
    fn normalization_is_total_over_a_fixture_stream() {
        let entry = verified_entry("fake", CatalogBackendKind::Acp, &["messages"]);
        let stream = [
            json!({"type": "text", "text": "one"}),
            json!({"type": "somethingNew", "payload": 1}),
            json!({"type": "permission", "id": 3}),
            json!({"unrecognizable": true}),
        ];
        let mut session = IntegrationSession::launch(
            integration("fake", BackendKind::Acp),
            Box::new(AcpDriver),
            Box::new(ScriptedTransport {
                advertisement: Advertisement {
                    capabilities: vec!["messages".into()],
                    ..Default::default()
                },
                frames: stream.iter().cloned().map(Ok).collect(),
                ..Default::default()
            }),
            &entry,
            &request(),
        )
        .unwrap();

        let events = session.drain();
        assert_eq!(events.len(), stream.len(), "no frame may be dropped");
        assert_eq!(events[1].kind, "provider.unknown");
        assert_eq!(events[1].data["frame"], stream[1]);
        assert_eq!(events[3].kind, "provider.unknown");
        for event in &events {
            event
                .validate()
                .expect("every normalized event must be valid");
        }
    }

    #[test]
    fn advertised_capabilities_beyond_the_profile_are_refused_as_drift() {
        let entry = verified_entry("fake", CatalogBackendKind::Acp, &["messages"]);
        let error = IntegrationSession::launch(
            integration("fake", BackendKind::Acp),
            Box::new(AcpDriver),
            Box::new(ScriptedTransport {
                advertisement: Advertisement {
                    capabilities: vec!["messages".into(), "runCommands".into()],
                    ..Default::default()
                },
                ..Default::default()
            }),
            &entry,
            &request(),
        )
        .unwrap_err();
        assert_eq!(error.code(), "capability_drift");
        assert!(error.to_string().contains("runCommands"), "{error}");

        let entry = verified_entry("fake", CatalogBackendKind::Acp, &["messages", "streaming"]);
        let session = IntegrationSession::launch(
            integration("fake", BackendKind::Acp),
            Box::new(AcpDriver),
            Box::new(ScriptedTransport {
                advertisement: Advertisement {
                    capabilities: vec!["messages".into()],
                    ..Default::default()
                },
                ..Default::default()
            }),
            &entry,
            &request(),
        )
        .unwrap();
        assert_eq!(session.capabilities().agreed, ["messages"]);
        assert_eq!(session.capabilities().degraded, ["streaming"]);
    }

    #[test]
    fn a_drifting_runtime_is_refused_before_it_is_asked_to_do_anything() {
        let entry = verified_entry("fake", CatalogBackendKind::Acp, &["messages"]);
        let sent = Arc::new(Mutex::new(Vec::new()));
        let error = IntegrationSession::launch(
            integration("fake", BackendKind::Acp),
            Box::new(AcpDriver),
            Box::new(ScriptedTransport {
                advertisement: Advertisement {
                    capabilities: vec!["runCommands".into()],
                    ..Default::default()
                },
                sent: sent.clone(),
                ..Default::default()
            }),
            &entry,
            &request(),
        )
        .unwrap_err();
        assert_eq!(error.code(), "capability_drift");
        assert!(sent.lock().unwrap().is_empty());
    }

    #[test]
    fn an_unknown_extension_method_is_reported_not_dispatched() {
        let entry = verified_entry("fake", CatalogBackendKind::Acp, &["messages"]);
        let integration = integration("fake", BackendKind::Acp);
        let calls = integration.extension_calls.clone();
        let session = IntegrationSession::launch(
            integration,
            Box::new(AcpDriver),
            Box::new(ScriptedTransport {
                advertisement: Advertisement {
                    capabilities: vec!["messages".into()],
                    ..Default::default()
                },
                ..Default::default()
            }),
            &entry,
            &request(),
        )
        .unwrap();

        let handled = session
            .dispatch_extension("fake/officialThing", &json!({}))
            .unwrap();
        assert_eq!(handled[0].kind, "extension.handled");

        let error = session
            .dispatch_extension("fake/somethingElse", &json!({}))
            .unwrap_err();
        assert_eq!(error.code(), "unknown_extension_method");
        assert!(error.to_string().contains("fake/somethingElse"), "{error}");
        assert_eq!(
            calls.lock().unwrap().as_slice(),
            ["fake/officialThing"],
            "an unpermitted method must not reach the handler at all"
        );
    }

    #[test]
    fn a_driver_whose_shape_is_not_the_entrys_is_refused() {
        let entry = verified_entry("fake", CatalogBackendKind::Acp, &["messages"]);
        let error = IntegrationSession::launch(
            integration("fake", BackendKind::StructuredCli),
            Box::new(StructuredCliDriver),
            Box::new(ScriptedTransport::default()),
            &entry,
            &request(),
        )
        .unwrap_err();
        assert_eq!(error.code(), "backend_shape_mismatch");
    }

    #[test]
    fn every_refusal_condition_has_its_own_code() {
        let codes = [
            IntegrationError::Transport { reason: "r".into() },
            IntegrationError::InterruptUnsupported {
                backend: "b".into(),
            },
            IntegrationError::ResumeUnsupported {
                backend: "b".into(),
            },
            IntegrationError::CapabilityDrift {
                agent: "a".into(),
                undeclared: vec![],
            },
            IntegrationError::UnknownExtensionMethod {
                backend: "b".into(),
                method: "m".into(),
            },
            IntegrationError::BackendShapeMismatch {
                expected: "e".into(),
                found: "f".into(),
            },
            IntegrationError::RuntimeDied { reason: "r".into() },
            IntegrationError::NoIntegration {
                agent: "a".into(),
                backend: "b".into(),
            },
            IntegrationError::DuplicateIntegration {
                backend: "b".into(),
            },
        ]
        .map(|error| error.code());
        let mut unique = codes.to_vec();
        unique.sort_unstable();
        unique.dedup();
        assert_eq!(
            unique.len(),
            codes.len(),
            "codes must be distinct: {codes:?}"
        );
    }

    fn local_entry(agent: &str, kind: CatalogBackendKind) -> VerifiedEntry {
        let mut entry = verified_entry(agent, kind, &["messages"]);
        entry.platforms = vec![crate::acp_registry::PlatformTarget::current()
            .expect("these tests need a platform the catalog can name")];
        entry
    }

    fn catalog_of(entries: Vec<VerifiedEntry>) -> Catalog {
        use ed25519_dalek::{Signer, SigningKey};
        let key = SigningKey::from_bytes(&[9u8; 32]);
        let trust = crate::verified_catalog::TrustRoot::from_keys([(
            "seam-key".to_owned(),
            key.verifying_key().to_bytes(),
        )])
        .unwrap();
        let document = serde_json::to_string(&json!({
            "schemaVersion": 1,
            "generation": 2,
            "publishedAt": "2026-08-15T00:00:00Z",
            "minimumBridgeVersion": "0.1.0",
            "entries": entries,
        }))
        .unwrap();
        let signature = key.sign(document.as_bytes()).to_bytes();
        Catalog::bundled("0.1.0")
            .unwrap()
            .install_snapshot(
                crate::verified_catalog::SignedSnapshot {
                    document: document.as_bytes(),
                    key_id: "seam-key",
                    signature: &signature,
                },
                &trust,
                "0.1.0",
            )
            .expect("the seam fixture must be an installable snapshot")
    }

    #[test]
    fn adding_an_agent_touches_only_a_profile_and_an_integration() {
        let entry = local_entry("newcomer", CatalogBackendKind::Acp);
        let catalog = catalog_of(vec![entry.clone()]);

        let mut registry = IntegrationRegistry::empty();
        registry
            .register(integration("newcomer", BackendKind::Acp))
            .unwrap();

        let mut resolver = BackendResolver::empty();
        let registration = registry.offer_catalog(&catalog, &mut resolver);
        assert_eq!(registration.registered, std::slice::from_ref(&entry.agent));
        assert!(registration.skipped.is_empty());

        let binding = resolver
            .resolve(&entry.agent, &Default::default())
            .expect("a catalog agent resolves like any other");
        assert_eq!(binding.backend, entry.backend);
        let candidate = resolver
            .resolve_bound(&binding)
            .expect("the bound backend is reachable");
        assert_eq!(candidate.kind, BackendKind::Acp);

        let sent = Arc::new(Mutex::new(Vec::new()));
        let mut session = registry
            .launch(
                &entry,
                Box::new(ScriptedTransport {
                    advertisement: Advertisement {
                        capabilities: vec!["messages".into()],
                        provider_session_id: Some("provider-9".into()),
                        ..Default::default()
                    },
                    sent: sent.clone(),
                    ..Default::default()
                }),
                &request(),
            )
            .unwrap();
        session
            .resume(session.provider_session_id().unwrap().to_owned().as_str())
            .expect("an ACP backend resumes natively");
        assert_eq!(
            sent.lock().unwrap()[1]
                .pointer("/params/sessionId")
                .unwrap(),
            "provider-9"
        );

        for module in [
            "orchestrator.rs",
            "routing_policy.rs",
            "store.rs",
            "delegation.rs",
        ] {
            let source =
                std::fs::read_to_string(format!("{}/src/{module}", env!("CARGO_MANIFEST_DIR")))
                    .unwrap_or_else(|error| panic!("{module} must be readable: {error}"));
            for forbidden in [
                "agent_integration",
                "IntegrationRegistry",
                "verified_catalog",
                "VerifiedEntry",
            ] {
                assert!(
                    !source.contains(forbidden),
                    "{module} mentions {forbidden:?}: adding an agent must not \
                     require changing it"
                );
            }
        }
    }

    #[test]
    fn an_entry_this_build_cannot_serve_is_skipped_rather_than_refused() {
        let known = local_entry("known", CatalogBackendKind::Acp);
        let future = local_entry("future", CatalogBackendKind::SdkSidecar);
        let catalog = catalog_of(vec![known.clone(), future.clone()]);

        let mut registry = IntegrationRegistry::empty();
        registry
            .register(integration("known", BackendKind::Acp))
            .unwrap();

        let mut resolver = BackendResolver::empty();
        let registration = registry.offer_catalog(&catalog, &mut resolver);
        assert_eq!(registration.registered, std::slice::from_ref(&known.agent));
        assert_eq!(
            registration.skipped,
            [SkippedEntry {
                agent: future.agent.clone(),
                reason: "no_integration",
            }],
            "the skip is reported, not silent"
        );
        assert!(registry.can_serve(&known));
        assert!(!registry.can_serve(&future));

        let error = registry
            .launch(&future, Box::new(ScriptedTransport::default()), &request())
            .unwrap_err();
        assert_eq!(error.code(), "no_integration");

        let mut elsewhere = local_entry("elsewhere", CatalogBackendKind::Acp);
        elsewhere.platforms = vec![
            match crate::acp_registry::PlatformTarget::current().unwrap() {
                crate::acp_registry::PlatformTarget::WindowsX86_64 => {
                    crate::acp_registry::PlatformTarget::LinuxX86_64
                }
                _ => crate::acp_registry::PlatformTarget::WindowsX86_64,
            },
        ];
        elsewhere.backend = BackendId::parse("known.backend").unwrap();
        let catalog = catalog_of(vec![elsewhere.clone()]);
        let registration = registry.offer_catalog(&catalog, &mut BackendResolver::empty());
        assert_eq!(
            registration.skipped,
            [SkippedEntry {
                agent: elsewhere.agent,
                reason: "unsupported_platform",
            }]
        );
    }

    #[test]
    fn a_catalog_cannot_break_resolution_of_the_agents_bridge_already_had() {
        let entry = local_entry("known", CatalogBackendKind::Acp);
        let catalog = catalog_of(vec![entry.clone()]);
        let mut registry = IntegrationRegistry::empty();
        registry
            .register(integration("known", BackendKind::Acp))
            .unwrap();

        let mut resolver = BackendResolver::empty();
        resolver
            .register(
                &entry.agent,
                BackendCandidate {
                    backend: entry.backend.clone(),
                    adapter_id: "already-here".into(),
                    kind: BackendKind::Acp,
                },
            )
            .unwrap();

        let registration = registry.offer_catalog(&catalog, &mut resolver);
        assert_eq!(
            registration.skipped,
            [SkippedEntry {
                agent: entry.agent.clone(),
                reason: "backend_conflict",
            }]
        );
        assert!(registration.registered.is_empty());
        assert_eq!(
            resolver
                .candidate(&entry.agent, &entry.backend)
                .unwrap()
                .adapter_id,
            "already-here",
            "the candidate that was already there still serves"
        );
    }

    #[test]
    fn two_integrations_cannot_claim_one_backend() {
        let mut registry = IntegrationRegistry::empty();
        registry
            .register(integration("fake", BackendKind::Acp))
            .unwrap();
        let error = registry
            .register(integration("fake", BackendKind::Acp))
            .unwrap_err();
        assert_eq!(error.code(), "duplicate_integration");
    }

    #[test]
    fn no_integration_method_can_decide_a_permission() {
        let source = include_str!("agent_integration.rs")
            .split("#[cfg(test)]")
            .next()
            .unwrap();
        let trait_body = source
            .split_once("pub trait AgentIntegration")
            .expect("the trait must exist")
            .1
            .split_once("\n}")
            .expect("the trait must end")
            .0;
        for forbidden in ["approve", "allow", "grant", "decide", "authorize"] {
            assert!(
                !trait_body.contains(&format!("fn {forbidden}")),
                "AgentIntegration::{forbidden} would let an integration answer its own \
                 permission requests; the caller decides"
            );
        }
        assert!(trait_body.contains("fn normalize"));
        assert!(trait_body.contains("fn permissions"));
    }

    #[test]
    fn a_driver_never_learns_which_agent_it_carries() {
        let source = include_str!("agent_integration.rs")
            .split("#[cfg(test)]")
            .next()
            .unwrap();
        let trait_body = source
            .split_once("pub trait BackendDriver")
            .expect("the trait must exist")
            .1
            .split_once("\n}")
            .expect("the trait must end")
            .0;
        for forbidden in ["AgentId", "agent", "VerifiedEntry", "integration"] {
            assert!(
                !trait_body.contains(forbidden),
                "BackendDriver mentions {forbidden:?}: a driver owns a backend shape, \
                 never an agent"
            );
        }
    }
}
