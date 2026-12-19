use crate::error::{Error, Result};
use serde_json::{Value, json};
use std::{collections::HashSet, sync::Arc};
use wreq::header::{CONNECTION, COOKIE, HeaderMap, HeaderName, HeaderValue, OrigHeaderMap};
use wreq_proto::ext::OnPreserveHeaderCallback;
/// Header names the transport owns, rejected in every layer (profile, client
/// and request); mirrors `TRANSPORT_HEADERS` in `packages/omreq/src/headers.ts`.
pub const TRANSPORT_HEADERS: [&str; 8] = [
    "host",
    "connection",
    "keep-alive",
    "proxy-connection",
    "transfer-encoding",
    "upgrade",
    "proxy-authorization",
    "content-length",
];
/// Profiles describe a client, never a session: credentials are rejected too.
pub const PROFILE_ONLY_FORBIDDEN_HEADERS: [&str; 2] = ["cookie", "authorization"];
/// Limits on a complete header list (name plus value characters), shared with
/// `MAX_HEADER_PAIRS` / `MAX_HEADER_BYTES` in TypeScript.
pub const MAX_HEADER_PAIRS: usize = 200;
pub const MAX_HEADER_BYTES: usize = 65536;
/// Whether a header with lowercase `name` is transport-managed. `te` is allowed
/// only as `trailers`, the one value HTTP/2 permits.
pub fn is_transport_header(name: &str, value: &str) -> bool {
    TRANSPORT_HEADERS.contains(&name)
        || name == "te"
            // The characters JavaScript's String.prototype.trim removes within Latin-1.
            && !value
                .trim_matches(['\t', '\n', '\x0b', '\x0c', '\r', ' ', '\u{a0}'])
                .eq_ignore_ascii_case("trailers")
}
pub fn normalize_http1(input: &Value) -> Result<Value> {
    let order = input.get("headerOrder").cloned().unwrap_or(json!([]));
    let mut seen = HashSet::new();
    for name in order.as_array().expect("schema checked") {
        if !seen.insert(name.as_str().expect("schema checked").to_ascii_lowercase()) {
            return Err(Error::new(
                "ERR_PROFILE_INVALID",
                "configuration",
                "/transport/http1/headerOrder: duplicate header name",
            ));
        }
    }
    Ok(
        json!({"headerOrder":order,"keepAliveHeader":input["keepAliveHeader"].as_bool().unwrap_or(false),"omitDefaultPriority":input["omitDefaultPriority"].as_bool().unwrap_or(false)}),
    )
}
/// The HTTP/1 part of a normalized profile, parsed once per client.
pub struct Http1Profile {
    /// Profile header order, before names of the request's own order.
    order: OrigHeaderMap,
    /// Lowercase names in `order`.
    names: HashSet<String>,
    keep_alive: bool,
    omit_default_priority: bool,
}
impl Http1Profile {
    pub fn new(http1: &Value) -> Self {
        let mut order = OrigHeaderMap::new();
        let mut names = HashSet::new();
        for name in http1["headerOrder"].as_array().expect("normalized") {
            let name = name.as_str().expect("normalized");
            order.insert(name.to_owned());
            names.insert(name.to_ascii_lowercase());
        }
        Self {
            order,
            names,
            keep_alive: http1["keepAliveHeader"] == true,
            omit_default_priority: http1["omitDefaultPriority"] == true,
        }
    }
}
pub struct HeaderPolicy {
    h2: OrigHeaderMap,
    h1: OrigHeaderMap,
    keep_alive: bool,
    omit_priority: bool,
}
impl HeaderPolicy {
    pub fn new(order: OrigHeaderMap, http1: &Arc<Http1Profile>, overrides: &[String]) -> Self {
        let mut h1 = http1.order.clone();
        let mut seen = HashSet::new();
        for (name, _) in order.iter() {
            let name_str = name.as_str();
            if !http1.names.contains(name_str) && seen.insert(name_str.to_owned()) {
                h1.insert(name.clone());
            }
        }
        // When the caller did not place `cookie` explicitly, reserve Chrome's
        // wire slot for automatic jar cookies on HTTP/2 and HTTP/3: right before
        // `priority`, or right after `accept-language` / `accept-encoding`.
        // When no Cookie header is sent, OrigHeaderMap ignores the entry.
        let h2 = with_auto_cookie_slot(order);
        Self {
            h2,
            h1,
            keep_alive: http1.keep_alive,
            omit_priority: http1.omit_default_priority
                && !overrides.iter().any(|s| s.eq_ignore_ascii_case("priority")),
        }
    }
}
fn with_auto_cookie_slot(order: OrigHeaderMap) -> OrigHeaderMap {
    let names: Vec<HeaderName> = order.iter().map(|(name, _)| name.clone()).collect();
    if names.contains(&COOKIE) {
        return order;
    }
    let priority = HeaderName::from_static("priority");
    let accept_language = HeaderName::from_static("accept-language");
    let accept_encoding = HeaderName::from_static("accept-encoding");
    let insert_at = names
        .iter()
        .position(|name| name == priority)
        .or_else(|| {
            names
                .iter()
                .position(|name| name == accept_language)
                .map(|i| i + 1)
        })
        .or_else(|| {
            names
                .iter()
                .position(|name| name == accept_encoding)
                .map(|i| i + 1)
        });
    let Some(index) = insert_at else {
        return order;
    };
    let len = names.len();
    let mut updated = OrigHeaderMap::new();
    for (i, name) in names.into_iter().enumerate() {
        if i == index {
            updated.insert(COOKIE);
        }
        updated.insert(name);
    }
    if index >= len {
        updated.insert(COOKIE);
    }
    updated
}
impl HeaderPolicy {
    /// Orders headers as on HTTP/2, which HTTP/3 shares.
    pub fn order_h2(&self, headers: &mut HeaderMap) {
        self.h2.call(headers);
    }
}
impl OnPreserveHeaderCallback for HeaderPolicy {
    fn call(&self, headers: &mut HeaderMap) {
        self.h2.call(headers);
    }
    fn call_visit(
        &self,
        headers: &mut HeaderMap,
        dst: &mut dyn FnMut(&dyn AsRef<[u8]>, &HeaderValue),
    ) {
        // This callback is only used by the HTTP/1 serializer. H2 uses call().
        if self.keep_alive && !headers.contains_key(CONNECTION) {
            headers.insert(CONNECTION, HeaderValue::from_static("keep-alive"));
        }
        if self.omit_priority {
            headers.remove(HeaderName::from_static("priority"));
        }
        self.h1.call_visit(headers, dst);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn transport_headers_match_the_typescript_rules() {
        for name in TRANSPORT_HEADERS {
            assert!(is_transport_header(name, "x"));
        }
        assert!(is_transport_header("te", "gzip"));
        assert!(!is_transport_header("te", " Trailers\t"));
        assert!(!is_transport_header("accept", "x"));
        assert!(!is_transport_header("cookie", "x"));
    }

    #[test]
    fn automatic_cookie_sorts_between_accept_language_and_priority_on_h2_and_h3() {
        let http1 = Arc::new(Http1Profile::new(&normalize_http1(&json!({})).unwrap()));
        let mut order = OrigHeaderMap::new();
        for name in [
            "user-agent",
            "accept",
            "accept-encoding",
            "accept-language",
            "priority",
        ] {
            order.insert(HeaderName::from_static(name));
        }
        let policy = HeaderPolicy::new(order, &http1, &[]);
        let mut headers = HeaderMap::new();
        headers.insert("user-agent", HeaderValue::from_static("ua"));
        headers.insert("accept", HeaderValue::from_static("*/*"));
        headers.insert("accept-encoding", HeaderValue::from_static("gzip"));
        headers.insert("accept-language", HeaderValue::from_static("en-US"));
        headers.insert("priority", HeaderValue::from_static("u=0, i"));
        headers.insert(COOKIE, HeaderValue::from_static("sid=1"));
        policy.order_h2(&mut headers);
        let keys: Vec<&str> = headers.keys().map(HeaderName::as_str).collect();
        assert_eq!(
            keys,
            vec![
                "user-agent",
                "accept",
                "accept-encoding",
                "accept-language",
                "cookie",
                "priority"
            ]
        );

        // Explicit cookie position in the caller's order is preserved verbatim.
        let mut explicit = OrigHeaderMap::new();
        for name in ["cookie", "user-agent", "priority"] {
            explicit.insert(HeaderName::from_static(name));
        }
        let policy = HeaderPolicy::new(explicit, &http1, &[]);
        let mut headers = HeaderMap::new();
        headers.insert("user-agent", HeaderValue::from_static("ua"));
        headers.insert("priority", HeaderValue::from_static("u=0, i"));
        headers.insert(COOKIE, HeaderValue::from_static("sid=1"));
        policy.order_h2(&mut headers);
        let keys: Vec<&str> = headers.keys().map(HeaderName::as_str).collect();
        assert_eq!(keys, vec!["cookie", "user-agent", "priority"]);
    }
}
