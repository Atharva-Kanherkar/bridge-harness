use bridge_protocol::messages::{
    ProviderFailure, ProviderFailureCategory as FailureCategory,
    ProviderFailureSource as FailureSource,
};
use chrono::{DateTime, Datelike, Duration, Local, NaiveDate, TimeZone, Utc};
use regex::Regex;
use std::sync::OnceLock;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderLimit {
    pub signal: String,
    pub reset_at: Option<DateTime<Utc>>,
    pub kind: LimitKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LimitKind {
    Usage,
    Capacity,
}

fn hit_your_limit(haystack: &str) -> bool {
    static PATTERN: OnceLock<Option<Regex>> = OnceLock::new();
    PATTERN
        .get_or_init(|| Regex::new(r"hit your [a-z0-9 -]{0,24}limit").ok())
        .as_ref()
        .is_some_and(|pattern| pattern.is_match(haystack))
}

fn whole_429(haystack: &str) -> bool {
    static PATTERN: OnceLock<Option<Regex>> = OnceLock::new();
    PATTERN
        .get_or_init(|| Regex::new(r"(?:^|[^0-9a-z])429(?:[^0-9a-z]|$)").ok())
        .as_ref()
        .is_some_and(|pattern| pattern.is_match(haystack))
}

const MAX_PLAUSIBLE_RESET_DAYS: i64 = 30;

pub fn detect_from_failure(
    failure: Option<&ProviderFailure>,
    text: Option<&str>,
    now: DateTime<Utc>,
) -> Option<ProviderLimit> {
    let reset = || {
        text.and_then(|raw| {
            let haystack = raw.to_lowercase().replace('\u{2019}', "'");
            parse_reset_at(&haystack, now)
        })
    };
    if let Some(failure) = failure {
        if failure.category == FailureCategory::SafetyBlock {
            return None;
        }
        if failure.source == FailureSource::Typed {
            return match failure.category {
                FailureCategory::UsageLimit if failure.reason.as_deref() != Some("billing") => {
                    Some(ProviderLimit {
                        signal: failure
                            .code
                            .clone()
                            .unwrap_or_else(|| "usage limit".to_owned()),
                        reset_at: reset(),
                        kind: LimitKind::Usage,
                    })
                }
                FailureCategory::RateLimit => Some(ProviderLimit {
                    signal: failure
                        .code
                        .clone()
                        .unwrap_or_else(|| "rate limit".to_owned()),
                    reset_at: reset(),
                    kind: LimitKind::Usage,
                }),
                FailureCategory::Capacity => Some(ProviderLimit {
                    signal: failure
                        .code
                        .clone()
                        .unwrap_or_else(|| "at capacity".to_owned()),
                    reset_at: reset(),
                    kind: LimitKind::Capacity,
                }),
                FailureCategory::Unknown => text.and_then(|raw| detect_at(raw, now)),
                _ => None,
            };
        }
    }
    text.and_then(|raw| detect_at(raw, now))
}

pub fn detect_event(
    event_data: &serde_json::Value,
    text: Option<&str>,
    now: DateTime<Utc>,
) -> Option<ProviderLimit> {
    let failure: Option<ProviderFailure> = event_data
        .get("failure")
        .and_then(|value| serde_json::from_value(value.clone()).ok());
    detect_from_failure(failure.as_ref(), text, now)
}

pub fn detect(text: &str) -> Option<ProviderLimit> {
    detect_at(text, Utc::now())
}

pub fn detect_at(text: &str, now: DateTime<Utc>) -> Option<ProviderLimit> {
    let haystack = text.to_lowercase().replace('\u{2019}', "'");
    let signal = match crate::worker_retry::quota_signal_in(&haystack) {
        Some("429") if !whole_429(&haystack) => None,
        found => found,
    }
    .or_else(|| hit_your_limit(&haystack).then_some("usage limit"))?;
    let kind = if matches!(signal, "overloaded" | "at capacity") {
        LimitKind::Capacity
    } else {
        LimitKind::Usage
    };
    Some(ProviderLimit {
        signal: signal.to_owned(),
        reset_at: parse_reset_at(&haystack, now),
        kind,
    })
}

fn parse_reset_at(haystack: &str, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    epoch_reset(haystack, now)
        .or_else(|| retry_after_reset(haystack, now))
        .or_else(|| wall_clock_reset(haystack, now))
        .filter(|reset| plausible(*reset, now))
}

fn epoch_reset(haystack: &str, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    let pattern = PATTERN.get_or_init(|| {
        Regex::new(r"(?:reset[s]?[_ ]?at|reset[s]?|retry[_ ]?at)\D{0,12}(\d{10})\b|\|(\d{10})\b")
            .expect("static pattern")
    });
    let captures = pattern.captures(haystack)?;
    let seconds: i64 = captures
        .get(1)
        .or_else(|| captures.get(2))?
        .as_str()
        .parse()
        .ok()?;
    let reset = Utc.timestamp_opt(seconds, 0).single()?;
    (reset > now).then_some(reset)
}

fn retry_after_reset(haystack: &str, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    let pattern = PATTERN.get_or_init(|| {
        Regex::new(
            r"retry[- ]?after\D{0,4}(\d{1,7})\s*(second|sec|s\b|minute|min|m\b|hour|hr|h\b)?",
        )
        .expect("static pattern")
    });
    let captures = pattern.captures(haystack)?;
    let amount: i64 = captures.get(1)?.as_str().parse().ok()?;
    let unit = captures
        .get(2)
        .map(|unit| unit.as_str())
        .unwrap_or("second");
    let delay = match unit.trim() {
        "minute" | "min" | "m" => Duration::minutes(amount),
        "hour" | "hr" | "h" => Duration::hours(amount),
        _ => Duration::seconds(amount),
    };
    Some(now + delay)
}

fn wall_clock_reset(haystack: &str, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    let pattern = PATTERN.get_or_init(|| {
        Regex::new(
            r"(?:try again|resets?|available again|back)\s*(?:at|on|in)?\s*(?:(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s*(?:(\d{4}),?\s*)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?:\s*\(([a-z_]+(?:/[a-z_+-]+){1,2})\))?",
        )
        .expect("static pattern")
    });
    let captures = pattern.captures(haystack)?;
    let hour: u32 = captures.get(4)?.as_str().parse().ok()?;
    if hour == 0 || hour > 12 {
        return None;
    }
    let minute: u32 = match captures.get(5) {
        Some(minute) => minute.as_str().parse().ok().filter(|minute| *minute < 60)?,
        None => 0,
    };
    let hour24 = match (hour, captures.get(6)?.as_str()) {
        (12, "am") => 0,
        (12, "pm") => 12,
        (hour, "pm") => hour + 12,
        (hour, _) => hour,
    };
    let date = match (captures.get(1), captures.get(2)) {
        (Some(month), Some(day)) => Some((
            month_number(month.as_str())?,
            day.as_str().parse::<u32>().ok()?,
            match captures.get(3) {
                Some(year) => Some(year.as_str().parse::<i32>().ok()?),
                None => None,
            },
        )),
        _ => None,
    };
    let clock = WallClock { date, hour: hour24, minute };
    match captures.get(7).and_then(|zone| named_zone(zone.as_str())) {
        Some(zone) => clock.next_after(&zone, now),
        None => clock.next_after(&Local, now),
    }
}

fn named_zone(lowered: &str) -> Option<chrono_tz::Tz> {
    chrono_tz::TZ_VARIANTS
        .iter()
        .find(|zone| zone.name().eq_ignore_ascii_case(lowered))
        .copied()
}

struct WallClock {
    date: Option<(u32, u32, Option<i32>)>,
    hour: u32,
    minute: u32,
}

impl WallClock {
    fn next_after<Z: TimeZone>(&self, zone: &Z, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
        let zoned_now = now.with_timezone(zone);
        match self.date {
            Some((month, day, Some(year))) => zoned_reset(zone, year, month, day, self.hour, self.minute),
            Some((month, day, None)) => {
                let dated = zoned_reset(zone, zoned_now.year(), month, day, self.hour, self.minute)?;
                if dated > now {
                    Some(dated)
                } else {
                    zoned_reset(zone, zoned_now.year() + 1, month, day, self.hour, self.minute)
                }
            }
            None => {
                let today = zoned_now.date_naive();
                let first = zoned_reset_on(zone, today, self.hour, self.minute)?;
                if first > now {
                    Some(first)
                } else {
                    zoned_reset_on(zone, today.succ_opt()?, self.hour, self.minute)
                }
            }
        }
    }
}

fn zoned_reset_on<Z: TimeZone>(zone: &Z, date: NaiveDate, hour: u32, minute: u32) -> Option<DateTime<Utc>> {
    zoned_reset(zone, date.year(), date.month(), date.day(), hour, minute)
}

fn zoned_reset<Z: TimeZone>(
    zone: &Z,
    year: i32,
    month: u32,
    day: u32,
    hour: u32,
    minute: u32,
) -> Option<DateTime<Utc>> {
    let zoned = zone.with_ymd_and_hms(year, month, day, hour, minute, 0).latest()?;
    Some(zoned.with_timezone(&Utc))
}

#[cfg(test)]
fn local_reset(year: i32, month: u32, day: u32, hour: u32, minute: u32) -> Option<DateTime<Utc>> {
    zoned_reset(&Local, year, month, day, hour, minute)
}

fn month_number(month: &str) -> Option<u32> {
    Some(match month {
        "jan" => 1,
        "feb" => 2,
        "mar" => 3,
        "apr" => 4,
        "may" => 5,
        "jun" => 6,
        "jul" => 7,
        "aug" => 8,
        "sep" => 9,
        "oct" => 10,
        "nov" => 11,
        "dec" => 12,
        _ => return None,
    })
}

fn plausible(reset: DateTime<Utc>, now: DateTime<Utc>) -> bool {
    reset > now && reset <= now + Duration::days(MAX_PLAUSIBLE_RESET_DAYS)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn now() -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 9, 6, 10, 0, 0).unwrap()
    }

    #[test]
    fn the_codex_usage_limit_frame_is_a_limit_with_its_stated_reset() {
        let limit = detect_at(
            "You've hit your usage limit. Try again at Sep 7th, 11:35 AM.",
            now(),
        )
        .expect("the frame that ran the loop must be recognised");
        assert_eq!(limit.signal, "usage limit");
        assert_eq!(
            limit.reset_at,
            Some(local_reset(2026, 9, 7, 11, 35).unwrap()),
            "the provider named a reset roughly 25 hours out, on its own clock"
        );
    }

    #[test]
    fn the_compaction_wrapped_limit_is_recognised_too() {
        let limit = detect_at(
            "Error running remote compact task: You've hit your usage limit. Try again at Sep 7th, 11:35 AM.",
            now(),
        )
        .expect("a limit is a limit whatever task hit it");
        assert_eq!(limit.signal, "usage limit");
    }

    #[test]
    fn claude_states_its_reset_as_an_epoch() {
        let reset = Utc.with_ymd_and_hms(2026, 9, 6, 15, 0, 0).unwrap();
        let limit = detect_at(
            &format!(
                "{{\"type\":\"rate_limit_error\",\"message\":\"usage limit reached\",\"resets_at\":{}}}",
                reset.timestamp()
            ),
            now(),
        )
        .expect("claude's typed rate limit must be recognised");
        assert_eq!(limit.reset_at, Some(reset));
    }

    #[test]
    fn claude_limit_banners_carry_the_epoch_after_a_pipe() {
        let reset = Utc.with_ymd_and_hms(2026, 9, 6, 18, 30, 0).unwrap();
        let limit = detect_at(
            &format!("Claude usage limit reached|{}", reset.timestamp()),
            now(),
        )
        .unwrap();
        assert_eq!(limit.reset_at, Some(reset));
    }

    #[test]
    fn opencode_states_a_delay_rather_than_an_instant() {
        let limit = detect_at(
            "Request failed: 429 Too Many Requests (retry-after: 900)",
            now(),
        )
        .expect("a bare 429 is still a limit");
        assert_eq!(limit.signal, "429");
        assert_eq!(limit.reset_at, Some(now() + Duration::seconds(900)));
    }

    #[test]
    fn an_unparseable_or_absent_reset_leaves_the_hint_empty() {
        for text in [
            "You've hit your usage limit.",
            "429 rate limit exceeded",
            "quota exceeded, contact your administrator",
        ] {
            let limit = detect_at(text, now()).expect("still a limit: {text}");
            assert_eq!(limit.reset_at, None, "{text}");
        }
    }

    #[test]
    fn a_dateless_year_rolls_forward_rather_than_landing_in_the_past() {
        let december = Utc.with_ymd_and_hms(2026, 12, 28, 9, 0, 0).unwrap();
        let limit = detect_at(
            "You've hit your usage limit. Try again at Jan 2nd, 9:00 AM.",
            december,
        )
        .unwrap();
        assert_eq!(limit.reset_at, Some(local_reset(2027, 1, 2, 9, 0).unwrap()));
    }

    #[test]
    fn a_bare_time_resolves_to_its_next_local_occurrence() {
        use chrono::Timelike;
        let limit = detect_at("usage limit reached, try again at 9:00 AM", now()).unwrap();
        let reset = limit.reset_at.expect("a bare time is still a hint");
        assert!(reset > now(), "a reset in the past is not a reset");
        assert!(
            reset <= now() + Duration::days(1) + Duration::hours(2),
            "the next 9am is at most a day away, DST included: {reset}"
        );
        let local = reset.with_timezone(&Local);
        assert_eq!((local.hour(), local.minute()), (9, 0), "{local}");
    }

    #[test]
    fn an_implausibly_distant_reset_is_discarded() {
        let limit = detect_at("usage limit reached; retry-after: 9000000 seconds", now()).unwrap();
        assert_eq!(limit.reset_at, None);
    }

    #[test]
    fn transient_network_faults_are_not_provider_limits() {
        for text in [
            "socket hang up",
            "ECONNRESET while streaming",
            "Provider process exited with code 1",
            "Refusing to create helper binaries under temporary dir",
        ] {
            assert_eq!(detect_at(text, now()), None, "{text}");
        }
    }

    #[test]
    fn eval_recorded_limit_frames() {
        use chrono::{Datelike, TimeZone};
        let corpus: serde_json::Value = serde_json::from_str(include_str!(
            "../../../testing/fixtures/limit-recovery/frames.json"
        ))
        .unwrap();
        let now: DateTime<Utc> = corpus["now"].as_str().unwrap().parse().unwrap();
        fn next_occurrence<Z: TimeZone>(zone: &Z, now: DateTime<Utc>, hour: u32, minute: u32) -> DateTime<Utc> {
            let start = now.with_timezone(zone).date_naive();
            (0..3)
                .filter_map(|offset| {
                    let date = start + Duration::days(offset);
                    zone.with_ymd_and_hms(date.year(), date.month(), date.day(), hour, minute, 0)
                        .latest()
                        .map(|instant| instant.with_timezone(&Utc))
                })
                .find(|instant| *instant > now)
                .unwrap()
        }
        let (mut positives, mut recalled, mut false_positives, mut resets, mut resets_right) = (0, 0, 0, 0, 0);
        let mut failures = Vec::new();
        for case in corpus["cases"].as_array().unwrap() {
            let text = case["text"].as_str().unwrap();
            let got = detect_at(text, now);
            if !case["limit"].as_bool().unwrap() {
                if got.is_some() {
                    false_positives += 1;
                    failures.push(format!("false positive: {text}"));
                }
                continue;
            }
            positives += 1;
            let Some(limit) = got else {
                failures.push(format!("missed: {text}"));
                continue;
            };
            recalled += 1;
            let kind = if limit.kind == LimitKind::Usage { "usage" } else { "capacity" };
            if kind != case["kind"].as_str().unwrap() {
                failures.push(format!("kind {kind}: {text}"));
            }
            let reset = &case["reset"];
            let expected = if reset.is_null() {
                None
            } else if let Some(epoch) = reset["epoch"].as_i64() {
                Some(Utc.timestamp_opt(epoch, 0).unwrap())
            } else if let Some(after) = reset["afterSeconds"].as_i64() {
                Some(now + Duration::seconds(after))
            } else {
                let (hour, minute) = (reset["hour"].as_u64().unwrap() as u32, reset["minute"].as_u64().unwrap() as u32);
                let zone = reset["zone"].as_str().unwrap();
                Some(match (reset["year"].as_i64(), zone) {
                    (Some(year), "local") => Local
                        .with_ymd_and_hms(year as i32, reset["month"].as_u64().unwrap() as u32, reset["day"].as_u64().unwrap() as u32, hour, minute, 0)
                        .latest()
                        .unwrap()
                        .with_timezone(&Utc),
                    (None, "local") => next_occurrence(&Local, now, hour, minute),
                    (None, named) => next_occurrence(&named.parse::<chrono_tz::Tz>().unwrap(), now, hour, minute),
                    (Some(_), named) => panic!("dated case in a named zone is not in the corpus: {named}"),
                })
            };
            if expected.is_some() {
                resets += 1;
            }
            if limit.reset_at == expected {
                if expected.is_some() {
                    resets_right += 1;
                }
            } else {
                failures.push(format!("reset {:?} != {:?}: {text}", limit.reset_at, expected));
            }
        }
        eprintln!(
            "limit-frame eval: recall {recalled}/{positives}, false positives {false_positives}, resets {resets_right}/{resets}"
        );
        assert!(failures.is_empty(), "{failures:#?}");
        assert_eq!(recalled, positives);
        assert_eq!(false_positives, 0);
        assert_eq!(resets_right, resets);
    }

    fn typed_failure(
        category: FailureCategory,
        code: Option<&str>,
        reason: Option<&str>,
    ) -> ProviderFailure {
        ProviderFailure {
            category,
            reason: reason.map(str::to_owned),
            code: code.map(str::to_owned),
            vendor: None,
            retryable: false,
            explanation: None,
            learn_more_url: None,
            source: FailureSource::Typed,
        }
    }

    #[test]
    fn typed_usage_and_rate_limits_are_detected_regardless_of_wording() {
        let reset = Utc.with_ymd_and_hms(2026, 9, 6, 15, 0, 0).unwrap();
        let usage = typed_failure(FailureCategory::UsageLimit, Some("usageLimitExceeded"), None);
        let detected = detect_from_failure(
            Some(&usage),
            Some(&format!("Account budget reached; resets_at={}", reset.timestamp())),
            now(),
        )
        .expect("typed usage limit must be detected even without English limit phrases");
        assert_eq!(detected.kind, LimitKind::Usage);
        assert_eq!(detected.signal, "usageLimitExceeded");
        assert_eq!(detected.reset_at, Some(reset));

        let rate = typed_failure(FailureCategory::RateLimit, Some("rateLimitExceeded"), None);
        let detected = detect_from_failure(Some(&rate), Some("Please slow down"), now())
            .expect("typed rate limit must be detected");
        assert_eq!(detected.kind, LimitKind::Usage);
        assert_eq!(detected.signal, "rateLimitExceeded");
        assert_eq!(detected.reset_at, None);

        let no_code = typed_failure(FailureCategory::UsageLimit, None, None);
        let detected = detect_from_failure(Some(&no_code), None, now())
            .expect("typed usage limit without code falls back to default signal");
        assert_eq!(detected.signal, "usage limit");
        assert_eq!(detected.kind, LimitKind::Usage);

        let capacity = typed_failure(FailureCategory::Capacity, Some("serverOverloaded"), None);
        let detected = detect_from_failure(Some(&capacity), Some("busy"), now())
            .expect("typed capacity must be detected as capacity");
        assert_eq!(detected.kind, LimitKind::Capacity);
        assert_eq!(detected.signal, "serverOverloaded");
    }

    #[test]
    fn typed_non_limit_failures_never_trigger_failover_even_with_quota_words() {
        let noisy_text = "You've hit your usage limit (429 rate limit exceeded, quota)";
        for category in [
            FailureCategory::SafetyBlock,
            FailureCategory::HarnessDenial,
            FailureCategory::Auth,
            FailureCategory::ContextFull,
            FailureCategory::OutputLimit,
            FailureCategory::ModelUnavailable,
            FailureCategory::ServerError,
            FailureCategory::Connection,
            FailureCategory::Aborted,
        ] {
            let failure = typed_failure(category, Some("typed_code"), None);
            assert_eq!(
                detect_from_failure(Some(&failure), Some(noisy_text), now()),
                None,
                "{category:?} must never trigger limit recovery"
            );
        }
    }

    #[test]
    fn billing_error_and_safety_block_never_trigger_recovery() {
        let billing = typed_failure(
            FailureCategory::UsageLimit,
            Some("billing_error"),
            Some("billing"),
        );
        assert_eq!(
            detect_from_failure(Some(&billing), Some("Credit balance is too low"), now()),
            None
        );
        let text_safety = ProviderFailure {
            source: FailureSource::Text,
            ..typed_failure(FailureCategory::SafetyBlock, None, Some("cyber"))
        };
        assert_eq!(
            detect_from_failure(
                Some(&text_safety),
                Some("Flagged for cyber risk; usage limit 429"),
                now()
            ),
            None
        );
        let unknown = typed_failure(FailureCategory::Unknown, Some("unknown"), None);
        assert!(
            detect_from_failure(Some(&unknown), Some("You've hit your usage limit."), now())
                .is_some()
        );
        let event_data = serde_json::json!({
            "failure": {
                "category": "usage_limit",
                "code": "sessionBudgetExceeded",
                "retryable": false,
                "source": "typed"
            }
        });
        let detected = detect_event(&event_data, Some("Session budget reached"), now())
            .expect("detect_event reads typed failure");
        assert_eq!(detected.signal, "sessionBudgetExceeded");
        assert_eq!(detected.kind, LimitKind::Usage);
    }

    mod fuzz {
        use super::super::*;
        use proptest::prelude::*;

        fn fuzz_cases(default: u32) -> u32 {
            std::env::var("PROPTEST_CASES").ok().and_then(|value| value.parse().ok()).unwrap_or(default)
        }

        fn any_now() -> impl Strategy<Value = DateTime<Utc>> {
            (946_684_800i64..3_786_912_000i64).prop_map(|seconds| Utc.timestamp_opt(seconds, 0).unwrap())
        }

        fn frame_text() -> impl Strategy<Value = String> {
            let pieces = prop::collection::vec(
                prop_oneof![
                    Just("You've hit your ".to_owned()),
                    Just("session limit".to_owned()),
                    Just(" · resets ".to_owned()),
                    Just("try again at ".to_owned()),
                    Just("retry-after: ".to_owned()),
                    Just("usage limit".to_owned()),
                    Just("429".to_owned()),
                    Just("overloaded".to_owned()),
                    Just("|".to_owned()),
                    Just(" (Asia/Tokyo)".to_owned()),
                    Just(" (Not/AZone)".to_owned()),
                    Just("Feb 30th, ".to_owned()),
                    Just("Sep 7th, 2026 ".to_owned()),
                    Just("am".to_owned()),
                    Just("pm".to_owned()),
                    Just(":".to_owned()),
                    "[0-9]{1,11}",
                    "\\PC{0,12}",
                ],
                0..12,
            );
            pieces.prop_map(|pieces| pieces.concat())
        }

        proptest! {
            #![proptest_config(ProptestConfig { cases: fuzz_cases(4096), ..ProptestConfig::default() })]

            #[test]
            fn any_frame_yields_only_a_plausible_reset(text in frame_text(), now in any_now()) {
                if let Some(limit) = detect_at(&text, now) {
                    if let Some(reset) = limit.reset_at {
                        prop_assert!(reset > now, "{text:?} -> {reset} at {now}");
                        prop_assert!(reset <= now + Duration::days(MAX_PLAUSIBLE_RESET_DAYS), "{text:?} -> {reset}");
                    }
                }
            }

            #[test]
            fn arbitrary_text_never_panics(text in "\\PC{0,400}", now in any_now()) {
                let _ = detect_at(&text, now);
            }

            #[test]
            fn a_named_zone_reset_reads_back_on_that_zone_clock(hour in 1u32..=12, minute in 0u32..60, pm in any::<bool>(), now in any_now()) {
                use chrono::Timelike;
                let suffix = if pm { "pm" } else { "am" };
                let text = format!("You've hit your session limit · resets {hour}:{minute:02}{suffix} (Asia/Tokyo)");
                let limit = detect_at(&text, now).expect("a limit");
                let reset = limit.reset_at.expect("a reset");
                let tokyo = reset.with_timezone(&chrono_tz::Asia::Tokyo);
                let hour24 = match (hour, pm) { (12, false) => 0, (12, true) => 12, (hour, true) => hour + 12, (hour, false) => hour };
                prop_assert_eq!((tokyo.hour(), tokyo.minute()), (hour24, minute));
                prop_assert!(reset > now && reset <= now + Duration::hours(24));
            }

            #[test]
            fn typed_non_limit_never_returns_limit(
                category in prop::sample::select(vec![
                    FailureCategory::SafetyBlock,
                    FailureCategory::HarnessDenial,
                    FailureCategory::Auth,
                    FailureCategory::ContextFull,
                    FailureCategory::OutputLimit,
                    FailureCategory::ModelUnavailable,
                    FailureCategory::ServerError,
                    FailureCategory::Connection,
                    FailureCategory::Aborted,
                ]),
                text in frame_text(),
                now in any_now(),
            ) {
                let failure = ProviderFailure {
                    category,
                    reason: None,
                    code: Some("typed".to_owned()),
                    vendor: None,
                    retryable: false,
                    explanation: None,
                    learn_more_url: None,
                    source: FailureSource::Typed,
                };
                prop_assert_eq!(detect_from_failure(Some(&failure), Some(&text), now), None);
            }
        }
    }
}
