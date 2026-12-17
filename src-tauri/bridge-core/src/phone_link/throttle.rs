//! Failed sign-ins per address. Five within a minute shut the address out,
//! for 30 seconds the first time and twice as long each time after, up to 15
//! minutes. A success forgets the address. A shut-out address costs the Mac
//! one key agreement per try: its sign-in is answered `throttled`, sealed, and
//! never checked.

use std::collections::HashMap;
use std::net::IpAddr;
use std::time::{Duration, Instant};

pub(crate) const MAX_FAILURES: usize = 5;
pub(crate) const WINDOW: Duration = Duration::from_secs(60);
const FIRST_BLOCK: Duration = Duration::from_secs(30);
pub(crate) const MAX_BLOCK: Duration = Duration::from_secs(15 * 60);
/// Addresses remembered at once. Past it, the quietest are dropped first; a
/// flood of addresses cannot grow this without bound.
const MAX_ADDRESSES: usize = 4096;

#[derive(Default)]
pub(crate) struct Throttle {
    addresses: HashMap<IpAddr, Entry>,
}

#[derive(Default)]
struct Entry {
    failures: Vec<Instant>,
    blocked_until: Option<Instant>,
    /// Times this address was shut out; each one doubles the next.
    strikes: u32,
    last: Option<Instant>,
}

impl Throttle {
    /// May this address try now?
    pub(crate) fn allows(&self, address: IpAddr, now: Instant) -> bool {
        self.addresses.get(&address).and_then(|entry| entry.blocked_until).is_none_or(|until| now >= until)
    }

    pub(crate) fn failed(&mut self, address: IpAddr, now: Instant) {
        if self.addresses.len() >= MAX_ADDRESSES && !self.addresses.contains_key(&address) {
            self.forget_stale(now);
        }
        let entry = self.addresses.entry(address).or_default();
        entry.last = Some(now);
        entry.failures.retain(|at| now.duration_since(*at) < WINDOW);
        entry.failures.push(now);
        if entry.failures.len() >= MAX_FAILURES {
            let block = FIRST_BLOCK.saturating_mul(1u32 << entry.strikes.min(10)).min(MAX_BLOCK);
            entry.blocked_until = Some(now + block);
            entry.strikes = entry.strikes.saturating_add(1);
            entry.failures.clear();
        }
    }

    pub(crate) fn succeeded(&mut self, address: IpAddr) {
        self.addresses.remove(&address);
    }

    /// Drop addresses not shut out and quiet for a window; if that frees
    /// nothing, the one heard from longest ago.
    fn forget_stale(&mut self, now: Instant) {
        self.addresses.retain(|_, entry| {
            entry.blocked_until.is_some_and(|until| until > now)
                || entry.last.is_some_and(|last| now.duration_since(last) < WINDOW)
        });
        if self.addresses.len() >= MAX_ADDRESSES {
            if let Some(oldest) = self.addresses.iter().min_by_key(|(_, entry)| entry.last).map(|(address, _)| *address) {
                self.addresses.remove(&oldest);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn address() -> IpAddr {
        "192.168.1.20".parse().unwrap()
    }

    #[test]
    fn five_failures_in_a_minute_shut_the_address_out_with_growing_blocks() {
        let mut throttle = Throttle::default();
        let start = Instant::now();
        for i in 0..4 {
            throttle.failed(address(), start + Duration::from_secs(i));
            assert!(throttle.allows(address(), start + Duration::from_secs(i)));
        }
        throttle.failed(address(), start + Duration::from_secs(4));
        let at = start + Duration::from_secs(4);
        assert!(!throttle.allows(address(), at));
        assert!(!throttle.allows(address(), at + FIRST_BLOCK - Duration::from_millis(1)));
        assert!(throttle.allows(address(), at + FIRST_BLOCK));
        // The second time is twice as long.
        let again = at + FIRST_BLOCK;
        for _ in 0..MAX_FAILURES {
            throttle.failed(address(), again);
        }
        assert!(!throttle.allows(address(), again + FIRST_BLOCK));
        assert!(throttle.allows(address(), again + FIRST_BLOCK * 2));
        // Other addresses are not affected.
        assert!(throttle.allows("192.168.1.21".parse().unwrap(), again));
    }

    #[test]
    fn failures_spread_over_more_than_a_minute_never_block() {
        let mut throttle = Throttle::default();
        let start = Instant::now();
        for i in 0..20 {
            let at = start + Duration::from_secs(20 * i);
            throttle.failed(address(), at);
            assert!(throttle.allows(address(), at), "failure {i}");
        }
    }

    #[test]
    fn the_block_never_exceeds_fifteen_minutes() {
        let mut throttle = Throttle::default();
        let mut now = Instant::now();
        for _ in 0..20 {
            for _ in 0..MAX_FAILURES {
                throttle.failed(address(), now);
            }
            assert!(throttle.allows(address(), now + MAX_BLOCK));
            now += MAX_BLOCK;
        }
    }

    #[test]
    fn a_success_forgets_the_address() {
        let mut throttle = Throttle::default();
        let now = Instant::now();
        for _ in 0..MAX_FAILURES - 1 {
            throttle.failed(address(), now);
        }
        throttle.succeeded(address());
        throttle.failed(address(), now);
        assert!(throttle.allows(address(), now));
    }

    #[test]
    fn many_addresses_stay_bounded() {
        let mut throttle = Throttle::default();
        let now = Instant::now();
        for i in 0..(MAX_ADDRESSES as u32 + 100) {
            throttle.failed(IpAddr::from(i.to_be_bytes()), now);
        }
        assert!(throttle.addresses.len() <= MAX_ADDRESSES);
    }
}
