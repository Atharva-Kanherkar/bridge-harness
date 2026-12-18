use uuid::Uuid;

pub fn new_id() -> String {
    Uuid::now_v7().to_string()
}

#[derive(Debug, Clone)]
pub struct Hlc {
    device: String,
    last_millis: i64,
    counter: u32,
}

impl Hlc {
    pub fn new(device: impl Into<String>) -> Self {
        Self { device: device.into(), last_millis: 0, counter: 0 }
    }

    pub fn resume(device: impl Into<String>, newest: Option<&str>) -> Self {
        let mut clock = Self::new(device);
        if let Some((millis, counter)) = newest.and_then(parse) {
            clock.last_millis = millis;
            clock.counter = counter;
        }
        clock
    }

    pub fn tick(&mut self, wall_millis: i64) -> String {
        if wall_millis > self.last_millis {
            self.last_millis = wall_millis;
            self.counter = 0;
        } else {
            self.counter += 1;
        }
        format!("{:013}-{:06}-{}", self.last_millis, self.counter, self.device)
    }

    pub fn now(&mut self) -> String {
        self.tick(chrono::Utc::now().timestamp_millis())
    }

    pub fn observe(&mut self, stamp: &str, wall_millis: i64) {
        let Some((millis, counter)) = parse(stamp) else { return };
        if millis > wall_millis + MAX_AHEAD_MILLIS {
            return;
        }
        if (millis, counter) > (self.last_millis, self.counter) {
            self.last_millis = millis;
            self.counter = counter;
        }
    }
}

pub const MAX_AHEAD_MILLIS: i64 = 60_000;

fn parse(stamp: &str) -> Option<(i64, u32)> {
    let mut parts = stamp.splitn(3, '-');
    let millis = parts.next()?.parse().ok()?;
    let counter = parts.next()?.parse().ok()?;
    Some((millis, counter))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_uuidv7_and_time_ordered() {
        let first = new_id();
        std::thread::sleep(std::time::Duration::from_millis(2));
        let second = new_id();
        let parsed = Uuid::parse_str(&first).unwrap();
        assert_eq!(parsed.get_version_num(), 7);
        assert!(first < second, "{first} should sort before {second}");
    }

    #[test]
    fn hlc_is_monotonic_when_the_wall_clock_goes_back() {
        let mut clock = Hlc::new("dev1");
        let a = clock.tick(1_000);
        let b = clock.tick(1_000);
        let c = clock.tick(900);
        let d = clock.tick(1_200);
        assert!(a < b && b < c && c < d, "{a} {b} {c} {d}");
        assert!(d.starts_with("0000000001200-000000-"));

        let mut resumed = Hlc::resume("dev1", Some(&d));
        let e = resumed.tick(500);
        assert!(d < e, "a resumed clock must not reuse {d}: got {e}");
    }

    #[test]
    fn hlc_observes_a_remote_stamp() {
        let mut clock = Hlc::new("dev1");
        clock.tick(1_000);
        let remote = "0000000005000-000003-dev2";
        clock.observe(remote, 4_990);
        let next = clock.tick(1_001);
        assert!(remote < next.as_str(), "{next} should sort after {remote}");
        clock.observe("0000000000500-000000-dev2", 4_990);
        assert!(next < clock.tick(1_002));
        clock.observe("0009999999999-000000-dev2", 6_000);
        assert!(clock.tick(6_000).starts_with("0000000006000-"));
    }
}
