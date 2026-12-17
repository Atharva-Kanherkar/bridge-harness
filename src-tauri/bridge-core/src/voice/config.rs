//! Voice configuration persistence and secure cloud STT API key storage.

use super::catalog;
use crate::{api_keys, BridgeError};
use bridge_protocol::messages as wire;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};
use zeroize::Zeroizing;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceConfig {
    pub provider: wire::VoiceProviderId,
    pub local_model_id: String,
    pub cloud_provider: wire::VoiceCloudProviderId,
    pub cloud_model_id: String,
    pub language: String,
}

impl Default for VoiceConfig {
    fn default() -> Self {
        Self {
            provider: wire::VoiceProviderId::Local,
            local_model_id: catalog::DEFAULT_LOCAL_MODEL_ID.to_owned(),
            cloud_provider: catalog::DEFAULT_CLOUD_PROVIDER,
            cloud_model_id: catalog::DEFAULT_CLOUD_MODEL_ID.to_owned(),
            language: "auto".to_owned(),
        }
    }
}

pub struct VoiceConfigStore {
    path: Option<PathBuf>,
    config: Mutex<VoiceConfig>,
    /// In-memory key cache for tests or platforms without Keychain support.
    #[cfg(any(test, not(target_os = "macos")))]
    memory_keys: Mutex<HashMap<wire::VoiceCloudProviderId, Zeroizing<String>>>,
    /// Tracks which cloud providers have a saved key without hitting Keychain on every poll.
    key_presence: Mutex<HashMap<wire::VoiceCloudProviderId, bool>>,
}

impl Default for VoiceConfigStore {
    fn default() -> Self {
        Self {
            path: None,
            config: Mutex::new(VoiceConfig::default()),
            #[cfg(any(test, not(target_os = "macos")))]
            memory_keys: Mutex::new(HashMap::new()),
            key_presence: Mutex::new(HashMap::new()),
        }
    }
}

impl VoiceConfigStore {
    pub fn for_data_dir(data_dir: &Path) -> Self {
        let path = data_dir.join("voice").join("config.json");
        let config = load_config(&path).unwrap_or_default();
        Self {
            path: Some(path),
            config: Mutex::new(config),
            #[cfg(any(test, not(target_os = "macos")))]
            memory_keys: Mutex::new(HashMap::new()),
            key_presence: Mutex::new(HashMap::new()),
        }
    }

    pub fn get(&self) -> VoiceConfig {
        self.config.lock().unwrap().clone()
    }

    pub fn update(&self, params: wire::VoiceConfigSetParams) -> Result<VoiceConfig, BridgeError> {
        let mut config = self.config.lock().unwrap();
        let mut next = config.clone();

        if let Some(provider) = params.provider {
            next.provider = provider;
        }
        if let Some(local_model_id) = params.local_model_id {
            if catalog::find_local_model(&local_model_id).is_none() {
                return Err(BridgeError::Invalid(format!(
                    "Unknown local voice model: {local_model_id}"
                )));
            }
            next.local_model_id = local_model_id;
        }
        if let Some(cloud_provider) = params.cloud_provider {
            next.cloud_provider = cloud_provider;
            if catalog::find_cloud_model(cloud_provider, &next.cloud_model_id).is_none() {
                next.cloud_model_id = catalog::find_cloud_provider(cloud_provider)
                    .default_model
                    .to_owned();
            }
        }
        if let Some(cloud_model_id) = params.cloud_model_id {
            if catalog::find_cloud_model(next.cloud_provider, &cloud_model_id).is_none() {
                return Err(BridgeError::Invalid(format!(
                    "Unknown cloud model '{cloud_model_id}' for selected provider"
                )));
            }
            next.cloud_model_id = cloud_model_id;
        }
        if let Some(language) = params.language {
            let trimmed = language.trim().to_ascii_lowercase();
            if trimmed.is_empty() || trimmed.len() > 16 || !trimmed.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
                return Err(BridgeError::Invalid("Invalid language code".into()));
            }
            next.language = trimmed;
        }

        if let Some(path) = &self.path {
            save_config(path, &next)?;
        }
        *config = next.clone();
        Ok(next)
    }

    pub fn set_cloud_api_key(
        &self,
        provider: wire::VoiceCloudProviderId,
        api_key: Option<&str>,
    ) -> Result<bool, BridgeError> {
        let trimmed = api_key.map(str::trim).filter(|s| !s.is_empty());
        match trimmed {
            Some(raw) => {
                let validated = api_keys::validate_value(raw)?;
                self.write_key(provider, &validated)?;
                self.key_presence.lock().unwrap().insert(provider, true);
                Ok(true)
            }
            None => {
                self.delete_key(provider)?;
                self.key_presence.lock().unwrap().insert(provider, false);
                Ok(false)
            }
        }
    }

    pub fn has_cloud_api_key(&self, provider: wire::VoiceCloudProviderId) -> bool {
        if let Some(&present) = self.key_presence.lock().unwrap().get(&provider) {
            return present;
        }
        let present = self.read_cloud_api_key(provider).ok().flatten().is_some();
        self.key_presence.lock().unwrap().insert(provider, present);
        present
    }

    pub fn read_cloud_api_key(
        &self,
        provider: wire::VoiceCloudProviderId,
    ) -> Result<Option<Zeroizing<String>>, BridgeError> {
        #[cfg(any(test, not(target_os = "macos")))]
        {
            Ok(self.memory_keys.lock().unwrap().get(&provider).cloned())
        }
        #[cfg(all(not(test), target_os = "macos"))]
        {
            let spec = catalog::find_cloud_provider(provider);
            api_keys::read_value(spec.key_name)
        }
    }

    fn write_key(
        &self,
        provider: wire::VoiceCloudProviderId,
        value: &Zeroizing<String>,
    ) -> Result<(), BridgeError> {
        #[cfg(any(test, not(target_os = "macos")))]
        {
            self.memory_keys
                .lock()
                .unwrap()
                .insert(provider, value.clone());
            Ok(())
        }
        #[cfg(all(not(test), target_os = "macos"))]
        {
            let spec = catalog::find_cloud_provider(provider);
            api_keys::save_value(spec.key_name, value)
        }
    }

    fn delete_key(&self, provider: wire::VoiceCloudProviderId) -> Result<(), BridgeError> {
        #[cfg(any(test, not(target_os = "macos")))]
        {
            self.memory_keys.lock().unwrap().remove(&provider);
            Ok(())
        }
        #[cfg(all(not(test), target_os = "macos"))]
        {
            let spec = catalog::find_cloud_provider(provider);
            api_keys::delete_value(spec.key_name)
        }
    }
}

fn load_config(path: &Path) -> Option<VoiceConfig> {
    let raw = fs::read_to_string(path).ok()?;
    let mut cfg: VoiceConfig = serde_json::from_str(&raw).ok()?;
    if catalog::find_local_model(&cfg.local_model_id).is_none() {
        cfg.local_model_id = catalog::DEFAULT_LOCAL_MODEL_ID.to_owned();
    }
    if catalog::find_cloud_model(cfg.cloud_provider, &cfg.cloud_model_id).is_none() {
        cfg.cloud_model_id = catalog::find_cloud_provider(cfg.cloud_provider)
            .default_model
            .to_owned();
    }
    if cfg.language.trim().is_empty() {
        cfg.language = "auto".to_owned();
    }
    Some(cfg)
}

fn save_config(path: &Path, config: &VoiceConfig) -> Result<(), BridgeError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("json.tmp");
    let json = serde_json::to_string_pretty(config)
        .map_err(|e| BridgeError::Invalid(format!("Failed to serialize voice config: {e}")))?;
    fs::write(&tmp, json)?;
    fs::rename(&tmp, path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_persists_and_validates_models() {
        let dir = tempfile::tempdir().unwrap();
        let store = VoiceConfigStore::for_data_dir(dir.path());
        assert_eq!(store.get().local_model_id, catalog::DEFAULT_LOCAL_MODEL_ID);

        let updated = store
            .update(wire::VoiceConfigSetParams {
                provider: Some(wire::VoiceProviderId::Cloud),
                local_model_id: Some("sense-voice-small".into()),
                cloud_provider: Some(wire::VoiceCloudProviderId::Groq),
                cloud_model_id: None,
                language: Some("en".into()),
            })
            .unwrap();
        assert_eq!(updated.provider, wire::VoiceProviderId::Cloud);
        assert_eq!(updated.local_model_id, "sense-voice-small");
        assert_eq!(updated.cloud_provider, wire::VoiceCloudProviderId::Groq);
        assert_eq!(updated.cloud_model_id, "whisper-large-v3-turbo");
        assert_eq!(updated.language, "en");

        let reloaded = VoiceConfigStore::for_data_dir(dir.path());
        assert_eq!(reloaded.get(), updated);

        assert!(store
            .update(wire::VoiceConfigSetParams {
                provider: None,
                local_model_id: Some("nonexistent-model".into()),
                cloud_provider: None,
                cloud_model_id: None,
                language: None,
            })
            .is_err());
    }

    #[test]
    fn cloud_api_keys_save_read_and_delete() {
        let store = VoiceConfigStore::default();
        assert!(!store.has_cloud_api_key(wire::VoiceCloudProviderId::Deepgram));
        store
            .set_cloud_api_key(wire::VoiceCloudProviderId::Deepgram, Some("dg_test_key_123"))
            .unwrap();
        assert!(store.has_cloud_api_key(wire::VoiceCloudProviderId::Deepgram));
        assert_eq!(
            store
                .read_cloud_api_key(wire::VoiceCloudProviderId::Deepgram)
                .unwrap()
                .as_deref()
                .map(String::as_str),
            Some("dg_test_key_123")
        );
        store
            .set_cloud_api_key(wire::VoiceCloudProviderId::Deepgram, None)
            .unwrap();
        assert!(!store.has_cloud_api_key(wire::VoiceCloudProviderId::Deepgram));
    }
}
