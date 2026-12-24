//! Manual loopback measurement only. Neither branch owns an HTTP request.
use super::{Http3, Mode, Resolver};
use btls::{
    ssl::{SslConnector, SslMethod, SslVerifyMode},
    x509::X509,
};
use std::{
    cell::Cell,
    net::Ipv4Addr,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::time::{sleep, timeout};
use url::Url;

#[tokio::test]
#[ignore = "pnpm lab:handshakes supplies the two disposable loopback servers"]
async fn race_loopback_handshakes() {
    let ca = std::env::var("OMREQ_LAB_CA").unwrap();
    let tcp_port: u16 = std::env::var("OMREQ_LAB_TCP").unwrap().parse().unwrap();
    let udp_port: u16 = std::env::var("OMREQ_LAB_UDP").unwrap().parse().unwrap();
    let url = Url::parse(&format!("https://localhost:{udp_port}/")).unwrap();
    let profile: serde_json::Value =
        serde_json::from_str(include_str!("../../../../profiles/chrome-159-windows.json")).unwrap();
    let config = serde_json::from_value(serde_json::json!({
        "maxActiveOperations":1,"maxQueuedOperations":1,"maxActivePerOrigin":1,
        "maxConnections":1,"maxConnectionsPerOrigin":1,"maxAggregateBufferedResponseBytes":1048576,
        "ca":ca,"resolve":{"localhost":["127.0.0.1"]},"connectMs":2500
    }))
    .unwrap();
    let mut rows = Vec::new();
    for _ in 0..5 {
        for (mode, tcp_delay, quic_delay) in [
            ("simultaneous", 0, 0),
            ("quic-first", 50, 0),
            ("tcp-first", 0, 50),
        ] {
            let quic = Arc::new(
                Http3::new(
                    &profile["transport"]["http3"],
                    Mode::Only,
                    &config,
                    Resolver::default(),
                )
                .unwrap(),
            );
            let mut builder = SslConnector::bare_builder(SslMethod::tls()).unwrap();
            builder.set_verify(SslVerifyMode::PEER);
            builder
                .cert_store_mut()
                .add_cert(X509::from_pem(ca.as_bytes()).unwrap())
                .unwrap();
            builder.set_alpn_protos(b"\x02h2").unwrap();
            let tls = builder.build();
            let started_tcp = Cell::new(false);
            let started_quic = Cell::new(false);
            let start = Instant::now();
            let winner=timeout(Duration::from_secs(3),async {
                // Dropping the other future cancels it even when already
                // connecting. The winning socket is also dropped after timing.
                tokio::select! {
                    ()=async {
                        if tcp_delay>0 {sleep(Duration::from_millis(tcp_delay)).await;}
                        started_tcp.set(true);
                        let stream=tokio::net::TcpStream::connect((Ipv4Addr::LOCALHOST,tcp_port)).await.unwrap();
                        let ssl=tls.configure().unwrap().into_ssl("localhost").unwrap();
                        let stream=tokio_btls::SslStream::new(ssl,stream).unwrap();
                        tokio::pin!(stream);
                        stream.as_mut().connect().await.unwrap();
                        assert_eq!(stream.ssl().selected_alpn_protocol(),Some(&b"h2"[..]));
                    } => "tcp",
                    ()=async {
                        if quic_delay>0 {sleep(Duration::from_millis(quic_delay)).await;}
                        started_quic.set(true);
                        let _lease=quic.connection(&url,None).await.unwrap().unwrap();
                    } => "quic",
                }
            }).await.expect("loopback handshakes timed out");
            let elapsed = start.elapsed().as_secs_f64() * 1000.;
            quic.close();
            assert_eq!(quic.active_handshakes(), 0);
            assert_eq!(quic.open_connections(), 0);
            rows.push(serde_json::json!({"mode":mode,"winner":winner,"elapsedMs":elapsed,"startedTcp":started_tcp.get(),"startedQuic":started_quic.get()}));
        }
    }
    println!("OMREQ_RACE={}", serde_json::to_string(&rows).unwrap());
}
