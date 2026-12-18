//! Verified local Metal GGUF and cloud speech-to-text catalogs.

use bridge_protocol::messages as wire;

pub const ENGINE_VERSION: &str = "transcribe-cpp-0.6.0-metal";
pub const DEFAULT_LOCAL_MODEL_ID: &str = "nemotron-3.5-asr-streaming-0.6b";
pub const DEFAULT_CLOUD_PROVIDER: wire::VoiceCloudProviderId = wire::VoiceCloudProviderId::Deepgram;
pub const DEFAULT_CLOUD_MODEL_ID: &str = "nova-3";

pub struct RuntimeAsset {
    pub url: &'static str,
    pub bytes: u64,
    pub sha256: &'static str,
    pub lib_entry: &'static str,
}

#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
pub const METAL_RUNTIME: Option<RuntimeAsset> = Some(RuntimeAsset {
    url: "https://registry.npmjs.org/@transcribe-cpp/darwin-arm64-metal/-/darwin-arm64-metal-0.6.0.tgz",
    bytes: 2_907_098,
    sha256: "d55dee6c7b9fcf7e3389476c85e3d3bc127b3dcdbae6ea8fef2a2b5415060052",
    lib_entry: "package/libtranscribe.dylib",
});

#[cfg(not(all(target_os = "macos", target_arch = "aarch64")))]
pub const METAL_RUNTIME: Option<RuntimeAsset> = None;

#[derive(Debug, Clone, Copy)]
pub struct LocalModelSpec {
    pub id: &'static str,
    pub name: &'static str,
    pub family: &'static str,
    pub description: &'static str,
    pub streaming: bool,
    pub languages: &'static [&'static str],
    pub file_name: &'static str,
    pub url: &'static str,
    pub download_bytes: u64,
    pub sha256: &'static str,
    pub license: &'static str,
    pub license_url: &'static str,
}

pub const LOCAL_MODELS: &[LocalModelSpec] = &[
    LocalModelSpec {
        id: "nemotron-3.5-asr-streaming-0.6b",
        name: "Nemotron 3.5 Streaming 0.6B",
        family: "Nemotron",
        description: "True native streaming on Apple Silicon Metal. Lowest latency for English dictation.",
        streaming: true,
        languages: &["en"],
        file_name: "nemotron-3.5-asr-streaming-0.6b-Q8_0.gguf",
        url: "https://huggingface.co/handy-computer/nemotron-3.5-asr-streaming-0.6b-gguf/resolve/6d44e540bc31b0de1dbe174a3cea87f53a7f22fb/nemotron-3.5-asr-streaming-0.6b-Q8_0.gguf?download=true",
        download_bytes: 751_094_240,
        sha256: "b94545b313b3223fda7b2857a52681da813935c2127643d1e9ff0c23d988089c",
        license: "NVIDIA Open Model License",
        license_url: "https://www.nvidia.com/en-us/agreements/enterprise-software/nvidia-open-model-license/",
    },
    LocalModelSpec {
        id: "parakeet-tdt-0.6b-v3",
        name: "Parakeet TDT 0.6B v3",
        family: "Parakeet",
        description: "Fast buffered streaming across 25 European languages on Metal.",
        streaming: true,
        languages: &[
            "bg", "hr", "cs", "da", "nl", "en", "et", "fi", "fr", "de", "el", "hu", "it", "lv",
            "lt", "mt", "pl", "pt", "ro", "sk", "sl", "es", "sv", "ru", "uk",
        ],
        file_name: "parakeet-tdt-0.6b-v3-Q8_0.gguf",
        url: "https://huggingface.co/handy-computer/parakeet-tdt-0.6b-v3-gguf/resolve/85ac09ea12fc4b1112fa76810059364bc6adc9de/parakeet-tdt-0.6b-v3-Q8_0.gguf?download=true",
        download_bytes: 739_508_576,
        sha256: "5859f77944efcd8eafa23a6350731960b2b55b2203df51f319665c807d802cc7",
        license: "CC-BY-4.0",
        license_url: "https://creativecommons.org/licenses/by/4.0/",
    },
    LocalModelSpec {
        id: "parakeet-unified-en-0.6b",
        name: "Parakeet Unified EN 0.6B",
        family: "Parakeet",
        description: "Unified English streaming and offline recognition with high punctuation accuracy.",
        streaming: true,
        languages: &["en"],
        file_name: "parakeet-unified-en-0.6b-Q8_0.gguf",
        url: "https://huggingface.co/handy-computer/parakeet-unified-en-0.6b-gguf/resolve/843b1b175ace04f5a89d379c79e2518c0d065b25/parakeet-unified-en-0.6b-Q8_0.gguf?download=true",
        download_bytes: 731_357_568,
        sha256: "4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795",
        license: "CC-BY-4.0",
        license_url: "https://creativecommons.org/licenses/by/4.0/",
    },
    LocalModelSpec {
        id: "parakeet-tdt-0.6b-v2",
        name: "Parakeet TDT 0.6B v2",
        family: "Parakeet",
        description: "High-accuracy English TDT v2 model with low-latency buffered streaming.",
        streaming: true,
        languages: &["en"],
        file_name: "parakeet-tdt-0.6b-v2-Q8_0.gguf",
        url: "https://huggingface.co/handy-computer/parakeet-tdt-0.6b-v2-gguf/resolve/07cee0616125a08ef619729bb47f40ef747e4bc4/parakeet-tdt-0.6b-v2-Q8_0.gguf?download=true",
        download_bytes: 729_574_912,
        sha256: "f0d0e99cebb6d3b83f1f7069b82b5d3c2e39a54545b0da039cb4bafd9c4e5caa",
        license: "CC-BY-4.0",
        license_url: "https://creativecommons.org/licenses/by/4.0/",
    },
    LocalModelSpec {
        id: "sense-voice-small",
        name: "SenseVoice Small",
        family: "SenseVoice",
        description: "Ultra-fast compact multilingual model (ZH, EN, JA, KO, YUE) with live partials.",
        streaming: false,
        languages: &["zh", "en", "ja", "ko", "yue"],
        file_name: "SenseVoiceSmall-Q8_0.gguf",
        url: "https://huggingface.co/handy-computer/SenseVoiceSmall-gguf/resolve/4a08b8e900b38a977e32eb08d5d0697d6e72ba04/SenseVoiceSmall-Q8_0.gguf?download=true",
        download_bytes: 252_684_608,
        sha256: "6c759ee4c9748c9b3f7a5a60ca74f0f7e685fb9d45d1378fce7cfd62f59adf29",
        license: "MIT",
        license_url: "https://opensource.org/licenses/MIT",
    },
    LocalModelSpec {
        id: "whisper-tiny",
        name: "Whisper Tiny",
        family: "Whisper",
        description: "46 MB ultra-lightweight 99-language model with instant download and live partials.",
        streaming: false,
        languages: &["auto", "en", "es", "fr", "de", "it", "pt", "nl", "ja", "ko", "zh", "hi"],
        file_name: "whisper-tiny-Q8_0.gguf",
        url: "https://huggingface.co/handy-computer/whisper-tiny-gguf/resolve/6687f30c99641ee265df421e582354adbc8848fc/whisper-tiny-Q8_0.gguf?download=true",
        download_bytes: 45_981_088,
        sha256: "325b9c7997cd1eff81ef709d55766565e71be696130cc3a3d444713798706834",
        license: "MIT",
        license_url: "https://opensource.org/licenses/MIT",
    },
    LocalModelSpec {
        id: "whisper-large-v3-turbo",
        name: "Whisper Large v3 Turbo",
        family: "Whisper",
        description: "High-accuracy 99-language transcription accelerated on Metal.",
        streaming: false,
        languages: &["auto", "en", "es", "fr", "de", "it", "pt", "nl", "ja", "ko", "zh", "hi"],
        file_name: "whisper-large-v3-turbo-Q8_0.gguf",
        url: "https://huggingface.co/handy-computer/whisper-large-v3-turbo-gguf/resolve/5eaf945c7978e564bae5b28a5b1639dd93c2bfb1/whisper-large-v3-turbo-Q8_0.gguf?download=true",
        download_bytes: 886_381_760,
        sha256: "b2e30cc286bc9f3aba4db9099fc7403543497c05ce7100d0d83091ddfd25a183",
        license: "MIT",
        license_url: "https://opensource.org/licenses/MIT",
    },
];

pub fn find_local_model(id: &str) -> Option<&'static LocalModelSpec> {
    LOCAL_MODELS.iter().find(|m| m.id == id)
}

pub fn default_local_model() -> &'static LocalModelSpec {
    &LOCAL_MODELS[0]
}

#[derive(Debug, Clone, Copy)]
pub struct CloudModelSpec {
    pub id: &'static str,
    pub provider: wire::VoiceCloudProviderId,
    pub name: &'static str,
    pub description: &'static str,
    pub streaming: bool,
}

#[derive(Debug, Clone, Copy)]
pub struct CloudProviderSpec {
    pub id: wire::VoiceCloudProviderId,
    pub name: &'static str,
    pub description: &'static str,
    pub streaming: bool,
    pub key_name: &'static str,
    pub default_model: &'static str,
}

pub const CLOUD_PROVIDERS: &[CloudProviderSpec] = &[
    CloudProviderSpec {
        id: wire::VoiceCloudProviderId::Deepgram,
        name: "Deepgram",
        description: "Real-time WebSocket streaming with sub-300ms latency.",
        streaming: true,
        key_name: "VOICE_STT_DEEPGRAM_API_KEY",
        default_model: "nova-3",
    },
    CloudProviderSpec {
        id: wire::VoiceCloudProviderId::Soniox,
        name: "Soniox",
        description: "Real-time multilingual WebSocket streaming across 60+ languages.",
        streaming: true,
        key_name: "VOICE_STT_SONIOX_API_KEY",
        default_model: "stt-rt-v4",
    },
    CloudProviderSpec {
        id: wire::VoiceCloudProviderId::Groq,
        name: "Groq",
        description: "Ultra-fast Whisper inference on LPU hardware.",
        streaming: false,
        key_name: "VOICE_STT_GROQ_API_KEY",
        default_model: "whisper-large-v3-turbo",
    },
    CloudProviderSpec {
        id: wire::VoiceCloudProviderId::Openai,
        name: "OpenAI",
        description: "GPT-4o Transcribe and Whisper models via OpenAI API.",
        streaming: false,
        key_name: "VOICE_STT_OPENAI_API_KEY",
        default_model: "gpt-4o-mini-transcribe",
    },
    CloudProviderSpec {
        id: wire::VoiceCloudProviderId::Elevenlabs,
        name: "ElevenLabs",
        description: "High-accuracy Scribe speech-to-text across 99 languages.",
        streaming: false,
        key_name: "VOICE_STT_ELEVENLABS_API_KEY",
        default_model: "scribe_v1",
    },
    CloudProviderSpec {
        id: wire::VoiceCloudProviderId::Mistral,
        name: "Mistral",
        description: "Voxtral Mini speech-to-text via Mistral API.",
        streaming: false,
        key_name: "VOICE_STT_MISTRAL_API_KEY",
        default_model: "voxtral-mini-latest",
    },
];

pub const CLOUD_MODELS: &[CloudModelSpec] = &[
    CloudModelSpec {
        id: "nova-3",
        provider: wire::VoiceCloudProviderId::Deepgram,
        name: "Nova 3",
        description: "Flagship real-time streaming model with highest accuracy.",
        streaming: true,
    },
    CloudModelSpec {
        id: "nova-2",
        provider: wire::VoiceCloudProviderId::Deepgram,
        name: "Nova 2",
        description: "Fast, cost-effective real-time streaming model.",
        streaming: true,
    },
    CloudModelSpec {
        id: "stt-rt-v4",
        provider: wire::VoiceCloudProviderId::Soniox,
        name: "Soniox RT v4",
        description: "Latest real-time multilingual streaming model.",
        streaming: true,
    },
    CloudModelSpec {
        id: "stt-rt-preview",
        provider: wire::VoiceCloudProviderId::Soniox,
        name: "Soniox RT Preview",
        description: "Low-latency preview real-time streaming model.",
        streaming: true,
    },
    CloudModelSpec {
        id: "whisper-large-v3-turbo",
        provider: wire::VoiceCloudProviderId::Groq,
        name: "Whisper Large v3 Turbo",
        description: "Sub-second LPU-accelerated multilingual transcription.",
        streaming: false,
    },
    CloudModelSpec {
        id: "whisper-large-v3",
        provider: wire::VoiceCloudProviderId::Groq,
        name: "Whisper Large v3",
        description: "Maximum-accuracy multilingual Whisper on Groq.",
        streaming: false,
    },
    CloudModelSpec {
        id: "gpt-4o-mini-transcribe",
        provider: wire::VoiceCloudProviderId::Openai,
        name: "GPT-4o Mini Transcribe",
        description: "Fast, affordable transcription with strong instruction/formatting quality.",
        streaming: false,
    },
    CloudModelSpec {
        id: "gpt-4o-transcribe",
        provider: wire::VoiceCloudProviderId::Openai,
        name: "GPT-4o Transcribe",
        description: "Highest-accuracy OpenAI speech-to-text model.",
        streaming: false,
    },
    CloudModelSpec {
        id: "whisper-1",
        provider: wire::VoiceCloudProviderId::Openai,
        name: "Whisper 1",
        description: "Classic OpenAI Whisper endpoint.",
        streaming: false,
    },
    CloudModelSpec {
        id: "scribe_v1",
        provider: wire::VoiceCloudProviderId::Elevenlabs,
        name: "Scribe v1",
        description: "High-accuracy multilingual transcription by ElevenLabs.",
        streaming: false,
    },
    CloudModelSpec {
        id: "scribe_v2",
        provider: wire::VoiceCloudProviderId::Elevenlabs,
        name: "Scribe v2",
        description: "Next-generation ElevenLabs transcription model.",
        streaming: false,
    },
    CloudModelSpec {
        id: "voxtral-mini-latest",
        provider: wire::VoiceCloudProviderId::Mistral,
        name: "Voxtral Mini",
        description: "Fast multilingual speech recognition from Mistral.",
        streaming: false,
    },
];

pub fn find_cloud_provider(id: wire::VoiceCloudProviderId) -> &'static CloudProviderSpec {
    match id {
        wire::VoiceCloudProviderId::Deepgram => &CLOUD_PROVIDERS[0],
        wire::VoiceCloudProviderId::Soniox => &CLOUD_PROVIDERS[1],
        wire::VoiceCloudProviderId::Groq => &CLOUD_PROVIDERS[2],
        wire::VoiceCloudProviderId::Openai => &CLOUD_PROVIDERS[3],
        wire::VoiceCloudProviderId::Elevenlabs => &CLOUD_PROVIDERS[4],
        wire::VoiceCloudProviderId::Mistral => &CLOUD_PROVIDERS[5],
    }
}

pub fn find_cloud_model(
    provider: wire::VoiceCloudProviderId,
    model_id: &str,
) -> Option<&'static CloudModelSpec> {
    CLOUD_MODELS
        .iter()
        .find(|m| m.provider == provider && m.id == model_id)
}

pub fn models_for_cloud_provider(
    provider: wire::VoiceCloudProviderId,
) -> Vec<wire::VoiceCloudModelInfo> {
    CLOUD_MODELS
        .iter()
        .filter(|m| m.provider == provider)
        .map(|m| wire::VoiceCloudModelInfo {
            id: m.id.to_owned(),
            provider: m.provider,
            name: m.name.to_owned(),
            description: m.description.to_owned(),
            streaming: m.streaming,
        })
        .collect()
}
