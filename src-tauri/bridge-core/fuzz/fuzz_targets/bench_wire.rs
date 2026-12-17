//! The benchmark's wire types on raw JSON: whatever decodes encodes back to
//! the same value, and a run never starts without a budget.
#![no_main]

use bridge_protocol::messages as wire;
use libfuzzer_sys::fuzz_target;
use serde_json::Value;

macro_rules! round_trip {
    ($value:expr, $($name:ident),*) => {$(
        if let Ok(read) = serde_json::from_value::<wire::$name>($value.clone()) {
            let written = serde_json::to_value(&read).expect("a decoded value encodes");
            let again: wire::$name = serde_json::from_value(written).expect("an encoded value decodes");
            assert_eq!(read, again, stringify!($name));
        }
    )*};
}

fuzz_target!(|data: &[u8]| {
    let Ok(value) = serde_json::from_slice::<Value>(data) else { return };
    round_trip!(
        value,
        BenchCandidatesParams, BenchEstimateParams, StartBenchParams, CancelBenchParams, BenchRunParams, BenchResultParams,
        ListBenchRunsParams, BenchCandidates, BenchEstimate, BenchRunResult, BenchRunDetail, BenchRunList, BenchResultDetail, BenchProgress
    );
    if serde_json::from_value::<wire::StartBenchParams>(value.clone()).is_ok() {
        assert!(value.get("budgetCents").is_some());
    }
});
