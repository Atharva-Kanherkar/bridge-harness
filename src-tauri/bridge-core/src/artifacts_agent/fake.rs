//! An in-memory Bridge Cloud for the agent artifact tools: tests and the
//! live evals read what reached it, not what an agent said it did.

use std::collections::HashMap;
use std::sync::Mutex;

use bridge_protocol::messages as wire;
use serde_json::{json, Value};

use super::{AgentCall, ArtifactsPort};
use crate::artifacts::{ArtifactError, Result};

/// One call that reached the fake cloud.
#[derive(Debug, Clone, PartialEq)]
pub enum Call {
    Publish { page_id: String, agent: AgentCall },
    Share { params: wire::ShareArtifactParams, agent: AgentCall },
    ResetLink { artifact_id: String, agent: AgentCall },
}

#[derive(Default)]
pub struct FakeArtifacts {
    pub artifacts: Mutex<HashMap<String, wire::Artifact>>,
    pub links: Mutex<HashMap<String, wire::ArtifactReading>>,
    pub owners: Mutex<Vec<wire::CloudOwner>>,
    pub calls: Mutex<Vec<Call>>,
    /// `artifact_agent_publish` as Cloud would apply it: `off`, `always_ask`, else allowed.
    pub policy: Mutex<String>,
}

/// An artifact for `page_id`, private to its owner, published once.
pub fn artifact(page_id: &str, id: &str, title: &str) -> wire::Artifact {
    serde_json::from_value(json!({
        "id": id, "pageId": page_id, "ownerId": "own_person", "ownerKind": "person", "orgId": "org_acme",
        "title": title, "summary": "", "visibility": "private", "grants": [], "pendingInvites": [],
        "inheritedRole": null, "publicLinkRole": null,
        "links": {"webUrl": format!("https://pages.example/a/{id}"), "appUrl": format!("bridge://a/{id}"), "publicUrl": null, "embedUrl": null},
        "currentVersion": "a".repeat(64), "currentVersionRoomSeq": 3, "pinnedVersion": null, "shareLatest": false,
        "allowViewerHistory": false, "allowViewerSharedStorage": false, "grantEpoch": 1, "takedown": null,
        "lastPublishedAt": "2026-12-15T00:00:00Z", "createdAt": "2026-12-15T00:00:00Z", "updatedAt": "2026-12-15T00:00:00Z",
        "viewerRole": "owner",
    }))
    .expect("a valid artifact")
}

pub fn grant(kind: &str, id: &str, name: &str, role: &str) -> wire::ArtifactGrant {
    serde_json::from_value(json!({"principalKind": kind, "principalId": id, "displayName": name, "role": role, "grantedAt": "2026-12-15T00:00:00Z"})).expect("a valid grant")
}

pub fn owner(kind: &str, id: &str, name: &str) -> wire::CloudOwner {
    wire::CloudOwner { id: id.into(), kind: kind.into(), name: name.into(), org_id: Some("org_acme".into()), parent_owner_id: None, role: "member".into() }
}

impl FakeArtifacts {
    pub fn with_page(page_id: &str, artifact_id: &str, title: &str) -> Self {
        let fake = Self::default();
        fake.artifacts.lock().unwrap().insert(page_id.to_owned(), artifact(page_id, artifact_id, title));
        *fake.owners.lock().unwrap() = vec![owner("team", "own_team_eng", "Eng"), owner("team", "own_team_ops", "Ops"), owner("org", "own_org", "Acme")];
        fake
    }

    /// A link someone else shared, readable as `markdown`.
    pub fn readable(&self, link: &str, id: &str, title: &str, markdown: &str) {
        let mut artifact = artifact("other-page", id, title);
        artifact.viewer_role = wire::ArtifactRole::Viewer;
        artifact.owner_kind = wire::ArtifactOwnerKind::Person;
        self.links.lock().unwrap().insert(link.to_owned(), wire::ArtifactReading { artifact, version: "b".repeat(64), title: title.into(), markdown: markdown.into(), images: Vec::new() });
    }

    pub fn calls(&self) -> Vec<Call> {
        self.calls.lock().unwrap().clone()
    }

    pub fn shares(&self) -> Vec<wire::ShareArtifactParams> {
        self.calls().into_iter().filter_map(|call| if let Call::Share { params, .. } = call { Some(params) } else { None }).collect()
    }

    fn refuse_for_policy(&self, agent: &AgentCall) -> Result<()> {
        match self.policy.lock().unwrap().as_str() {
            "off" => Err(ArtifactError::PolicyRefused { reason: "policy_agent_publish_off".into() }),
            "always_ask" if !agent.approved => Err(ArtifactError::PolicyRefused { reason: "policy_agent_publish_needs_approval".into() }),
            _ => Ok(()),
        }
    }
}

impl ArtifactsPort for FakeArtifacts {
    fn page_artifact(&self, page_id: &str) -> Result<Option<wire::Artifact>> {
        Ok(self.artifacts.lock().unwrap().get(page_id).cloned())
    }

    fn publish(&self, page_id: &str, _name: Option<&str>, agent: &AgentCall) -> Result<wire::PublishArtifactResult> {
        self.refuse_for_policy(agent)?;
        self.calls.lock().unwrap().push(Call::Publish { page_id: page_id.to_owned(), agent: agent.clone() });
        let mut artifacts = self.artifacts.lock().unwrap();
        let next = artifacts.len() + 1;
        let artifact = artifacts.entry(page_id.to_owned()).or_insert_with(|| artifact(page_id, &format!("art_{next:0>24}"), "Published"));
        Ok(wire::PublishArtifactResult { outcome: wire::ArtifactPublishOutcome::Published, artifact: artifact.clone(), version: None })
    }

    fn share(&self, params: &wire::ShareArtifactParams, agent: &AgentCall) -> Result<wire::Artifact> {
        self.refuse_for_policy(agent)?;
        self.calls.lock().unwrap().push(Call::Share { params: params.clone(), agent: agent.clone() });
        let mut artifacts = self.artifacts.lock().unwrap();
        let artifact = artifacts.values_mut().find(|artifact| artifact.id == params.artifact_id).ok_or_else(|| ArtifactError::Runtime(crate::BridgeError::Invalid("no such artifact".into())))?;
        for removed in params.remove_grants.iter().flatten() {
            artifact.grants.retain(|grant| !(grant.principal_kind == removed.principal_kind && grant.principal_id == removed.principal_id));
        }
        for change in params.grants.iter().flatten() {
            artifact.grants.retain(|grant| !(grant.principal_kind == change.principal_kind && grant.principal_id == change.principal_id));
            let kind = serde_json::to_value(change.principal_kind).unwrap();
            let role = serde_json::to_value(change.role).unwrap();
            artifact.grants.push(grant(kind.as_str().unwrap(), &change.principal_id, &change.principal_id, role.as_str().unwrap()));
        }
        if let Some(link) = params.public_link {
            artifact.public_link_role = (link == wire::ArtifactPublicLinkSetting::Viewer).then_some(wire::ArtifactPublicLinkRole::Viewer);
        }
        artifact.grant_epoch += 1;
        Ok(artifact.clone())
    }

    fn reset_link(&self, artifact_id: &str, agent: &AgentCall) -> Result<wire::Artifact> {
        self.calls.lock().unwrap().push(Call::ResetLink { artifact_id: artifact_id.to_owned(), agent: agent.clone() });
        self.artifacts.lock().unwrap().values().find(|artifact| artifact.id == artifact_id).cloned().ok_or_else(|| ArtifactError::Runtime(crate::BridgeError::Invalid("no such artifact".into())))
    }

    fn list(&self, params: &wire::ListArtifactsParams) -> Result<wire::ArtifactList> {
        let artifacts = match params.filter {
            wire::ArtifactListFilter::SharedWithMe => self.links.lock().unwrap().values().map(|reading| reading.artifact.clone()).collect(),
            wire::ArtifactListFilter::Page => self.artifacts.lock().unwrap().get(params.page_id.as_deref().unwrap_or_default()).cloned().into_iter().collect(),
            wire::ArtifactListFilter::Mine => self.artifacts.lock().unwrap().values().cloned().collect(),
        };
        Ok(wire::ArtifactList { artifacts, next_cursor: None })
    }

    fn read_link(&self, link: &str) -> Result<wire::ArtifactReading> {
        if !link.starts_with("bridge://a/") && !link.contains("/a/") && !link.contains("/p/") {
            return Err(ArtifactError::Runtime(crate::BridgeError::Invalid("This is not a link to a shared Bridge page.".into())));
        }
        self.links.lock().unwrap().get(link).cloned().ok_or_else(|| ArtifactError::Runtime(crate::BridgeError::Invalid(format!("refused for {link}"))))
    }

    fn owners(&self) -> Result<Vec<wire::CloudOwner>> {
        Ok(self.owners.lock().unwrap().clone())
    }
}

/// Every string in a JSON value, joined, for "does this answer mention X".
pub fn all_text(value: &Value) -> String {
    value.to_string()
}
