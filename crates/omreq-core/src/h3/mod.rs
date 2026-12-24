//! HTTP/3 transport. A request goes over HTTP/3 when the profile has a `transport.http3`
//! block, no proxy carries the target and the origin is known to speak HTTP/3: from its DNS
//! HTTPS record or an earlier `Alt-Svc` header, like Chromium. When a QUIC connection cannot
//! be established in time the origin is marked broken for a while and the request goes over
//! TCP. With `httpVersion: "3"` every HTTPS request uses HTTP/3 and nothing falls back.

mod conn;
mod dns;
#[cfg(test)]
mod handshake_lab;
mod pool;
pub(crate) mod profile;
mod qpack;
mod socket;

use std::{
    collections::{BTreeMap, HashMap},
    net::{IpAddr, SocketAddr},
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use btls::x509::{X509, store::X509StoreBuilder};
use http::{HeaderMap, HeaderName, HeaderValue};
use quic::{ClientConfig, ConnectionId, Endpoint, EndpointConfig, crypto::btls::QuicClientConfig};
use tokio::sync::{Notify, OwnedSemaphorePermit, Semaphore};
use tokio_util::sync::CancellationToken;
use url::Url;

use self::{conn::H3Connection, profile::Http3Profile};
use crate::diagnostics::{Fallback, Tracker};
use crate::error::{Error, Result, lock};
use crate::resolver::{Lookups, Resolver};

/// How long an origin whose QUIC handshake failed is not tried again (Chromium starts at 5 min).
const BROKEN_FOR: Duration = Duration::from_secs(300);
/// How long a discovered (not required) HTTP/3 origin may take to handshake before the
/// request goes over TCP instead; UDP that is silently dropped gives no earlier signal.
const AUTO_HANDSHAKE: Duration = Duration::from_secs(3);
/// Upper bound on waiting for an HTTPS record before the first connection to a host.
const DNS_TIMEOUT: Duration = Duration::from_millis(1000);
/// Cache bounds; the oldest entries are dropped beyond them.
const MAX_HOSTS: usize = 4096;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Mode {
    /// HTTP/3 when the origin advertises it, with TCP as the fallback.
    Auto,
    /// HTTP/3 for every HTTPS request.
    Only,
}

#[derive(Clone)]
struct Alternative {
    host: Option<String>,
    port: u16,
    expires: Instant,
}

pub(crate) struct LeasedConnection {
    tracker: Option<Arc<Tracker>>,
    connection: Arc<H3Connection>,
    lease: pool::Lease,
}
type HttpsEndpoint = (Option<String>, u16);
type HttpsRecordCache = HashMap<String, (Instant, Option<HttpsEndpoint>)>;

/// Why a request did not get a response over HTTP/3.
pub(crate) enum SendError {
    /// No stream could be opened: the request was not sent and is handed back.
    NotSent(Error, Box<http::Request<wreq::Body>>),
    /// The peer explicitly guaranteed non-processing (RFC 9114 §4.1.1).
    Rejected(Error),
    /// Some request bytes may have been delivered before the connection failed.
    Ambiguous(Error),
    /// A timeout, an invalid response or a response already in progress.
    Failed(Error),
}

impl SendError {
    fn may_replay(&self, method: &http::Method) -> bool {
        match self {
            Self::Rejected(_) => true,
            Self::Ambiguous(_) => method.is_idempotent(),
            Self::NotSent(..) | Self::Failed(_) => false,
        }
    }

    pub(crate) fn can_fallback(&self, method: &http::Method, replayable: bool) -> bool {
        replayable && self.may_replay(method)
    }

    pub(crate) fn into_error(self, method: &http::Method) -> Error {
        match self {
            Self::Ambiguous(_) if !method.is_idempotent() => Error::new(
                "ERR_DELIVERY_UNKNOWN",
                "headers",
                "HTTP/3 connection lost after sending the request. The server may have processed it. The request was not retried.",
            ),
            Self::NotSent(error, _)
            | Self::Rejected(error)
            | Self::Ambiguous(error)
            | Self::Failed(error) => error,
        }
    }
}

pub(crate) struct Http3 {
    profile: Arc<Http3Profile>,
    tls: QuicClientConfig,
    mode: Mode,
    connect_timeout: Duration,
    pool: pool::Pool,
    sockets: Arc<Semaphore>,
    resolve: BTreeMap<String, Vec<IpAddr>>,
    name_servers: Vec<SocketAddr>,
    alt_svc: Mutex<HashMap<String, Alternative>>,
    https_records: Arc<Mutex<HttpsRecordCache>>,
    https_lookups: Lookups<Option<HttpsEndpoint>>,
    resolver: Resolver,
    broken: Mutex<HashMap<String, Instant>>,
    closed: CancellationToken,
    handshakes: AtomicUsize,
    drained: Notify,
}

struct HandshakeGuard(Arc<Http3>);
impl Drop for HandshakeGuard {
    fn drop(&mut self) {
        if self.0.handshakes.fetch_sub(1, Ordering::SeqCst) == 1 {
            self.0.drained.notify_waiters();
        }
    }
}

/// Trust roots for QUIC handshakes, built like the TCP client's: the trust store, the
/// Chromium roots the profile names as trust anchors, and extra PEM CAs.
fn roots(
    store: &str,
    ca: Option<&str>,
    anchors: &[String],
) -> Result<btls::x509::store::X509Store> {
    let certs: &[&[u8]] = &match store {
        "chromium" => chromium_roots::TLS_SERVER_ROOT_CERTS
            .iter()
            .map(|c| c.as_ref())
            .collect::<Vec<_>>(),
        _ => webpki_root_certs::TLS_SERVER_ROOT_CERTS
            .iter()
            .map(|c| c.as_ref())
            .chain(crate::profile_tls::advertised_roots(anchors))
            .collect(),
    };
    let failed = || {
        Error::new(
            "ERR_TLS",
            "configuration",
            "Trust roots could not be loaded",
        )
    };
    let mut builder = X509StoreBuilder::new().map_err(|_| failed())?;
    for der in certs {
        if let Ok(cert) = X509::from_der(der) {
            let _ = builder.add_cert(cert);
        }
    }
    if let Some(ca) = ca {
        let parsed = X509::stack_from_pem(ca.as_bytes()).map_err(|_| failed())?;
        if parsed.is_empty() {
            return Err(failed());
        }
        for cert in parsed {
            // Ignore duplicate-certificate errors when a custom CA bundle also carries
            // roots already loaded from the bundled or Chromium trust store.
            let _ = builder.add_cert(cert);
        }
    }
    Ok(builder.build())
}

impl Http3 {
    pub(crate) fn new(
        http3: &serde_json::Value,
        mode: Mode,
        config: &crate::client::ClientConfig,
        resolver: Resolver,
    ) -> Result<Self> {
        let profile = Arc::new(Http3Profile::new(http3));
        let store = roots(
            config.trust_store.as_deref().unwrap_or("bundled"),
            config.ca.as_deref(),
            &crate::profile_tls::trust_anchor_ids(&http3["tls"]),
        )?;
        let tls = profile.tls(&store)?;
        Ok(Self {
            profile,
            tls,
            mode,
            connect_timeout: conn::handshake_timeout(config.connect_ms),
            pool: pool::Pool::new(config.max_connections.max(1)),
            sockets: Arc::new(Semaphore::new(config.max_connections.max(1))),
            resolve: config.resolve.clone(),
            name_servers: dns::system_name_servers(),
            alt_svc: Mutex::new(HashMap::new()),
            https_records: Arc::default(),
            https_lookups: Lookups::default(),
            resolver,
            broken: Mutex::new(HashMap::new()),
            closed: CancellationToken::new(),
            handshakes: AtomicUsize::new(0),
            drained: Notify::new(),
        })
    }

    pub(crate) fn active_handshakes(&self) -> usize {
        self.handshakes.load(Ordering::SeqCst)
    }

    pub(crate) fn drained(&self) -> tokio::sync::futures::Notified<'_> {
        self.drained.notified()
    }

    /// Remembers the `Alt-Svc` of a response from `origin` (RFC 7838).
    pub(crate) fn observe(&self, url: &Url, headers: &HeaderMap) {
        if url.scheme() != "https" {
            return;
        }
        let values: Vec<&str> = headers
            .get_all(http::header::ALT_SVC)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .filter(|v| !v.trim().is_empty())
            .collect();
        if values.is_empty() {
            return;
        }
        let origin = url.origin().ascii_serialization();
        let combined = values.join(", ");
        match parse_alt_svc(&combined) {
            Some(Some(alternative)) => {
                let mut cache = lock(&self.alt_svc);
                if cache.len() >= MAX_HOSTS {
                    let now = Instant::now();
                    cache.retain(|_, alternative| alternative.expires > now);
                }
                if cache.len() >= MAX_HOSTS {
                    cache.clear();
                }
                cache.insert(origin, alternative);
            }
            // RFC 7838 section 3: a new Alt-Svc header (including `clear` or one without
            // `h3`) replaces any previously cached alternative for the origin.
            Some(None) | None => {
                lock(&self.alt_svc).remove(&origin);
            }
        }
    }

    /// Where HTTP/3 to this URL's origin is offered, if anywhere.
    async fn alternative(
        &self,
        url: &Url,
        tracker: Option<&Arc<Tracker>>,
    ) -> Option<(String, u16)> {
        let host = url.host_str()?.to_owned();
        let port = url.port_or_known_default()?;
        if self.mode == Mode::Only {
            return Some((host, port));
        }
        let origin = url.origin().ascii_serialization();
        let now = Instant::now();
        if self.is_broken(&origin) {
            if let Some(t) = tracker {
                t.fallback(Fallback::Backoff);
            }
            return None;
        }
        let resolved_pin = self.resolve.contains_key(&host.to_ascii_lowercase());
        if let Some(alternative) = lock(&self.alt_svc).get(&origin).cloned()
            && alternative.expires > now
        {
            // Do not let a remote Alt-Svc bypass an explicit `--resolve` host pin.
            if resolved_pin
                && alternative
                    .host
                    .as_deref()
                    .is_some_and(|alt| !alt.eq_ignore_ascii_case(&host))
            {
                return None;
            }
            return Some((alternative.host.unwrap_or(host), alternative.port));
        }
        // HTTPS records name the default port's service; other ports and IP literals have none.
        if port != 443
            || url
                .host()
                .is_some_and(|h| !matches!(h, url::Host::Domain(_)))
        {
            return None;
        }
        if resolved_pin || self.name_servers.is_empty() {
            return None;
        }
        let cached = lock(&self.https_records).get(&host).cloned();
        let h3_endpoint = match cached {
            Some((expires, endpoint)) if expires > now => endpoint,
            _ => {
                let timeout = DNS_TIMEOUT.min(self.connect_timeout);
                let servers = self.name_servers.clone();
                let cache = self.https_records.clone();
                let name = host.clone();
                self.https_lookups
                    .run(&host, async move {
                        // Another miss may have filled the cache before we joined.
                        if let Some((expires, endpoint)) = lock(&cache).get(&name).cloned()
                            && expires > Instant::now()
                        {
                            return endpoint;
                        }
                        let record = dns::lookup(&servers, &name, timeout).await;
                        let (ttl, endpoint) = match record {
                            Some(record) => (
                                record.ttl.clamp(60, 3600),
                                record.h3_port.map(|p| (record.target, p)),
                            ),
                            None => (60, None),
                        };
                        let mut cache = lock(&cache);
                        if cache.len() >= MAX_HOSTS {
                            cache.clear();
                        }
                        cache.insert(
                            name,
                            (
                                Instant::now() + Duration::from_secs(u64::from(ttl)),
                                endpoint.clone(),
                            ),
                        );
                        endpoint
                    })
                    .await
            }
        };
        h3_endpoint.map(|(target, p)| (target.unwrap_or(host), p))
    }

    /// Whether HTTP/3 to `origin` failed recently.
    fn is_broken(&self, origin: &str) -> bool {
        lock(&self.broken)
            .get(origin)
            .is_some_and(|until| *until > Instant::now())
    }

    /// Stops using HTTP/3 to the URL's origin for a while, like Chromium after a QUIC failure;
    /// TCP carries its requests.
    pub(crate) fn mark_broken(&self, url: &Url) {
        let now = Instant::now();
        let mut broken = lock(&self.broken);
        broken.retain(|_, until| *until > now);
        if broken.len() >= MAX_HOSTS {
            broken.clear();
        }
        broken.insert(url.origin().ascii_serialization(), now + BROKEN_FOR);
    }

    /// Whether a failed request falls back to TCP rather than failing.
    pub(crate) fn falls_back(&self) -> bool {
        self.mode == Mode::Auto
    }

    /// An HTTP/3 connection for the URL's origin, reused when one is open. `Ok(None)` means the
    /// request should go over TCP. A lease lasts until the response body is released.
    pub(crate) async fn connection(
        self: &Arc<Self>,
        url: &Url,
        tracker: Option<&Arc<Tracker>>,
    ) -> Result<Option<LeasedConnection>> {
        if self.closed.is_cancelled() {
            return Err(Error::new("ERR_CLIENT_CLOSED", "queue", "Client is closed"));
        }
        if url.scheme() != "https" {
            return Ok(None);
        }
        let Some((host, port)) = self.alternative(url, tracker).await else {
            return Ok(None);
        };
        if self.closed.is_cancelled() {
            return Err(Error::new("ERR_CLIENT_CLOSED", "queue", "Client is closed"));
        }
        let origin = url.origin().ascii_serialization();
        let key = format!("{origin} {host}:{port}");
        // Check before reserving a new origin. A reuse-only operation must
        // never evict another origin's connection to make room for a dial.
        let lease = if let Some(t) = tracker
            && let Err(error) = t.check_connect()
        {
            match self.pool.existing(&key, &self.closed)? {
                Some(lease) => lease,
                None if self.mode == Mode::Auto => {
                    t.fallback(Fallback::ConnectLimit);
                    return Ok(None);
                }
                None => return Err(error),
            }
        } else if let Some(lease) = self.pool.acquire(&key, self.mode, &self.closed).await? {
            lease
        } else {
            if let Some(t) = tracker {
                t.fallback(Fallback::Capacity);
            }
            // Local pressure says nothing about the origin's HTTP/3 support.
            return Ok(None);
        };
        let mut guard = lease.lock().await;
        if self.closed.is_cancelled() {
            return Err(Error::new("ERR_CLIENT_CLOSED", "queue", "Client is closed"));
        }
        if let Some(connection) = guard.as_ref()
            && connection.is_usable()
        {
            return Ok(Some(LeasedConnection {
                connection: connection.clone(),
                tracker: tracker.cloned(),
                lease,
            }));
        }
        // A request that waited on another one's failed handshake does not repeat it.
        if self.mode == Mode::Auto && self.is_broken(&origin) {
            if let Some(t) = tracker {
                t.fallback(Fallback::Backoff);
            }
            return Ok(None);
        }
        *guard = None;
        // Automatic discovery shares the outcome of an ongoing handshake even
        // if the initiating request is dropped. Strict mode owns its attempt.
        let abandoned = CancellationToken::new();
        let _cancel_on_drop = abandoned.clone().drop_guard();
        let this = self.clone();
        let url = url.clone();
        self.handshakes.fetch_add(1, Ordering::SeqCst);
        let handshake_guard = HandshakeGuard(self.clone());
        let tracker = tracker.cloned();
        let handshake = async move {
            let _handshake = handshake_guard;
            let server_name = url.host_str().unwrap_or_default().trim_matches(['[', ']']);
            let outcome = tokio::select! {
                biased;
                _ = this.closed.cancelled() => {
                    return Err(Error::new("ERR_CLIENT_CLOSED", "queue", "Client is closed"));
                }
                outcome = this.connect(server_name, &host, port, &abandoned, tracker.as_deref()) => outcome,
            };
            match outcome {
                Ok(None) => {
                    if let Some(t) = &tracker {
                        t.fallback(Fallback::Capacity);
                    }
                    Ok(None)
                }
                Ok(Some(connection)) => {
                    *guard = Some(connection.clone());
                    if this.closed.is_cancelled() {
                        *guard = None;
                        connection.close();
                        return Err(Error::new("ERR_CLIENT_CLOSED", "queue", "Client is closed"));
                    }
                    lock(&this.broken).remove(&url.origin().ascii_serialization());
                    Ok(Some(LeasedConnection {
                        connection,
                        lease,
                        tracker,
                    }))
                }
                Err(error) if this.mode == Mode::Auto && error.code == "ERR_ATTEMPT_LIMIT" => {
                    // Reuse of an already established TCP connection is still allowed.
                    if let Some(t) = &tracker {
                        t.fallback(Fallback::ConnectLimit);
                    }
                    Ok(None)
                }
                Err(_) if this.mode == Mode::Auto => {
                    if let Some(t) = &tracker {
                        t.fallback(Fallback::ConnectFailed);
                    }
                    this.mark_broken(&url);
                    Ok(None)
                }
                Err(error) => Err(error),
            }
        };
        if self.mode == Mode::Only {
            return handshake.await;
        }
        tokio::spawn(handshake).await.unwrap_or_else(|_| {
            Err(Error::new(
                "ERR_CONNECT",
                "connect",
                "QUIC connection task failed",
            ))
        })
    }

    async fn addresses(&self, host: &str, port: u16) -> Result<Vec<SocketAddr>> {
        let bare = host.trim_matches(['[', ']']);
        if let Ok(ip) = bare.parse::<IpAddr>() {
            return Ok(vec![SocketAddr::new(ip, port)]);
        }
        if let Some(ips) = self.resolve.get(&bare.to_ascii_lowercase()) {
            return Ok(ips.iter().map(|ip| SocketAddr::new(*ip, port)).collect());
        }
        let found = self
            .resolver
            .addresses(bare)
            .await
            .map_err(|_| Error::new("ERR_DNS", "connect", "DNS resolution failed"))?
            .iter()
            .copied()
            .map(|mut address| {
                address.set_port(port);
                address
            })
            .collect::<Vec<_>>();
        if found.is_empty() {
            return Err(Error::new("ERR_DNS", "connect", "DNS resolution failed"));
        }
        Ok(found)
    }

    async fn connect(
        &self,
        server_name: &str,
        host: &str,
        port: u16,
        abandoned: &CancellationToken,
        tracker: Option<&Tracker>,
    ) -> Result<Option<Arc<H3Connection>>> {
        if let Some(t) = tracker {
            t.check_connect()?;
        }
        let budget = match self.mode {
            Mode::Auto => self.connect_timeout.min(AUTO_HANDSHAKE),
            Mode::Only => self.connect_timeout,
        };
        let deadline = Instant::now() + budget;
        let timeout = || Error::new("ERR_TIMEOUT", "connect", "QUIC connection timed out");
        let addresses = tokio::time::timeout_at(deadline.into(), self.addresses(host, port))
            .await
            .map_err(|_| timeout())??;
        let addresses = &addresses[..addresses.len().min(32)];
        if attempt_budget(deadline, Instant::now(), addresses.len()).is_none() {
            return Err(timeout());
        }
        // A draining endpoint still owns its socket. Local pressure is not an origin failure.
        let permit =
            match tokio::time::timeout_at(deadline.into(), self.sockets.clone().acquire_owned())
                .await
            {
                Ok(Ok(permit)) => permit,
                _ if self.mode == Mode::Auto => return Ok(None),
                _ => return Err(timeout()),
            };
        if abandoned.is_cancelled() {
            return Ok(None);
        }
        // A single UDP endpoint can dial several remote addresses. Waiting
        // for a previous attempt's socket to drain can exhaust the deadline.
        let endpoint = self.endpoint(addresses, permit)?;
        let mut last = timeout();
        for (index, address) in addresses.iter().enumerate() {
            if abandoned.is_cancelled() {
                return Ok(None);
            }
            let attempt = attempt_budget(deadline, Instant::now(), addresses.len() - index)
                .ok_or_else(timeout)?;
            let started = if let Some(t) = tracker {
                t.quic_attempt()?;
                Some(Instant::now())
            } else {
                None
            };
            match tokio::time::timeout(
                attempt,
                self.connect_to(server_name, *address, endpoint.clone()),
            )
            .await
            {
                Ok(Ok(connection)) => {
                    if let (Some(t), Some(started)) = (tracker, started) {
                        t.quic_connected(started.elapsed());
                    }
                    return Ok(Some(connection));
                }
                Ok(Err(error)) => last = error,
                Err(_) => last = timeout(),
            }
        }
        Err(last)
    }

    fn endpoint(&self, addresses: &[SocketAddr], permit: OwnedSemaphorePermit) -> Result<Endpoint> {
        let failed = |message: &str| Error::new("ERR_CONNECT", "connect", message);
        let socket = socket::bind(addresses).map_err(|_| failed("UDP socket failed"))?;
        let mut endpoint_config =
            EndpointConfig::new(Arc::new(quic::crypto::btls::HmacKey::sha256()));
        endpoint_config
            .max_udp_payload_size(self.profile.max_udp_payload_size)
            .map_err(|_| failed("Invalid QUIC packet size"))?;
        endpoint_config.grease_quic_bit(false);
        let cid_length = self.profile.cid_length;
        endpoint_config.cid_generator(Arc::new(move || {
            Box::new(quic_proto::RandomConnectionIdGenerator::new(cid_length))
        }));
        let runtime = quic::default_runtime().ok_or_else(|| failed("No async runtime"))?;
        let socket = runtime
            .wrap_udp_socket(socket)
            .map_err(|_| failed("UDP socket failed"))?;
        Endpoint::new_with_abstract_socket(
            endpoint_config,
            None,
            socket::counted(socket, permit),
            runtime,
        )
        .map_err(|_| failed("QUIC endpoint failed"))
    }

    async fn connect_to(
        &self,
        server_name: &str,
        address: SocketAddr,
        endpoint: Endpoint,
    ) -> Result<Arc<H3Connection>> {
        let failed = |message: &str| Error::new("ERR_CONNECT", "connect", message);
        let mut client = ClientConfig::new(Arc::new(self.tls.clone()));
        client.transport_config(self.profile.transport.clone());
        let dcid_length = self.profile.initial_dcid_length;
        client.initial_dst_cid_provider(Arc::new(move || {
            let mut bytes = vec![0u8; dcid_length];
            btls::rand::rand_bytes(&mut bytes).expect("BoringSSL random bytes");
            ConnectionId::new(&bytes)
        }));
        let connecting = endpoint
            .connect_with(client, address, server_name)
            .map_err(|e| failed(&format!("QUIC connection failed: {e}")))?;
        let quic = connecting
            .await
            .map_err(|e| conn::connection_error(&e, "connect"))?;
        H3Connection::establish(endpoint, quic, self.profile.clone()).await
    }

    /// Sends one request over an established connection. `headers` are the request headers
    /// after profile ordering; connection-specific fields are dropped (RFC 9114 section 4.2).
    pub(crate) async fn send(
        &self,
        LeasedConnection {
            connection,
            lease,
            tracker,
        }: LeasedConnection,
        request: http::Request<wreq::Body>,
        order: impl FnOnce(&mut HeaderMap),
    ) -> std::result::Result<wreq::Response, SendError> {
        let streams = match connection.open().await {
            Ok(streams) => streams,
            Err(error) => return Err(SendError::NotSent(error, Box::new(request))),
        };
        let (parts, body) = request.into_parts();
        let mut headers = parts.headers;
        for name in [
            "connection",
            "keep-alive",
            "proxy-connection",
            "transfer-encoding",
            "upgrade",
            "host",
        ] {
            headers.remove(name);
        }
        if let Some(length) = http_body::Body::size_hint(&body).exact()
            && (length != 0
                || !matches!(
                    parts.method,
                    http::Method::GET
                        | http::Method::HEAD
                        | http::Method::DELETE
                        | http::Method::CONNECT
                ))
            && !headers.contains_key(http::header::CONTENT_LENGTH)
        {
            headers.insert(http::header::CONTENT_LENGTH, HeaderValue::from(length));
        }
        order(&mut headers);
        let ordered = ordered(headers);
        connection
            .send(
                streams,
                conn::RequestHead {
                    method: &parts.method,
                    uri: &parts.uri,
                    headers: ordered,
                },
                body,
                lease,
                tracker.as_deref(),
            )
            .await
            .map(|response| wreq::Response::from(response.map(wreq::Body::wrap)))
    }

    pub(crate) fn close(&self) {
        self.closed.cancel();
        self.pool.close();
    }

    pub(crate) fn evict_idle(&self) {
        self.pool.evict_idle();
    }

    pub(crate) fn open_connections(&self) -> usize {
        self.pool.open_connections()
    }
}

// Do not poll a new connection future at (or just beyond) its deadline:
// tokio's timeout can otherwise poll the future once before checking time.
fn attempt_budget(deadline: Instant, now: Instant, remaining: usize) -> Option<Duration> {
    let slice = deadline
        .checked_duration_since(now)?
        .checked_div(u32::try_from(remaining).ok()?)?;
    (!slice.is_zero()).then_some(slice)
}

/// Headers in map order with lowercase names (`HeaderMap` names are already lowercase).
fn ordered(headers: HeaderMap) -> Vec<(HeaderName, HeaderValue)> {
    let mut out = Vec::with_capacity(headers.len());
    let mut name = None;
    for (next, value) in headers {
        if let Some(next) = next {
            name = Some(next);
        }
        if let Some(name) = &name {
            out.push((name.clone(), value));
        }
    }
    out
}

/// Parses an `Alt-Svc` value: `Some(None)` for `clear`, `Some(Some(_))` for the first `h3`
/// alternative, `None` when it offers no HTTP/3.
fn parse_alt_svc(value: &str) -> Option<Option<Alternative>> {
    if value.trim().eq_ignore_ascii_case("clear") {
        return Some(None);
    }
    for entry in value.split(',') {
        let mut parts = entry.split(';').map(str::trim);
        let Some((protocol, authority)) = parts.next().and_then(|p| p.split_once('=')) else {
            continue;
        };
        if protocol.trim() != "h3" {
            continue;
        }
        let authority = authority.trim().trim_matches('"');
        let Some((host, port)) = authority.rsplit_once(':') else {
            continue;
        };
        let Ok(port) = port.parse::<u16>() else {
            continue;
        };
        if port == 0 {
            continue;
        }
        let host = if host.is_empty() {
            None
        } else {
            // Reject malformed hosts (e.g. unbracketed IPv6 like `h3="::1"`).
            if url::Host::parse(host).is_err() {
                continue;
            }
            Some(host.to_owned())
        };
        let mut max_age = 86400u64;
        for parameter in parts {
            if let Some(value) = parameter.strip_prefix("ma=")
                && let Ok(value) = value.trim_matches('"').parse()
            {
                max_age = value;
            }
        }
        return Some(Some(Alternative {
            host,
            port,
            expires: Instant::now() + Duration::from_secs(max_age.min(30 * 86400)),
        }));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn address_budget_never_launches_an_expired_or_empty_attempt() {
        let now = Instant::now();
        assert_eq!(attempt_budget(now, now, 1), None);
        assert_eq!(attempt_budget(now, now + Duration::from_nanos(1), 1), None);
        assert_eq!(attempt_budget(now + Duration::from_nanos(1), now, 2), None);
        assert_eq!(attempt_budget(now + Duration::from_secs(1), now, 0), None);
        assert_eq!(
            attempt_budget(now + Duration::from_millis(320), now, 32),
            Some(Duration::from_millis(10))
        );
    }

    #[test]
    fn replay_requires_both_delivery_evidence_and_a_reconstructable_body() {
        use http::Method;
        let error = || Error::new("ERR_HTTP_PROTOCOL", "headers", "closed");
        for method in [
            Method::GET,
            Method::HEAD,
            Method::DELETE,
            Method::PUT,
            Method::OPTIONS,
            Method::POST,
            Method::PATCH,
            Method::from_bytes(b"CUSTOM").unwrap(),
        ] {
            assert!(SendError::Rejected(error()).can_fallback(&method, true));
            assert!(!SendError::Rejected(error()).can_fallback(&method, false));
            assert_eq!(
                SendError::Ambiguous(error()).can_fallback(&method, true),
                matches!(
                    method,
                    Method::GET | Method::HEAD | Method::DELETE | Method::PUT | Method::OPTIONS
                )
            );
            assert!(!SendError::Ambiguous(error()).can_fallback(&method, false));
            assert!(!SendError::Failed(error()).can_fallback(&method, true));
        }
    }

    #[test]
    fn alt_svc_offers_h3() {
        let alt = parse_alt_svc(r#"h3=":443"; ma=86400, h3-29=":443""#)
            .unwrap()
            .unwrap();
        assert_eq!((alt.host, alt.port), (None, 443));
        let alt = parse_alt_svc(r#"h2="alt.example:443", h3="alt.example:8443"; ma=60"#)
            .unwrap()
            .unwrap();
        assert_eq!((alt.host.as_deref(), alt.port), (Some("alt.example"), 8443));
        assert!(parse_alt_svc("clear").unwrap().is_none());
        assert!(parse_alt_svc(r#"h2=":443""#).is_none());
        // Malformed earlier h3 entry does not abort scanning a valid later h3 entry.
        let recovered = parse_alt_svc(r#"h3="bad", h3=":0", h3="::1", h3="ok.example:443""#)
            .unwrap()
            .unwrap();
        assert_eq!(
            (recovered.host.as_deref(), recovered.port),
            (Some("ok.example"), 443)
        );
        // Port 0 and unbracketed IPv6 hosts are rejected.
        assert!(parse_alt_svc(r#"h3=":0""#).is_none());
        assert!(parse_alt_svc(r#"h3="::1""#).is_none());
    }
}
