use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

pub const DEFAULT_AUTO_CPUS: u32 = 4;
pub const DEFAULT_AUTO_MEMORY_MIB: u32 = 4096;
pub const DEFAULT_AUTO_DISK_GIB: u32 = 20;
pub const DEFAULT_AUTO_MAX_WALL_CLOCK_SECS: u64 = 3600;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AutoGoalKind {
    CodeChange,
    NewProject,
    MlModel,
    ResearchDocument,
    DataAnalysis,
    Other,
}

impl AutoGoalKind {
    pub const ALL: &'static [Self] = &[
        Self::CodeChange,
        Self::NewProject,
        Self::MlModel,
        Self::ResearchDocument,
        Self::DataAnalysis,
        Self::Other,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::CodeChange => "code_change",
            Self::NewProject => "new_project",
            Self::MlModel => "ml_model",
            Self::ResearchDocument => "research_document",
            Self::DataAnalysis => "data_analysis",
            Self::Other => "other",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum DeliverableKind {
    Branch,
    File,
    Directory,
    ModelWeights,
    Dataset,
    Document,
    Report,
}

impl DeliverableKind {
    pub const ALL: &'static [Self] = &[
        Self::Branch,
        Self::File,
        Self::Directory,
        Self::ModelWeights,
        Self::Dataset,
        Self::Document,
        Self::Report,
    ];
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum EvidenceKind {
    CommandLog,
    TestReport,
    Metrics,
    Plot,
    Screenshot,
    Video,
    Document,
    Notebook,
    ModelCard,
    ReproduceScript,
    CitationReport,
    ToolchainLedger,
    Other,
}

impl EvidenceKind {
    pub const ALL: &'static [Self] = &[
        Self::CommandLog,
        Self::TestReport,
        Self::Metrics,
        Self::Plot,
        Self::Screenshot,
        Self::Video,
        Self::Document,
        Self::Notebook,
        Self::ModelCard,
        Self::ReproduceScript,
        Self::CitationReport,
        Self::ToolchainLedger,
        Self::Other,
    ];
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum GpuKind {
    Cuda,
    Rocm,
    Metal,
    Vulkan,
    Any,
}

impl GpuKind {
    pub const ALL: &'static [Self] = &[
        Self::Cuda,
        Self::Rocm,
        Self::Metal,
        Self::Vulkan,
        Self::Any,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Cuda => "cuda",
            Self::Rocm => "rocm",
            Self::Metal => "metal",
            Self::Vulkan => "vulkan",
            Self::Any => "any",
        }
    }

    pub fn satisfies(self, wanted: Self) -> bool {
        wanted == Self::Any || self == wanted
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GpuRequest {
    pub kind: GpuKind,
    pub count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_vram_gib: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AutoResourceRequest {
    pub cpus: u32,
    pub memory_mib: u32,
    pub disk_gib: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gpu: Option<GpuRequest>,
    pub max_wall_clock_secs: u64,
}

impl Default for AutoResourceRequest {
    fn default() -> Self {
        Self {
            cpus: DEFAULT_AUTO_CPUS,
            memory_mib: DEFAULT_AUTO_MEMORY_MIB,
            disk_gib: DEFAULT_AUTO_DISK_GIB,
            gpu: None,
            max_wall_clock_secs: DEFAULT_AUTO_MAX_WALL_CLOCK_SECS,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SandboxCapabilities {
    pub max_cpus: u32,
    pub max_memory_mib: u32,
    pub max_disk_gib: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gpu: Option<GpuKind>,
}

impl Default for SandboxCapabilities {
    fn default() -> Self {
        Self {
            max_cpus: DEFAULT_AUTO_CPUS,
            max_memory_mib: DEFAULT_AUTO_MEMORY_MIB,
            max_disk_gib: DEFAULT_AUTO_DISK_GIB,
            gpu: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AutoDeliverable {
    pub id: String,
    pub kind: DeliverableKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub in_git: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AutoEvidenceRequest {
    pub id: String,
    pub criterion: String,
    pub kinds: Vec<EvidenceKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AutoGoalSpec {
    pub goal_kind: AutoGoalKind,
    pub deliverables: Vec<AutoDeliverable>,
    pub evidence: Vec<AutoEvidenceRequest>,
    pub resources: AutoResourceRequest,
}

impl Default for AutoGoalSpec {
    fn default() -> Self {
        Self {
            goal_kind: AutoGoalKind::CodeChange,
            deliverables: vec![AutoDeliverable {
                id: "task-branch".into(),
                kind: DeliverableKind::Branch,
                path: None,
                in_git: true,
            }],
            evidence: Vec::new(),
            resources: AutoResourceRequest::default(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn auto_goal_spec_round_trips_all_variants() {
        for kind in AutoGoalKind::ALL {
            let wire = serde_json::to_value(kind).unwrap();
            assert_eq!(wire, json!(kind.as_str()));
            assert_eq!(serde_json::from_value::<AutoGoalKind>(wire).unwrap(), *kind);
        }
        for kind in DeliverableKind::ALL {
            let wire = serde_json::to_value(kind).unwrap();
            assert_eq!(serde_json::from_value::<DeliverableKind>(wire).unwrap(), *kind);
        }
        for kind in EvidenceKind::ALL {
            let wire = serde_json::to_value(kind).unwrap();
            assert_eq!(serde_json::from_value::<EvidenceKind>(wire).unwrap(), *kind);
        }
        for kind in GpuKind::ALL {
            let wire = serde_json::to_value(kind).unwrap();
            assert_eq!(wire, json!(kind.as_str()));
            assert_eq!(serde_json::from_value::<GpuKind>(wire).unwrap(), *kind);
        }

        let spec = AutoGoalSpec {
            goal_kind: AutoGoalKind::MlModel,
            deliverables: vec![
                AutoDeliverable {
                    id: "branch".into(),
                    kind: DeliverableKind::Branch,
                    path: None,
                    in_git: true,
                },
                AutoDeliverable {
                    id: "weights".into(),
                    kind: DeliverableKind::ModelWeights,
                    path: Some("artifacts/model.pt".into()),
                    in_git: false,
                },
            ],
            evidence: vec![AutoEvidenceRequest {
                id: "accuracy".into(),
                criterion: "Held-out accuracy across 3 seeds".into(),
                kinds: vec![EvidenceKind::Metrics, EvidenceKind::Plot, EvidenceKind::ReproduceScript],
                hint: Some("accuracy on held-out split, 3 seeds".into()),
            }],
            resources: AutoResourceRequest {
                cpus: 8,
                memory_mib: 16384,
                disk_gib: 64,
                gpu: Some(GpuRequest {
                    kind: GpuKind::Cuda,
                    count: 1,
                    min_vram_gib: Some(24),
                }),
                max_wall_clock_secs: 7200,
            },
        };

        let encoded = serde_json::to_value(&spec).unwrap();
        assert_eq!(encoded["goalKind"], json!("ml_model"));
        assert_eq!(encoded["deliverables"][0].get("path"), None);
        assert_eq!(encoded["deliverables"][1]["inGit"], json!(false));
        assert_eq!(encoded["evidence"][0]["kinds"], json!(["metrics", "plot", "reproduce_script"]));
        assert_eq!(encoded["resources"]["memoryMib"], json!(16384));
        assert_eq!(encoded["resources"]["diskGib"], json!(64));
        assert_eq!(encoded["resources"]["maxWallClockSecs"], json!(7200));
        assert_eq!(encoded["resources"]["gpu"]["kind"], json!("cuda"));
        assert_eq!(encoded["resources"]["gpu"]["minVramGib"], json!(24));

        let decoded: AutoGoalSpec = serde_json::from_value(encoded).unwrap();
        assert_eq!(decoded, spec);

        let caps = SandboxCapabilities {
            max_cpus: 8,
            max_memory_mib: 8192,
            max_disk_gib: 40,
            gpu: None,
        };
        let caps_json = serde_json::to_value(&caps).unwrap();
        assert_eq!(caps_json.get("gpu"), None);
        assert_eq!(serde_json::from_value::<SandboxCapabilities>(caps_json).unwrap(), caps);
    }

    #[test]
    fn gpu_kind_satisfies_exact_and_any() {
        assert!(GpuKind::Cuda.satisfies(GpuKind::Cuda));
        assert!(GpuKind::Cuda.satisfies(GpuKind::Any));
        assert!(!GpuKind::Vulkan.satisfies(GpuKind::Cuda));
    }
}
