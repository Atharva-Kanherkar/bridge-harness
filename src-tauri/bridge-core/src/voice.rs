//! Session-safe composer dictation.
//!
//! Local speech is independent of coding sessions. The legacy Codex transport
//! remains explicit and experimental; there is no cross-provider fallback.

pub mod catalog;
pub mod cloud;
pub mod config;
pub mod local;
pub mod sherpa;

use crate::{BridgeCore, BridgeError};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use bridge_protocol::messages as wire;
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

pub const SAMPLE_RATE: u32 = 16_000;
pub const CHANNELS: u16 = 1;
pub const MAX_CHUNK_BYTES: u32 = 64 * 1024;
pub const MAX_SESSION_BYTES: u32 = 4 * 1024 * 1024;
/// How long a new take waits for the previous one to let go.
const RELEASE_WAIT: Duration = Duration::from_secs(3);
/// A client that sends nothing for this long is gone: a live microphone
/// delivers audio many times a second, silence included.
const IDLE_LIMIT: Duration = Duration::from_secs(60);
/// The window ends a take at 2 minutes of audio. This only bounds a client
/// that never does.
const TAKE_LIMIT: Duration = Duration::from_secs(600);

#[derive(Default)]
pub struct VoiceService {
    pub(crate) admission: Mutex<()>,
    pub local: local::LocalVoiceService,
    pub local_install: sherpa::InstallManager,
    pub cloud: cloud::CloudVoiceService,
    pub config: config::VoiceConfigStore,
    data_dir: Option<std::path::PathBuf>,
}

impl VoiceService {
    pub fn for_data_dir(data_dir: &std::path::Path) -> Self {
        let config = config::VoiceConfigStore::for_data_dir(data_dir);
        let cfg = config.get();
        let provider = sherpa::installed_provider(
            data_dir,
            &cfg.local_model_id,
            Some(cfg.language.clone()),
        );
        Self {
            local: local::LocalVoiceService::new(provider),
            local_install: sherpa::InstallManager::new(data_dir.to_path_buf()),
            cloud: cloud::CloudVoiceService::default(),
            config,
            data_dir: Some(data_dir.to_path_buf()),
            ..Self::default()
        }
    }

    pub fn refresh_local_provider(&self) {
        let Some(data_dir) = self.data_dir.as_deref() else {
            return;
        };
        let cfg = self.config.get();
        let desired_lang = sherpa::normalize_language_hint(Some(cfg.language.clone()));
        let same_provider = self.local.active_model_id().as_deref()
            == Some(cfg.local_model_id.as_str())
            && self.local.active_language_hint() == desired_lang
            && sherpa::is_model_installed(data_dir, &cfg.local_model_id);
        if !same_provider {
            let provider =
                sherpa::installed_provider(data_dir, &cfg.local_model_id, Some(cfg.language));
            self.local.set_provider(provider);
        }
        if cfg.provider != wire::VoiceProviderId::Local {
            self.local.release_warm();
        }
    }
}

fn capability(
    provider: wire::VoiceProviderId,
    state: wire::VoiceAvailability,
    unavailable_reason: Option<String>,
) -> wire::VoiceProviderCapability {
    wire::VoiceProviderCapability {
        provider,
        state,
        processing: match provider {
            wire::VoiceProviderId::Local => wire::VoiceProcessingLocation::OnDevice,
            wire::VoiceProviderId::Cloud | wire::VoiceProviderId::Codex => {
                wire::VoiceProcessingLocation::Remote
            }
        },
        supported_locales: vec![],
        recovery_action: match state {
            wire::VoiceAvailability::NeedsSetup => Some(wire::VoiceRecoveryAction::Setup),
            wire::VoiceAvailability::Failed => Some(wire::VoiceRecoveryAction::Retry),
            _ => None,
        },
        unavailable_reason,
        encoding: wire::VoiceAudioEncoding::PcmS16Le,
        sample_rate: SAMPLE_RATE,
        channels: CHANNELS,
        max_chunk_bytes: MAX_CHUNK_BYTES,
        max_session_bytes: MAX_SESSION_BYTES,
    }
}

pub fn build_config_result(core: &BridgeCore) -> wire::VoiceConfigResult {
    let cfg = core.voice.config.get();
    let local_models = catalog::LOCAL_MODELS
        .iter()
        .map(|spec| wire::VoiceLocalModelInfo {
            id: spec.id.to_owned(),
            name: spec.name.to_owned(),
            family: spec.family.to_owned(),
            description: spec.description.to_owned(),
            streaming: spec.streaming,
            languages: spec.languages.iter().map(|s| (*s).to_owned()).collect(),
            download_bytes: spec.download_bytes,
            installed: core.voice.local_install.is_model_installed(spec.id),
            active: cfg.local_model_id == spec.id,
            license: spec.license.to_owned(),
            license_url: spec.license_url.to_owned(),
        })
        .collect();
    let cloud_providers = catalog::CLOUD_PROVIDERS
        .iter()
        .map(|spec| wire::VoiceCloudProviderInfo {
            id: spec.id,
            name: spec.name.to_owned(),
            description: spec.description.to_owned(),
            has_api_key: core.voice.config.has_cloud_api_key(spec.id),
            streaming: spec.streaming,
            models: catalog::models_for_cloud_provider(spec.id),
        })
        .collect();
    wire::VoiceConfigResult {
        provider: cfg.provider,
        local_model_id: cfg.local_model_id,
        cloud_provider: cfg.cloud_provider,
        cloud_model_id: cfg.cloud_model_id,
        language: cfg.language,
        local_models,
        cloud_providers,
    }
}

pub fn capabilities(
    core: &BridgeCore,
    params: wire::VoiceCapabilitiesParams,
) -> Result<wire::VoiceCapabilitiesResult, BridgeError> {
    let codex = match params.session_id.as_deref() {
        Some(_) => codex_capability(),
        None => capability(
            wire::VoiceProviderId::Codex,
            wire::VoiceAvailability::Unsupported,
            Some("Experimental Codex dictation requires a live Codex chat".into()),
        ),
    };
    Ok(wire::VoiceCapabilitiesResult {
        session_id: params.session_id,
        // Probing cannot opt a user into a provider or an external account.
        selected_provider: None,
        providers: vec![
            core.voice.local.capability(),
            core.voice.cloud.capability(&core.voice.config),
            codex,
        ],
    })
}

fn codex_capability() -> wire::VoiceProviderCapability {
    capability(
        wire::VoiceProviderId::Codex,
        wire::VoiceAvailability::Unsupported,
        Some("Experimental Codex dictation is disabled until recording events can be correlated safely".into()),
    )
}

fn start_result(id: String, params: wire::VoiceStartParams) -> wire::VoiceStartResult {
    wire::VoiceStartResult {
        voice_session_id: id,
        owner_key: params.owner_key,
        session_id: params.session_id,
        provider: params.provider,
        encoding: wire::VoiceAudioEncoding::PcmS16Le,
        sample_rate: SAMPLE_RATE,
        channels: CHANNELS,
        max_chunk_bytes: MAX_CHUNK_BYTES,
        max_session_bytes: MAX_SESSION_BYTES,
    }
}

fn decode_audio(params: &wire::VoiceAppendParams) -> Result<Vec<u8>, BridgeError> {
    if params.data.len() > (MAX_CHUNK_BYTES as usize).div_ceil(3) * 4 {
        return Err(BridgeError::Invalid(
            "Voice audio chunk exceeds the negotiated limit".into(),
        ));
    }
    let bytes = STANDARD
        .decode(&params.data)
        .map_err(|_| BridgeError::Invalid("Voice audio is not valid base64".into()))?;
    if bytes.len() > MAX_CHUNK_BYTES as usize {
        return Err(BridgeError::Invalid(
            "Voice audio chunk exceeds the negotiated limit".into(),
        ));
    }
    if bytes.is_empty()
        || bytes.len() != params.samples_per_channel as usize * 2 * CHANNELS as usize
    {
        return Err(BridgeError::Invalid(
            "Voice sample count does not match PCM payload size".into(),
        ));
    }
    Ok(bytes)
}

pub fn start(
    core: &BridgeCore,
    params: wire::VoiceStartParams,
) -> Result<wire::VoiceStartResult, BridgeError> {
    if params.owner_key.trim().is_empty() || params.owner_key.len() > 256 {
        return Err(BridgeError::Invalid(
            "Voice draft owner must contain 1 to 256 bytes".into(),
        ));
    }
    let _admission = core
        .voice
        .admission
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    // The previous take may still be releasing its engine or connection when
    // the next press arrives, also right after a switch between local and
    // cloud. Local admission does this same bounded wait for its own helper.
    let release_deadline = Instant::now() + RELEASE_WAIT;
    while core.voice.cloud.is_busy()
        || (params.provider != wire::VoiceProviderId::Local && core.voice.local.is_busy())
    {
        if Instant::now() >= release_deadline {
            return Err(BridgeError::Invalid(
                "A dictation is active or still releasing its engine".into(),
            ));
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    if params.provider == wire::VoiceProviderId::Local {
        return core.voice.local.start(params, core.events.clone());
    }
    if params.provider == wire::VoiceProviderId::Cloud {
        return core
            .voice
            .cloud
            .start(params, &core.voice.config, core.events.clone());
    }
    if params.session_id.is_none() {
        return Err(BridgeError::Invalid(
            "Experimental Codex dictation requires a coding session".into(),
        ));
    }
    Err(BridgeError::Invalid(
        codex_capability()
            .unavailable_reason
            .unwrap_or_else(|| "Voice unavailable".into()),
    ))
}

pub fn append(core: &BridgeCore, params: wire::VoiceAppendParams) -> Result<(), BridgeError> {
    if core.voice.local.contains(&params.voice_session_id) {
        return core.voice.local.append(params);
    }
    if core.voice.cloud.contains(&params.voice_session_id) {
        return core.voice.cloud.append(params);
    }
    Err(BridgeError::Invalid("Voice session is no longer active".into()))
}

pub fn stop(core: &BridgeCore, params: wire::VoiceStopParams) -> Result<(), BridgeError> {
    if core.voice.local.contains(&params.voice_session_id) {
        return core.voice.local.stop(&params.voice_session_id);
    }
    if core.voice.cloud.contains(&params.voice_session_id) {
        return core.voice.cloud.stop(&params.voice_session_id);
    }
    Err(BridgeError::Invalid("Voice session is no longer active".into()))
}

pub fn cancel(core: &BridgeCore, params: wire::VoiceCancelParams) -> Result<(), BridgeError> {
    if core.voice.local.contains(&params.voice_session_id) {
        core.voice.local.cancel(&params.voice_session_id);
        return Ok(());
    }
    if core.voice.cloud.contains(&params.voice_session_id) {
        core.voice.cloud.cancel(&params.voice_session_id);
        return Ok(());
    }
    Ok(())
}

/// Consume provider realtime frames before the ordinary conversation
/// normalizer so they cannot turn into durable conversation errors.
pub fn handle_codex_notification(
    _core: &BridgeCore,
    _session_id: &str,
    value: &serde_json::Value,
) -> bool {
    value
        .get("method")
        .and_then(serde_json::Value::as_str)
        .is_some_and(|method| method.starts_with("thread/realtime/"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uncorrelated_codex_transport_cannot_admit_a_recording() {
        let fixture = tempfile::tempdir().unwrap();
        let core = BridgeCore::for_tests(fixture.path());
        let cap = codex_capability();
        assert_eq!(cap.state, wire::VoiceAvailability::Unsupported);
        assert!(cap.unavailable_reason.unwrap().contains("disabled"));
        let result = start(&core, wire::VoiceStartParams {
            owner_key: "draft".into(),
            session_id: Some("provider-thread".into()),
            provider: wire::VoiceProviderId::Codex,
            language: None,
        });
        assert!(result.unwrap_err().to_string().contains("disabled"));
    }

    #[test]
    fn a_new_take_waits_for_a_cloud_take_to_release() {
        let fixture = tempfile::tempdir().unwrap();
        let core = std::sync::Arc::new(BridgeCore::for_tests(fixture.path()));
        core.voice.cloud.occupy_for_tests();
        let releasing = core.clone();
        let release = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            releasing.voice.cloud.cancel("occupied");
        });
        let result = start(
            &core,
            wire::VoiceStartParams {
                owner_key: "draft".into(),
                session_id: None,
                provider: wire::VoiceProviderId::Local,
                language: None,
            },
        );
        release.join().unwrap();
        // It got past admission and reached the local engine's own check.
        assert!(result.unwrap_err().to_string().contains("setup"));
    }

    #[test]
    fn pcm_contract_is_bounded_and_explicit() {
        let cap = capability(
            wire::VoiceProviderId::Codex,
            wire::VoiceAvailability::Ready,
            None,
        );
        assert_eq!(cap.sample_rate, 16_000);
        assert_eq!(cap.channels, 1);
        assert_eq!(cap.encoding, wire::VoiceAudioEncoding::PcmS16Le);
        assert!(cap.max_session_bytes > cap.max_chunk_bytes);
    }

    #[test]
    fn realtime_notifications_are_consumed_without_emitting_events() {
        let fixture = tempfile::tempdir().unwrap();
        let core = BridgeCore::for_tests(fixture.path());
        let mut events = core.events.subscribe();
        assert!(handle_codex_notification(
            &core,
            "chat-1",
            &serde_json::json!({"method":"thread/realtime/transcript/delta","params":{"threadId":"thread-1","role":"user","delta":"hello"}}),
        ));
        assert!(!handle_codex_notification(
            &core,
            "chat-1",
            &serde_json::json!({"method":"turn/completed","params":{}}),
        ));
        assert!(matches!(
            events.try_recv(),
            Err(tokio::sync::broadcast::error::TryRecvError::Empty)
        ));
    }
}
