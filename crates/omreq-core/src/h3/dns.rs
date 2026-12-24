//! A minimal DNS client for HTTPS resource records (RFC 9460), which tell a browser that an
//! origin speaks HTTP/3 before its first connection. It asks the system's configured name
//! servers over UDP (`/etc/resolv.conf` on Unix, `GetAdaptersAddresses` on Windows).

use std::{
    net::{IpAddr, SocketAddr},
    time::Duration,
};

use tokio::net::UdpSocket;

const TYPE_HTTPS: u16 = 65;
const CLASS_IN: u16 = 1;
const KEY_MANDATORY: u16 = 0;
const KEY_ALPN: u16 = 1;
const KEY_PORT: u16 = 3;

/// What an HTTPS record says about HTTP/3 for a host.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct HttpsRecord {
    /// Target host if the record delegates to another domain (`None` for root `.`).
    pub(crate) target: Option<String>,
    /// The port HTTP/3 is offered on, `None` when no service record lists `h3`.
    pub(crate) h3_port: Option<u16>,
    pub(crate) ttl: u32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum ParseResult {
    /// Unrelated, truncated-header, or wrong transaction ID packet: keep waiting.
    Ignore,
    /// Matching transaction ID error or truncated response: stop waiting on this server.
    Error,
    Record(HttpsRecord),
}

/// Returns `true` for addresses that cannot or should not be queried as system DNS resolvers:
/// unspecified addresses, link-local IPv6 addresses (which require a scope ID), and Windows's
/// site-local IPv6 DNS placeholders (`fec0:0:0:ffff::1`..`3`).
#[cfg(any(windows, test))]
fn is_usable_dns_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => !v4.is_unspecified(),
        IpAddr::V6(v6) => {
            if v6.is_unspecified() || v6.is_unicast_link_local() {
                return false;
            }
            let seg = v6.segments();
            !(seg[0] == 0xfec0
                && seg[1] == 0
                && seg[2] == 0
                && seg[3] == 0xffff
                && seg[4] == 0
                && seg[5] == 0
                && seg[6] == 0
                && (1..=3).contains(&seg[7]))
        }
    }
}

/// Deduplicates and caps candidate DNS server IPs to at most 3 usable port-53 endpoints.
#[cfg(any(windows, test))]
fn collect_name_servers(ips: impl IntoIterator<Item = IpAddr>) -> Vec<SocketAddr> {
    let mut out = Vec::with_capacity(3);
    for ip in ips {
        if !is_usable_dns_ip(ip) {
            continue;
        }
        let addr = SocketAddr::new(ip, 53);
        if !out.contains(&addr) {
            out.push(addr);
            if out.len() == 3 {
                break;
            }
        }
    }
    out
}

/// Name servers from `/etc/resolv.conf` on Unix.
#[cfg(not(windows))]
pub(crate) fn system_name_servers() -> Vec<SocketAddr> {
    let Ok(text) = std::fs::read_to_string("/etc/resolv.conf") else {
        return Vec::new();
    };
    parse_resolv_conf(&text)
}

/// Name servers from active Windows network adapters via `GetAdaptersAddresses`.
#[cfg(windows)]
pub(crate) fn system_name_servers() -> Vec<SocketAddr> {
    use std::mem::size_of;
    use std::net::{Ipv4Addr, Ipv6Addr};
    use std::ptr;
    use windows_sys::Win32::{
        Foundation::{ERROR_BUFFER_OVERFLOW, ERROR_SUCCESS},
        NetworkManagement::{
            IpHelper::{
                GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_FRIENDLY_NAME, GAA_FLAG_SKIP_MULTICAST,
                GAA_FLAG_SKIP_UNICAST, GetAdaptersAddresses, IF_TYPE_SOFTWARE_LOOPBACK,
                IP_ADAPTER_ADDRESSES_LH,
            },
            Ndis::IfOperStatusUp,
        },
        Networking::WinSock::{AF_INET, AF_INET6, AF_UNSPEC, SOCKADDR_IN, SOCKADDR_IN6},
    };

    const MAX_BUF_BYTES: usize = 4 * 1024 * 1024;
    let flags = GAA_FLAG_SKIP_UNICAST
        | GAA_FLAG_SKIP_ANYCAST
        | GAA_FLAG_SKIP_MULTICAST
        | GAA_FLAG_SKIP_FRIENDLY_NAME;

    // Allocate as `Vec<u64>` so the buffer satisfies `IP_ADAPTER_ADDRESSES_LH` alignment.
    let mut buf_len: u32 = 16 * 1024;
    let mut buf: Vec<u64> = Vec::new();
    let mut succeeded = false;
    for _ in 0..4 {
        let bytes = usize::try_from(buf_len).unwrap_or(0);
        if bytes == 0 || bytes > MAX_BUF_BYTES {
            return Vec::new();
        }
        buf.resize(bytes.div_ceil(size_of::<u64>()), 0);
        // SAFETY: `buf` is aligned to 8 bytes and has capacity at least `buf_len` bytes.
        let status = unsafe {
            GetAdaptersAddresses(
                AF_UNSPEC as u32,
                flags,
                ptr::null_mut(),
                buf.as_mut_ptr().cast::<IP_ADAPTER_ADDRESSES_LH>(),
                &mut buf_len,
            )
        };
        if status == ERROR_SUCCESS {
            succeeded = true;
            break;
        }
        if status != ERROR_BUFFER_OVERFLOW {
            return Vec::new();
        }
    }
    if !succeeded {
        return Vec::new();
    }

    let mut ips = Vec::new();
    let mut adapter = buf.as_ptr().cast::<IP_ADAPTER_ADDRESSES_LH>();
    while !adapter.is_null() {
        // SAFETY: `GetAdaptersAddresses` wrote a valid linked list inside `buf`.
        let current = unsafe { &*adapter };
        if current.OperStatus == IfOperStatusUp && current.IfType != IF_TYPE_SOFTWARE_LOOPBACK {
            let mut dns = current.FirstDnsServerAddress;
            while !dns.is_null() {
                // SAFETY: `FirstDnsServerAddress` list entries live inside `buf`.
                let entry = unsafe { &*dns };
                let sa = entry.Address.lpSockaddr;
                let sa_len = usize::try_from(entry.Address.iSockaddrLength).unwrap_or(0);
                if !sa.is_null() && sa_len >= size_of::<u16>() {
                    // SAFETY: `sa` points to a Windows `SOCKADDR` of length `sa_len`;
                    // `read_unaligned` avoids any alignment assumptions on provider buffers.
                    let family = unsafe { ptr::read_unaligned(sa.cast::<u16>()) };
                    if family == AF_INET && sa_len >= size_of::<SOCKADDR_IN>() {
                        let sin = unsafe { ptr::read_unaligned(sa.cast::<SOCKADDR_IN>()) };
                        let octets = unsafe { sin.sin_addr.S_un.S_addr.to_ne_bytes() };
                        ips.push(IpAddr::V4(Ipv4Addr::from(octets)));
                    } else if family == AF_INET6 && sa_len >= size_of::<SOCKADDR_IN6>() {
                        let sin6 = unsafe { ptr::read_unaligned(sa.cast::<SOCKADDR_IN6>()) };
                        let scope = unsafe { sin6.Anonymous.sin6_scope_id };
                        if scope == 0 {
                            let octets = unsafe { sin6.sin6_addr.u.Byte };
                            ips.push(IpAddr::V6(Ipv6Addr::from(octets)));
                        }
                    }
                }
                dns = entry.Next;
            }
        }
        adapter = current.Next;
    }
    collect_name_servers(ips)
}

#[cfg(any(not(windows), test))]
fn parse_resolv_conf(text: &str) -> Vec<SocketAddr> {
    text.lines()
        .filter_map(|line| {
            let uncommented = line.split(['#', ';']).next()?.trim();
            let mut parts = uncommented.split_whitespace();
            if parts.next()? != "nameserver" {
                return None;
            }
            let addr = parts.next()?;
            // Link-local IPv6 zone IDs (`%eth0`) cannot be represented in `SocketAddr::new`
            // without a scope ID; skip them rather than stripping the zone.
            if addr.contains('%') {
                return None;
            }
            addr.parse::<IpAddr>().ok()
        })
        .map(|ip| SocketAddr::new(ip, 53))
        .take(3)
        .collect()
}

fn query(id: u16, host: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(64 + host.len());
    out.extend_from_slice(&id.to_be_bytes());
    // Recursion desired; one question; one additional record (EDNS).
    out.extend_from_slice(&[0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 1]);
    for label in host.trim_end_matches('.').split('.') {
        if label.is_empty() || label.len() > 63 {
            return None;
        }
        out.push(label.len() as u8);
        out.extend_from_slice(label.as_bytes());
    }
    out.push(0);
    out.extend_from_slice(&TYPE_HTTPS.to_be_bytes());
    out.extend_from_slice(&CLASS_IN.to_be_bytes());
    // OPT pseudo-record: root name, type 41, 1232-byte UDP payload, no flags.
    out.extend_from_slice(&[0, 0, 41, 0x04, 0xd0, 0, 0, 0, 0, 0, 0]);
    Some(out)
}

/// Skips a possibly compressed name, returning the offset after it.
fn skip_name(message: &[u8], mut at: usize) -> Option<usize> {
    loop {
        let length = *message.get(at)?;
        match length & 0xc0 {
            0xc0 => return message.get(at + 1).map(|_| at + 2),
            0x00 if length == 0 => return Some(at + 1),
            0x00 => {
                let next = at.checked_add(1 + length as usize)?;
                if next > message.len() {
                    return None;
                }
                at = next;
            }
            _ => return None,
        }
    }
}

/// Reads an uncompressed TargetName inside SVCB/HTTPS RDATA (RFC 9460 section 2.2).
/// Returns `(None, next_offset)` for the root label `.`, or `(Some(domain), next_offset)`.
fn read_target_name(data: &[u8], mut at: usize) -> Option<(Option<String>, usize)> {
    let mut labels = Vec::new();
    loop {
        let length = *data.get(at)?;
        if length == 0 {
            at += 1;
            break;
        }
        if length & 0xc0 != 0 {
            return None;
        }
        let end = at.checked_add(1 + length as usize)?;
        let label = std::str::from_utf8(data.get(at + 1..end)?).ok()?;
        if !label
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return None;
        }
        labels.push(label);
        at = end;
        if labels.len() > 127 {
            return None;
        }
    }
    let target = if labels.is_empty() {
        None
    } else {
        Some(labels.join("."))
    };
    Some((target, at))
}

fn u16_at(message: &[u8], at: usize) -> Option<u16> {
    Some(u16::from_be_bytes(
        message.get(at..at + 2)?.try_into().ok()?,
    ))
}

fn parse(message: &[u8], id: u16) -> ParseResult {
    if message.len() < 12 || u16_at(message, 0) != Some(id) || message[2] & 0x80 == 0 {
        return ParseResult::Ignore;
    }
    // Truncated, or an error other than "no such name".
    let rcode = message[3] & 0x0f;
    if message[2] & 0x02 != 0 || (rcode != 0 && rcode != 3) {
        return ParseResult::Error;
    }
    let Some(questions) = u16_at(message, 4) else {
        return ParseResult::Error;
    };
    let Some(answers) = u16_at(message, 6) else {
        return ParseResult::Error;
    };
    let mut at = 12;
    for _ in 0..questions {
        let Some(next) = skip_name(message, at).and_then(|o| o.checked_add(4)) else {
            return ParseResult::Error;
        };
        if next > message.len() {
            return ParseResult::Error;
        }
        at = next;
    }
    let mut record = HttpsRecord {
        target: None,
        h3_port: None,
        ttl: 300,
    };
    let mut candidates: Vec<(u16, Option<String>, u16, u32)> = Vec::new();
    for _ in 0..answers {
        let Some(after_name) = skip_name(message, at) else {
            return ParseResult::Error;
        };
        at = after_name;
        let Some(kind) = u16_at(message, at) else {
            return ParseResult::Error;
        };
        let Some(class) = u16_at(message, at + 2) else {
            return ParseResult::Error;
        };
        let Some(ttl) = message
            .get(at + 4..at + 8)
            .and_then(|s| s.try_into().ok())
            .map(u32::from_be_bytes)
        else {
            return ParseResult::Error;
        };
        let Some(length) = u16_at(message, at + 8).map(usize::from) else {
            return ParseResult::Error;
        };
        let Some(data) = message.get(at + 10..at + 10 + length) else {
            return ParseResult::Error;
        };
        at += 10 + length;
        if kind != TYPE_HTTPS || class != CLASS_IN {
            continue;
        }
        let Some(priority) = u16_at(data, 0) else {
            continue;
        };
        // AliasMode records point elsewhere; only ServiceMode records carry parameters.
        if priority == 0 {
            continue;
        }
        let Some((target, mut cursor)) = read_target_name(data, 2) else {
            continue;
        };
        let mut h3 = false;
        let mut port = None;
        let mut malformed = false;
        let mut mandatory_unsupported = false;
        while cursor < data.len() {
            let Some(key) = u16_at(data, cursor) else {
                malformed = true;
                break;
            };
            let Some(len) = u16_at(data, cursor + 2).map(usize::from) else {
                malformed = true;
                break;
            };
            let Some(value) = data.get(cursor + 4..cursor + 4 + len) else {
                malformed = true;
                break;
            };
            cursor += 4 + len;
            match key {
                KEY_MANDATORY => {
                    if value.is_empty() || value.len() % 2 != 0 {
                        malformed = true;
                        break;
                    }
                    for pair in value.as_chunks::<2>().0 {
                        let req = u16::from_be_bytes([pair[0], pair[1]]);
                        if !matches!(req, KEY_ALPN | KEY_PORT) {
                            mandatory_unsupported = true;
                        }
                    }
                }
                KEY_ALPN => {
                    let mut i = 0;
                    while i < value.len() {
                        let n = value[i] as usize;
                        if n == 0 || i + 1 + n > value.len() {
                            malformed = true;
                            break;
                        }
                        if &value[i + 1..i + 1 + n] == b"h3" {
                            h3 = true;
                        }
                        i += 1 + n;
                    }
                    if malformed {
                        break;
                    }
                }
                KEY_PORT => {
                    if value.len() != 2 {
                        malformed = true;
                        break;
                    }
                    let p = u16::from_be_bytes([value[0], value[1]]);
                    if p == 0 {
                        malformed = true;
                        break;
                    }
                    port = Some(p);
                }
                _ => {}
            }
        }
        if malformed || mandatory_unsupported {
            continue;
        }
        record.ttl = ttl;
        if h3 {
            candidates.push((priority, target, port.unwrap_or(443), ttl));
        }
    }
    if let Some((_, target, port, ttl)) = candidates.into_iter().min_by_key(|(p, _, _, _)| *p) {
        record.target = target;
        record.h3_port = Some(port);
        record.ttl = ttl;
    }
    ParseResult::Record(record)
}

/// Looks up the HTTPS record of `host`, asking every name server at once and taking the first
/// useful answer within `timeout`. `None` when no name server answered usefully.
pub(crate) async fn lookup(
    servers: &[SocketAddr],
    host: &str,
    timeout: Duration,
) -> Option<HttpsRecord> {
    let mut id = [0u8; 2];
    btls::rand::rand_bytes(&mut id).ok()?;
    let id = u16::from_ne_bytes(id);
    let message = query(id, host)?;
    let mut queries = tokio::task::JoinSet::new();
    for server in servers.iter().copied() {
        let message = message.clone();
        queries.spawn(async move {
            let bind: SocketAddr = if server.is_ipv4() {
                ([0, 0, 0, 0], 0).into()
            } else {
                (std::net::Ipv6Addr::UNSPECIFIED, 0).into()
            };
            let socket = UdpSocket::bind(bind).await.ok()?;
            socket.connect(server).await.ok()?;
            socket.send(&message).await.ok()?;
            let mut buf = vec![0u8; 4096];
            loop {
                let n = socket.recv(&mut buf).await.ok()?;
                match parse(&buf[..n], id) {
                    ParseResult::Record(record) => return Some(record),
                    ParseResult::Error => return None,
                    ParseResult::Ignore => continue,
                }
            }
        });
    }
    // Dropping the set aborts the queries still waiting.
    tokio::time::timeout(timeout, async {
        while let Some(answer) = queries.join_next().await {
            if let Ok(Some(record)) = answer {
                return Some(record);
            }
        }
        None
    })
    .await
    .ok()
    .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn answer(id: u16, rdata: &[u8]) -> Vec<u8> {
        let mut out = query(id, "example.com").unwrap();
        out[2] = 0x81;
        out[3] = 0x80;
        out[7] = 1; // one answer
        out[11] = 0; // drop the OPT record count
        let question_end = out.len() - 11;
        out.truncate(question_end);
        out.extend_from_slice(&[0xc0, 0x0c, 0, 65, 0, 1, 0, 0, 0x0e, 0x10]);
        out.extend_from_slice(&(rdata.len() as u16).to_be_bytes());
        out.extend_from_slice(rdata);
        out
    }

    #[tokio::test]
    async fn concurrent_https_discovery_sends_one_query_per_client() {
        use super::super::{Http3, Mode};
        let profile: serde_json::Value =
            serde_json::from_str(include_str!("../../../../profiles/chrome-159-windows.json"))
                .unwrap();
        let config = serde_json::from_value(serde_json::json!({
            "maxActiveOperations":64, "maxQueuedOperations":64,
            "maxActivePerOrigin":64, "maxConnections":64,
            "maxConnectionsPerOrigin":64, "maxAggregateBufferedResponseBytes":1048576,
            "connectMs":3000
        }))
        .unwrap();
        let socket = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let url = url::Url::parse("https://example.com/").unwrap();
        for _ in 0..2 {
            let mut h3 = Http3::new(
                &profile["transport"]["http3"],
                Mode::Auto,
                &config,
                Default::default(),
            )
            .unwrap();
            h3.name_servers = vec![socket.local_addr().unwrap()];
            let mut received = 0;
            let mut message = [0; 512];
            let queries =
                futures_util::future::join_all((0..32).map(|_| h3.alternative(&url, None)));
            tokio::pin!(queries);
            let results = loop {
                tokio::select! {
                    results = &mut queries => break results,
                    packet = socket.recv_from(&mut message) => {
                        let (n,peer) = packet.unwrap();
                        assert!(n > 12);
                        received+=1;
                        let id = u16::from_be_bytes([message[0],message[1]]);
                        let reply = answer(id,&[0,1,0,0,1,0,3,2,b'h',b'3']);
                        socket.send_to(&reply,peer).await.unwrap();
                    }
                }
            };
            assert_eq!(results, vec![Some(("example.com".to_owned(), 443)); 32]);
            assert_eq!(received, 1, "UDP queries for 32 simultaneous misses");
        }
    }

    #[test]
    fn parses_h3_service_records() {
        // priority 1, target ".", alpn ["h3", "h2"], port 8443.
        let rdata = [
            0, 1, 0, 0, 1, 0, 6, 2, b'h', b'3', 2, b'h', b'2', 0, 3, 0, 2, 0x20, 0xfb,
        ];
        assert_eq!(
            parse(&answer(7, &rdata), 7),
            ParseResult::Record(HttpsRecord {
                target: None,
                h3_port: Some(8443),
                ttl: 3600,
            })
        );
        // Non-root TargetName `cdn.example.com.`.
        let delegated = [
            0, 1, 3, b'c', b'd', b'n', 7, b'e', b'x', b'a', b'm', b'p', b'l', b'e', 3, b'c', b'o',
            b'm', 0, 0, 1, 0, 3, 2, b'h', b'3',
        ];
        assert_eq!(
            parse(&answer(7, &delegated), 7),
            ParseResult::Record(HttpsRecord {
                target: Some("cdn.example.com".into()),
                h3_port: Some(443),
                ttl: 3600,
            })
        );
        // Unsupported mandatory key (e.g. key 5 = ech) skips the record.
        let unsupported_mandatory = [0, 1, 0, 0, 0, 0, 2, 0, 5, 0, 1, 0, 3, 2, b'h', b'3'];
        assert_eq!(
            parse(&answer(7, &unsupported_mandatory), 7),
            ParseResult::Record(HttpsRecord {
                target: None,
                h3_port: None,
                ttl: 300,
            })
        );
        // Port 0 is rejected.
        let port_zero = [0, 1, 0, 0, 1, 0, 3, 2, b'h', b'3', 0, 3, 0, 2, 0, 0];
        assert_eq!(
            parse(&answer(7, &port_zero), 7),
            ParseResult::Record(HttpsRecord {
                target: None,
                h3_port: None,
                ttl: 300,
            })
        );
        let h2_only = [0, 1, 0, 0, 1, 0, 3, 2, b'h', b'2'];
        assert_eq!(
            parse(&answer(7, &h2_only), 7),
            ParseResult::Record(HttpsRecord {
                target: None,
                h3_port: None,
                ttl: 3600,
            })
        );
        // Mismatched ID is ignored; matching ID with NOTIMP/TC returns Error immediately.
        assert_eq!(parse(&answer(7, &rdata), 8), ParseResult::Ignore);
        let mut notimp = answer(7, &rdata);
        notimp[3] = 0x84; // RCODE=4 (NOTIMP)
        assert_eq!(parse(&notimp, 7), ParseResult::Error);
        let mut truncated = answer(7, &rdata);
        truncated[2] |= 0x02; // TC=1
        assert_eq!(parse(&truncated, 7), ParseResult::Error);
        for short in [&[][..], &[0, 7], &[0, 7, 0x81, 0x80, 0, 1]] {
            assert_eq!(parse(short, 7), ParseResult::Ignore);
        }
    }

    #[test]
    fn parses_resolv_conf_comments_and_zones() {
        let conf = "\
# comment
nameserver 1.1.1.1 # inline comment
nameserver\t8.8.8.8 ; semicolon comment
nameserver fe80::1%eth0
nameserverfoo 9.9.9.9
nameserver 2606:4700:4700::1111
";
        let servers = parse_resolv_conf(conf);
        assert_eq!(
            servers,
            vec![
                "1.1.1.1:53".parse().unwrap(),
                "8.8.8.8:53".parse().unwrap(),
                "[2606:4700:4700::1111]:53".parse().unwrap(),
            ]
        );
    }

    #[test]
    fn filters_windows_placeholder_and_unusable_dns_ips() {
        let ips: Vec<IpAddr> = vec![
            "0.0.0.0".parse().unwrap(),
            "::".parse().unwrap(),
            "fe80::1".parse().unwrap(),
            "fec0:0:0:ffff::1".parse().unwrap(),
            "fec0:0:0:ffff::2".parse().unwrap(),
            "fec0:0:0:ffff::3".parse().unwrap(),
            "1.1.1.1".parse().unwrap(),
            "1.1.1.1".parse().unwrap(),
            "2606:4700:4700::1111".parse().unwrap(),
            "8.8.8.8".parse().unwrap(),
            "9.9.9.9".parse().unwrap(),
        ];
        assert_eq!(
            collect_name_servers(ips),
            vec![
                "1.1.1.1:53".parse().unwrap(),
                "[2606:4700:4700::1111]:53".parse().unwrap(),
                "8.8.8.8:53".parse().unwrap(),
            ]
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_system_name_servers_returns_valid_endpoints() {
        let servers = system_name_servers();
        assert!(servers.len() <= 3);
        for server in servers {
            assert_eq!(server.port(), 53);
            assert!(is_usable_dns_ip(server.ip()));
        }
    }
}
