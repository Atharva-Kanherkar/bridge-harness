//! Composer dictation belongs to a draft, independently of a coding session.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// Encoding Bridge currently accepts from the webview capture pipeline.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum VoiceAudioEncoding {
    PcmS16Le,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum VoiceProviderId {
    Local,
    Cloud,
    Codex,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum VoiceCloudProviderId {
    Deepgram,
    Groq,
    Openai,
    Soniox,
    Elevenlabs,
    Mistral,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum VoiceAvailability {
    Ready,
    NeedsSetup,
    Unsupported,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum VoiceRecoveryAction {
    Setup,
    Retry,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum VoiceProcessingLocation {
    OnDevice,
    Remote,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct VoiceProviderCapability {
    pub provider: VoiceProviderId,
    pub state: VoiceAvailability,
    pub processing: VoiceProcessingLocation,
    pub supported_locales: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recovery_action: Option<VoiceRecoveryAction>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unavailable_reason: Option<String>,
    pub encoding: VoiceAudioEncoding,
    pub sample_rate: u32,
    pub channels: u16,
    pub max_chunk_bytes: u32,
    pub max_session_bytes: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VoiceCapabilitiesParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct VoiceCapabilitiesResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub providers: Vec<VoiceProviderCapability>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selected_provider: Option<VoiceProviderId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VoiceStartParams {
    pub owner_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub provider: VoiceProviderId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct VoiceStartResult {
    pub voice_session_id: String,
    pub owner_key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub provider: VoiceProviderId,
    pub encoding: VoiceAudioEncoding,
    pub sample_rate: u32,
    pub channels: u16,
    pub max_chunk_bytes: u32,
    pub max_session_bytes: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VoiceAppendParams {
    pub voice_session_id: String,
    pub sequence: u32,
    /// Base64-encoded bytes in the encoding negotiated by `voice/start`.
    pub data: String,
    pub samples_per_channel: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VoiceStopParams {
    pub voice_session_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VoiceCancelParams {
    pub voice_session_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum VoiceLocalSetupState {
    NotInstalled,
    DownloadingRuntime,
    DownloadingModel,
    Installing,
    Ready,
    Failed,
    Unsupported,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct VoiceLocalStatusResult {
    pub state: VoiceLocalSetupState,
    pub engine_version: String,
    pub model_id: String,
    pub locale: String,
    pub download_bytes: u64,
    pub installed_bytes: u64,
    pub downloaded_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VoiceLocalSetupParams {
    /// Setup is a large explicit download; callers must affirm the user action.
    pub confirm_download: bool,
    /// Optional local model id from the catalog; defaults to the active/default model.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VoiceLocalRemoveParams {
    /// Removal deletes the installed runtime and/or model from Bridge's data dir.
    pub confirm_removal: bool,
    /// Optional specific local model id to remove. Omit to remove all local models and runtime.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct VoiceLocalModelInfo {
    pub id: String,
    pub name: String,
    pub family: String,
    pub description: String,
    pub streaming: bool,
    pub languages: Vec<String>,
    pub download_bytes: u64,
    pub installed: bool,
    pub active: bool,
    pub license: String,
    pub license_url: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct VoiceCloudModelInfo {
    pub id: String,
    pub provider: VoiceCloudProviderId,
    pub name: String,
    pub description: String,
    pub streaming: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct VoiceCloudProviderInfo {
    pub id: VoiceCloudProviderId,
    pub name: String,
    pub description: String,
    pub has_api_key: bool,
    pub streaming: bool,
    pub models: Vec<VoiceCloudModelInfo>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct VoiceConfigResult {
    pub provider: VoiceProviderId,
    pub local_model_id: String,
    pub cloud_provider: VoiceCloudProviderId,
    pub cloud_model_id: String,
    pub language: String,
    pub local_models: Vec<VoiceLocalModelInfo>,
    pub cloud_providers: Vec<VoiceCloudProviderInfo>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VoiceConfigSetParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<VoiceProviderId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cloud_provider: Option<VoiceCloudProviderId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cloud_model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VoiceCloudKeySetParams {
    pub provider: VoiceCloudProviderId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum VoiceTranscriptKind {
    Started,
    /// A complete, revisable hypothesis, not an append-only delta.
    Partial,
    Delta,
    Final,
    Error,
    Closed,
}

/// Live-only dictation state. The ids make stale frames harmless after a chat
/// switch, retry, or cancellation.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct VoiceTranscriptEvent {
    pub voice_session_id: String,
    pub owner_key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub provider: VoiceProviderId,
    pub kind: VoiceTranscriptKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fresh_drafts_need_no_coding_session() {
        let probe: VoiceCapabilitiesParams = serde_json::from_str("{}").unwrap();
        assert!(probe.session_id.is_none());
        let start: VoiceStartParams = serde_json::from_value(serde_json::json!({
            "ownerKey": "draft:project:1", "provider": "local"
        }))
        .unwrap();
        assert!(start.session_id.is_none());
        assert_eq!(start.provider, VoiceProviderId::Local);
    }

    #[test]
    fn unknown_providers_and_missing_owners_are_rejected() {
        for value in [
            serde_json::json!({"ownerKey":"draft", "provider":"automatic"}),
            serde_json::json!({"provider":"local"}),
        ] {
            assert!(serde_json::from_value::<VoiceStartParams>(value).is_err());
        }
    }

    #[test]
    fn local_setup_and_removal_require_explicit_confirmation() {
        assert!(
            !serde_json::from_str::<VoiceLocalSetupParams>(r#"{"confirmDownload":false}"#)
                .unwrap()
                .confirm_download
        );
        assert!(serde_json::from_str::<VoiceLocalSetupParams>("{}").is_err());
        assert!(serde_json::from_str::<VoiceLocalRemoveParams>("{}").is_err());
    }
}
