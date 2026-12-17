//! Where a phone on the same network can reach this Mac: its private IPv4
//! addresses, its Tailscale address, and its Bonjour name. Never a public
//! address: the listener is for the local network, and the relay is how a
//! phone reaches the Mac from anywhere else.

use std::net::Ipv4Addr;

/// At most this many go in a pairing offer (the phone tries them in order).
pub(crate) const MAX_ENDPOINTS: usize = 8;

/// `ws://` addresses for `port`, the likeliest to answer first.
pub(crate) fn endpoints(port: u16) -> Vec<String> {
    let mut endpoints: Vec<String> =
        listen_addresses().into_iter().map(|address| format!("ws://{address}:{port}")).collect();
    if let Some(name) = bonjour_name() {
        endpoints.push(format!("ws://{name}:{port}"));
    }
    endpoints.truncate(MAX_ENDPOINTS);
    endpoints
}

/// This Mac's private and Tailscale addresses, the likeliest to answer
/// first: what an offer names, and so all the listener binds. The `.local`
/// name resolves to one of them.
pub(crate) fn listen_addresses() -> Vec<Ipv4Addr> {
    let mut addresses: Vec<Ipv4Addr> = interface_addresses().into_iter().filter(|address| rank(*address) < 3).collect();
    addresses.sort_by_key(|address| (rank(*address), *address));
    addresses.dedup();
    addresses
}

/// 0 home and office ranges, 1 the 172.16/12 range Docker also uses, 2
/// Tailscale (`100.64.0.0/10`), 3 anything a phone should not be sent to.
pub(crate) fn rank(address: Ipv4Addr) -> u8 {
    let [a, b, ..] = address.octets();
    match (a, b) {
        (192, 168) | (10, _) => 0,
        (172, 16..=31) => 1,
        (100, 64..=127) => 2,
        _ => 3,
    }
}

fn interface_addresses() -> Vec<Ipv4Addr> {
    let mut found = Vec::new();
    let mut head: *mut libc::ifaddrs = std::ptr::null_mut();
    // SAFETY: getifaddrs fills `head` with a list it allocated, which is read
    // only while walking it and then released by the matching freeifaddrs.
    unsafe {
        if libc::getifaddrs(&mut head) != 0 {
            return found;
        }
        let mut cursor = head;
        while !cursor.is_null() {
            let entry = &*cursor;
            let up = entry.ifa_flags & (libc::IFF_UP as u32) != 0;
            let loopback = entry.ifa_flags & (libc::IFF_LOOPBACK as u32) != 0;
            if up && !loopback && !entry.ifa_addr.is_null() && i32::from((*entry.ifa_addr).sa_family) == libc::AF_INET {
                let socket = &*(entry.ifa_addr as *const libc::sockaddr_in);
                found.push(Ipv4Addr::from(u32::from_be(socket.sin_addr.s_addr)));
            }
            cursor = entry.ifa_next;
        }
        libc::freeifaddrs(head);
    }
    found
}

/// `name.local` when the host name is a Bonjour name made of letters,
/// digits and hyphens.
fn bonjour_name() -> Option<String> {
    let mut buffer = [0u8; 256];
    // SAFETY: the buffer is valid for its length and read up to the first NUL.
    if unsafe { libc::gethostname(buffer.as_mut_ptr().cast(), buffer.len()) } != 0 {
        return None;
    }
    let end = buffer.iter().position(|byte| *byte == 0)?;
    let host = std::str::from_utf8(&buffer[..end]).ok()?;
    let label = host.strip_suffix(".local")?;
    let valid = !label.is_empty()
        && label.len() <= 63
        && label.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        && !label.starts_with('-');
    valid.then(|| format!("{label}.local"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_private_and_tailscale_addresses_are_offered() {
        for (address, expected) in [
            ("192.168.1.4", 0),
            ("10.0.0.2", 0),
            ("172.20.0.1", 1),
            ("100.101.102.103", 2),
            ("100.63.0.1", 3),
            ("100.128.0.1", 3),
            ("8.8.8.8", 3),
            ("169.254.1.1", 3),
            ("127.0.0.1", 3),
            ("172.32.0.1", 3),
        ] {
            assert_eq!(rank(address.parse().unwrap()), expected, "{address}");
        }
    }

    #[test]
    fn the_listener_binds_only_what_an_offer_names() {
        let addresses = listen_addresses();
        assert!(addresses.iter().all(|address| rank(*address) < 3), "{addresses:?}");
        let offered = endpoints(4319);
        for address in addresses.iter().take(MAX_ENDPOINTS) {
            assert!(offered.contains(&format!("ws://{address}:4319")), "{address} bound but not offered");
        }
    }

    #[test]
    fn endpoints_are_websocket_addresses_with_the_port() {
        for endpoint in endpoints(4319) {
            assert!(endpoint.starts_with("ws://") && endpoint.ends_with(":4319"), "{endpoint}");
        }
    }
}
