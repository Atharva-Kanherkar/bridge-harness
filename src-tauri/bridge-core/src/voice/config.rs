//! Voice configuration persistence and secure cloud STT API key storage.

use super::catalog;
use crate::{api_keys, BridgeError};
use bridge_protocol::messages as wire;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard, PoisonError},
};
use zeroize::Zeroizing;

#[cfg(test)]
use std::collections::HashMap;

fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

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
    /// In-memory key store for unit tests only.
    #[cfg(test)]
    memory_keys: Mutex<HashMap<wire::VoiceCloudProviderId, Zeroizing<String>>>,
    /// Optional test hook to simulate transient Keychain read failures.
    #[cfg(test)]
    fail_reads: std::sync::atomic::AtomicBool,
    /// Caches only confirmed-present cloud keys so transient Keychain failures
    /// or lockouts never poison status as "no API key" until restart.
    known_present_keys: Mutex<HashSet<wire::VoiceCloudProviderId>>,
}

impl Default for VoiceConfigStore {
    fn default() -> Self {
        Self {
            path: None,
            config: Mutex::new(VoiceConfig::default()),
            #[cfg(test)]
            memory_keys: Mutex::new(HashMap::new()),
            #[cfg(test)]
            fail_reads: std::sync::atomic::AtomicBool::new(false),
            known_present_keys: Mutex::new(HashSet::new()),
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
            #[cfg(test)]
            memory_keys: Mutex::new(HashMap::new()),
            #[cfg(test)]
            fail_reads: std::sync::atomic::AtomicBool::new(false),
            known_present_keys: Mutex::new(HashSet::new()),
        }
    }

    pub fn get(&self) -> VoiceConfig {
        lock_unpoisoned(&self.config).clone()
    }

    pub fn update(&self, params: wire::VoiceConfigSetParams) -> Result<VoiceConfig, BridgeError> {
        let mut config = lock_unpoisoned(&self.config);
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
            if trimmed.is_empty()
                || trimmed.len() > 16
                || !trimmed
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
            {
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
                lock_unpoisoned(&self.known_present_keys).insert(provider);
                Ok(true)
            }
            None => {
                self.delete_key(provider)?;
                lock_unpoisoned(&self.known_present_keys).remove(&provider);
                Ok(false)
            }
        }
    }

    pub fn has_cloud_api_key(&self, provider: wire::VoiceCloudProviderId) -> bool {
        if lock_unpoisoned(&self.known_present_keys).contains(&provider) {
            return true;
        }
        // Only cache positive reads: a locked Keychain or transient timeout
        // returns Ok(None) or Err(_) and must be retried on the next call.
        if self.read_cloud_api_key(provider).ok().flatten().is_some() {
            lock_unpoisoned(&self.known_present_keys).insert(provider);
            return true;
        }
        false
    }

    pub fn read_cloud_api_key(
        &self,
        provider: wire::VoiceCloudProviderId,
    ) -> Result<Option<Zeroizing<String>>, BridgeError> {
        #[cfg(test)]
        {
            if self.fail_reads.load(std::sync::atomic::Ordering::Acquire) {
                return Err(BridgeError::Invalid("Keychain temporarily unavailable".into()));
            }
            Ok(lock_unpoisoned(&self.memory_keys).get(&provider).cloned())
        }
        #[cfg(not(test))]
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
        #[cfg(test)]
        {
            lock_unpoisoned(&self.memory_keys).insert(provider, value.clone());
            Ok(())
        }
        #[cfg(not(test))]
        {
            let spec = catalog::find_cloud_provider(provider);
            api_keys::save_value(spec.key_name, value)
        }
    }

    fn delete_key(&self, provider: wire::VoiceCloudProviderId) -> Result<(), BridgeError> {
        #[cfg(test)]
        {
            lock_unpoisoned(&self.memory_keys).remove(&provider);
            Ok(())
        }
        #[cfg(not(test))]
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
    use std::sync::atomic::Ordering;

    #[test]
    fn config_persists_and_validates_models() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let store = VoiceConfigStore::for_data_dir(dir.path());
        assert_eq!(store.get().local_model_id, catalog::DEFAULT_LOCAL_MODEL_ID);

        let updated = store.update(wire::VoiceConfigSetParams {
            provider: Some(wire::VoiceProviderId::Cloud),
            local_model_id: Some("sense-voice-small".into()),
            cloud_provider: Some(wire::VoiceCloudProviderId::Groq),
            cloud_model_id: None,
            language: Some("en".into()),
        })?;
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
        Ok(())
    }

    #[test]
    fn cloud_api_keys_save_read_and_delete() -> Result<(), Box<dyn std::error::Error>> {
        let store = VoiceConfigStore::default();
        assert!(!store.has_cloud_api_key(wire::VoiceCloudProviderId::Deepgram));
        store.set_cloud_api_key(wire::VoiceCloudProviderId::Deepgram, Some("dg_test_key_123"))?;
        assert!(store.has_cloud_api_key(wire::VoiceCloudProviderId::Deepgram));
        assert_eq!(
            store
                .read_cloud_api_key(wire::VoiceCloudProviderId::Deepgram)?
                .as_deref()
                .map(String::as_str),
            Some("dg_test_key_123")
        );
        store.set_cloud_api_key(wire::VoiceCloudProviderId::Deepgram, None)?;
        assert!(!store.has_cloud_api_key(wire::VoiceCloudProviderId::Deepgram));
        Ok(())
    }

    #[test]
    fn transient_keychain_read_failure_is_not_cached_as_absent() {
        let store = VoiceConfigStore::default();
        lock_unpoisoned(&store.memory_keys).insert(
            wire::VoiceCloudProviderId::Deepgram,
            Zeroizing::new("dg_saved_before_launch".into()),
        );
        store.fail_reads.store(true, Ordering::Release);
        assert!(!store.has_cloud_api_key(wire::VoiceCloudProviderId::Deepgram));

        // Once Keychain unlocks / responds, the next poll finds the saved key.
        store.fail_reads.store(false, Ordering::Release);
        assert!(store.has_cloud_api_key(wire::VoiceCloudProviderId::Deepgram));
    }
}
