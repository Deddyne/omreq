//! Per-operation measurements. No request strings or transport errors enter a
//! snapshot. A submission is a local event, never proof of server delivery.
use crate::error::{Error, lock};
use serde::Serialize;
use std::{sync::Mutex, time::Duration};
use tokio::time::Instant;

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Protocol {
    Http1,
    Http2,
    Http3,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Fallback {
    #[serde(rename = "h3-capacity")]
    Capacity,
    #[serde(rename = "h3-connect-limit")]
    ConnectLimit,
    #[serde(rename = "h3-connect-failed")]
    ConnectFailed,
    #[serde(rename = "h3-backoff")]
    Backoff,
    #[serde(rename = "h3-not-sent")]
    NotSent,
    #[serde(rename = "h3-rejected")]
    Rejected,
    #[serde(rename = "h3-idempotent")]
    Idempotent,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Timings {
    queue_ms: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    tcp_connect_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    quic_connect_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    first_send_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    headers_ms: Option<f64>,
    elapsed_ms: f64,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Snapshot {
    connection_attempts: u32,
    tcp_attempts: u32,
    quic_attempts: u32,
    http_attempts: u32,
    extra_http_attempts: u32,
    redirects: u32,
    protocols: Vec<Protocol>,
    fallback_reasons: Vec<Fallback>,
    timings: Timings,
}

pub(crate) struct Tracker {
    opened: Instant,
    data: Mutex<Snapshot>,
    collect: bool,
    max_connect: Option<u32>,
    max_extra_http: Option<u32>,
    tcp_denied: std::sync::atomic::AtomicBool,
}

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1000.0
}

impl Tracker {
    pub(crate) fn new(
        opened: Instant,
        collect: bool,
        max_connect: Option<u32>,
        max_extra_http: Option<u32>,
    ) -> Self {
        Self {
            opened,
            data: Mutex::default(),
            collect,
            max_connect,
            max_extra_http,
            tcp_denied: std::sync::atomic::AtomicBool::new(false),
        }
    }

    pub(crate) fn snapshot(&self) -> Snapshot {
        let mut data = lock(&self.data).clone();
        data.timings.elapsed_ms = ms(self.opened.elapsed());
        data
    }

    pub(crate) fn queued(&self, elapsed: Duration) {
        lock(&self.data).timings.queue_ms += ms(elapsed);
    }

    pub(crate) fn check_replay(&self) -> Result<(), Error> {
        if self
            .max_extra_http
            .is_some_and(|max| lock(&self.data).extra_http_attempts >= max)
        {
            return Err(Error::new(
                "ERR_ATTEMPT_LIMIT",
                "headers",
                "Repeat HTTP submission limit reached",
            ));
        }
        Ok(())
    }

    fn connect_limit() -> Error {
        Error::new(
            "ERR_ATTEMPT_LIMIT",
            "connect",
            "Connection attempt limit reached",
        )
    }

    pub(crate) fn check_connect(&self) -> Result<(), Error> {
        if self
            .max_connect
            .is_some_and(|max| lock(&self.data).connection_attempts >= max)
        {
            return Err(Self::connect_limit());
        }
        Ok(())
    }

    // Happy Eyeballs normally reports the first address failure. When a later
    // candidate was actually refused, report the exhausted budget instead.
    pub(crate) fn tcp_error(&self, error: Error) -> Error {
        if error.code == "ERR_CONNECT" && self.tcp_denied.load(std::sync::atomic::Ordering::Relaxed)
        {
            return Self::connect_limit();
        }
        error
    }

    fn attempt(&self, tcp: bool) -> Result<(), Error> {
        let mut data = lock(&self.data);
        if self
            .max_connect
            .is_some_and(|max| data.connection_attempts >= max)
        {
            if tcp {
                self.tcp_denied
                    .store(true, std::sync::atomic::Ordering::Relaxed);
            }
            return Err(Self::connect_limit());
        }
        data.connection_attempts += 1;
        if tcp {
            data.tcp_attempts += 1;
        } else {
            data.quic_attempts += 1;
        }
        Ok(())
    }

    pub(crate) fn quic_attempt(&self) -> Result<(), Error> {
        self.attempt(false)
    }

    pub(crate) fn quic_connected(&self, elapsed: Duration) {
        *lock(&self.data).timings.quic_connect_ms.get_or_insert(0.) += ms(elapsed);
    }

    pub(crate) fn submitted(&self, protocol: Protocol) {
        let mut data = lock(&self.data);
        if data.http_attempts > data.redirects + data.extra_http_attempts {
            data.extra_http_attempts += 1;
        }
        data.http_attempts += 1;
        if !self.collect {
            return;
        }
        data.protocols.push(protocol);
        data.timings
            .first_send_ms
            .get_or_insert_with(|| ms(self.opened.elapsed()));
    }

    pub(crate) fn headers(&self) {
        lock(&self.data).timings.headers_ms = Some(ms(self.opened.elapsed()));
    }

    pub(crate) fn redirect(&self) {
        let mut data = lock(&self.data);
        data.redirects += 1;
        data.timings.headers_ms = None;
    }

    pub(crate) fn fallback(&self, reason: Fallback) {
        if self.collect {
            lock(&self.data).fallback_reasons.push(reason);
        }
    }
}

impl wreq::socket::DialObserver for Tracker {
    fn check_connect(&self) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        Tracker::check_connect(self).map_err(Into::into)
    }

    fn connecting(&self) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        self.attempt(true).map_err(Into::into)
    }

    fn connected(&self, elapsed: Duration) {
        *lock(&self.data).timings.tcp_connect_ms.get_or_insert(0.) += ms(elapsed);
    }
}
