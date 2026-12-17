use super::*;

const CASES: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../testing/fixtures/org-playbooks/validator-cases.json"));

#[derive(serde::Deserialize)]
struct Fixture {
    context: ProposalContext,
    cases: Vec<Case>,
}

#[derive(serde::Deserialize)]
struct Case {
    name: String,
    proposal: Value,
    shape_ok: bool,
    #[serde(default)]
    none: bool,
    ok: Option<bool>,
    kind: Option<String>,
}

#[test]
fn every_shared_case_agrees_with_the_cloud() {
    let fixture: Fixture = serde_json::from_str(CASES).unwrap();
    assert!(fixture.cases.len() >= 40);
    for case in &fixture.cases {
        let checked = check_proposal(&case.proposal);
        assert_eq!(checked.is_ok(), case.shape_ok, "{}: {checked:?}", case.name);
        let Ok(checked) = checked else { continue };
        match checked {
            Checked::None(_) => assert!(case.none, "{}", case.name),
            Checked::Proposal(proposal) => {
                assert!(!case.none, "{}", case.name);
                let verdict = judge_proposal(&proposal, &fixture.context);
                assert_eq!(verdict.is_none(), case.ok.unwrap(), "{}: {verdict:?}", case.name);
                assert_eq!(verdict.map(|(kind, _)| kind.as_str().to_owned()), case.kind.clone(), "{}", case.name);
                // A checked proposal checks the same again.
                let again = check_proposal(&serde_json::to_value(&proposal).unwrap()).unwrap();
                assert_eq!(again, Checked::Proposal(proposal), "{}", case.name);
            }
        }
    }
}
