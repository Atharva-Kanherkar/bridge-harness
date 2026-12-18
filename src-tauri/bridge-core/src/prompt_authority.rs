use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum PromptAuthorityUnsupported {
    UnknownAdapter { adapter: String },
}

impl PromptAuthorityUnsupported {
    pub fn reason(&self) -> String {
        match self {
            Self::UnknownAdapter { adapter } => format!(
                "`{adapter}` has no registered provider-base prompt authority, so it cannot be trusted with one"
            ),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "state")]
pub enum PromptVerdict {
    Supported,
    Unsupported { reason: &'static str },
}

impl PromptVerdict {
    pub fn is_supported(self) -> bool {
        matches!(self, Self::Supported)
    }

    pub fn reason(self) -> Option<&'static str> {
        match self {
            Self::Supported => None,
            Self::Unsupported { reason } => Some(reason),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderBasePromptAuthority {
    pub adapter: &'static str,
    pub readable: PromptVerdict,
    pub appendable: PromptVerdict,
    pub replaceable: PromptVerdict,
}

const PROVIDER_BASE_PROMPT_AUTHORITY: &[ProviderBasePromptAuthority] = &[
    ProviderBasePromptAuthority {
        adapter: "claude",
        readable: PromptVerdict::Unsupported {
            reason: "the Claude Agent SDK compiles the `claude_code` preset internally and exposes no accessor for the resulting base prompt text, so Bridge cannot read what it actually sent",
        },
        appendable: PromptVerdict::Supported,
        replaceable: PromptVerdict::Unsupported {
            reason: "bare-string replacement semantics have not been proven against the installed Claude Agent SDK — see sidecar/claude-agent/test/system-prompt-replacement.integration.mjs, which requires live authenticated credentials and has not been run against this checkout; until it passes, options.mjs keeps sending the preset+append form unchanged",
        },
    },
    ProviderBasePromptAuthority {
        adapter: "codex",
        readable: PromptVerdict::Unsupported {
            reason: "the app-server protocol has no method that returns Codex's own base agent instructions, so Bridge cannot read what it actually is",
        },
        appendable: PromptVerdict::Supported,
        replaceable: PromptVerdict::Unsupported {
            reason: "developerInstructions layers after Codex's base prompt rather than superseding it; replacing the base would need baseInstructions on thread/start, which Bridge does not send and has not verified",
        },
    },
    ProviderBasePromptAuthority {
        adapter: "opencode",
        readable: PromptVerdict::Unsupported {
            reason: "OpenCode's session API has no endpoint that returns its provider's base system prompt",
        },
        appendable: PromptVerdict::Unsupported {
            reason: "send_turn_with_context reconstructs the `system` field from scratch on every turn instead of layering onto a base Bridge has observed, so whether OpenCode appends this to its own default or overwrites it is unverified — holding those bytes constant across turns does not make the layering observable",
        },
        replaceable: PromptVerdict::Unsupported {
            reason: "the same reconstruction on every turn makes replace unprovable: OpenCode's layering behavior against its provider's own base prompt is undocumented and unverified",
        },
    },
];

pub fn provider_base_prompt_authorities() -> &'static [ProviderBasePromptAuthority] {
    PROVIDER_BASE_PROMPT_AUTHORITY
}

pub fn provider_base_prompt_authority(
    adapter: &str,
) -> Result<&'static ProviderBasePromptAuthority, PromptAuthorityUnsupported> {
    PROVIDER_BASE_PROMPT_AUTHORITY
        .iter()
        .find(|capability| capability.adapter == adapter)
        .ok_or_else(|| PromptAuthorityUnsupported::UnknownAdapter {
            adapter: adapter.to_owned(),
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_registered_adapter_has_an_explicit_prompt_authority_verdict() {
        let adapters: Vec<&str> =
            provider_base_prompt_authorities().iter().map(|capability| capability.adapter).collect();
        assert_eq!(adapters, vec!["claude", "codex", "opencode"]);
        for capability in provider_base_prompt_authorities() {
            for (name, verdict) in [
                ("readable", capability.readable),
                ("appendable", capability.appendable),
                ("replaceable", capability.replaceable),
            ] {
                if let PromptVerdict::Unsupported { reason } = verdict {
                    assert!(
                        reason.len() > 20,
                        "{}.{name} needs a reason worth reading, got {reason:?}",
                        capability.adapter
                    );
                }
            }
        }
    }

    #[test]
    fn an_unregistered_adapter_is_unsupported_with_a_reason_not_a_silent_false() {
        for adapter in ["", "gemini", "aider", "some-future-harness", "CLAUDE"] {
            let error = provider_base_prompt_authority(adapter).unwrap_err();
            assert!(
                matches!(error, PromptAuthorityUnsupported::UnknownAdapter { .. }),
                "{adapter:?} must be unsupported: {error:?}"
            );
            assert!(error.reason().contains("no registered provider-base prompt authority"));
        }
    }

    #[test]
    fn claude_may_append_via_its_shipped_preset() {
        let claude = provider_base_prompt_authority("claude").unwrap();
        assert!(
            claude.appendable.is_supported(),
            "options.mjs already ships append via the claude_code preset"
        );
    }

    #[test]
    fn claude_replace_stays_refused_until_the_sdk_test_proves_it() {
        let claude = provider_base_prompt_authority("claude").unwrap();
        assert!(
            !claude.replaceable.is_supported(),
            "replace must stay refused until the bare-string SDK integration test proves it"
        );
        let reason = claude.replaceable.reason().unwrap();
        assert!(reason.contains("Agent SDK"), "{reason}");
        assert!(
            reason.contains("system-prompt-replacement.integration"),
            "the refusal must point at the test that would resolve it: {reason}"
        );
    }

    #[test]
    fn claude_cannot_read_back_the_compiled_preset() {
        let claude = provider_base_prompt_authority("claude").unwrap();
        assert!(!claude.readable.is_supported());
    }

    #[test]
    fn codex_and_opencode_claim_nothing_beyond_what_their_adapters_prove() {
        for adapter in ["codex", "opencode"] {
            let capability = provider_base_prompt_authority(adapter).unwrap();
            let mut verdicts = vec![
                ("readable", capability.readable),
                ("replaceable", capability.replaceable),
            ];
            if adapter != "codex" {
                verdicts.push(("appendable", capability.appendable));
            }
            for (name, verdict) in verdicts {
                assert!(
                    !verdict.is_supported(),
                    "{adapter}.{name} must not be claimed without proof from that adapter's own delivery code"
                );
            }
        }
    }

    #[test]
    fn codex_may_append_via_developer_instructions() {
        let codex = provider_base_prompt_authority("codex").unwrap();
        assert!(codex.appendable.is_supported());
    }

    #[test]
    fn codex_replace_reason_names_the_unsent_base_channel() {
        let codex = provider_base_prompt_authority("codex").unwrap();
        let reason = codex.replaceable.reason().unwrap();
        assert!(reason.contains("baseInstructions"), "{reason}");
    }

    #[test]
    fn opencode_reasons_name_the_per_turn_reconstruction() {
        let opencode = provider_base_prompt_authority("opencode").unwrap();
        for verdict in [opencode.appendable, opencode.replaceable] {
            let reason = verdict.reason().unwrap();
            assert!(reason.contains("every turn"), "{reason}");
        }
    }

    #[test]
    fn no_capability_is_enabled_from_an_assumption() {
        let supported_count = provider_base_prompt_authorities()
            .iter()
            .flat_map(|capability| [capability.readable, capability.appendable, capability.replaceable])
            .filter(|verdict| verdict.is_supported())
            .count();
        assert_eq!(supported_count, 2, "only Claude's and Codex's append are proven today");
    }
}
