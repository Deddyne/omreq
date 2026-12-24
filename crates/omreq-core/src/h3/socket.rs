//! QUIC keeps the UDP socket alive while a connection drains. A pool slot can
//! be reused first, but another bind must wait for the last sender to drop.

use std::{
    io::{self, IoSliceMut},
    net::SocketAddr,
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
};

use quic::{
    AsyncUdpSocket, UdpSender,
    udp::{RecvMeta, Transmit},
};
use tokio::sync::OwnedSemaphorePermit;

/// Keep IPv4-only clients working without IPv6 support. For mixed lists,
/// Quinn maps IPv4 destinations on a dual-stack IPv6 socket.
pub(super) fn bind(addresses: &[SocketAddr]) -> io::Result<std::net::UdpSocket> {
    use socket2::{Domain, Protocol, Socket, Type};
    let ipv4 = addresses.iter().any(SocketAddr::is_ipv4);
    if addresses.iter().any(SocketAddr::is_ipv6) {
        let v6 = || -> io::Result<std::net::UdpSocket> {
            let s = Socket::new(Domain::IPV6, Type::DGRAM, Some(Protocol::UDP))?;
            if ipv4 {
                s.set_only_v6(false)?;
            }
            let bind = SocketAddr::from((std::net::Ipv6Addr::UNSPECIFIED, 0));
            s.bind(&bind.into())?;
            Ok(s.into())
        };
        match v6() {
            Err(_) if ipv4 => {}
            result => return result,
        }
    }
    std::net::UdpSocket::bind((std::net::Ipv4Addr::UNSPECIFIED, 0))
}

#[derive(Debug)]
struct Counted<T> {
    // Drop the socket or sender before returning its permit.
    inner: T,
    permit: Arc<OwnedSemaphorePermit>,
}

pub(super) fn counted(
    inner: Box<dyn AsyncUdpSocket>,
    permit: OwnedSemaphorePermit,
) -> Box<dyn AsyncUdpSocket> {
    Box::new(Counted {
        inner,
        permit: Arc::new(permit),
    })
}

impl AsyncUdpSocket for Counted<Box<dyn AsyncUdpSocket>> {
    fn create_sender(&self) -> Pin<Box<dyn UdpSender>> {
        Box::pin(Counted {
            inner: self.inner.create_sender(),
            permit: self.permit.clone(),
        })
    }

    fn poll_recv(
        &mut self,
        cx: &mut Context<'_>,
        bufs: &mut [IoSliceMut<'_>],
        meta: &mut [RecvMeta],
    ) -> Poll<io::Result<usize>> {
        self.inner.poll_recv(cx, bufs, meta)
    }

    fn local_addr(&self) -> io::Result<SocketAddr> {
        self.inner.local_addr()
    }

    fn max_receive_segments(&self) -> usize {
        self.inner.max_receive_segments()
    }

    fn may_fragment(&self) -> bool {
        self.inner.may_fragment()
    }
}

impl UdpSender for Counted<Pin<Box<dyn UdpSender>>> {
    fn poll_send(
        self: Pin<&mut Self>,
        transmit: &Transmit<'_>,
        cx: &mut Context<'_>,
    ) -> Poll<io::Result<()>> {
        self.get_mut().inner.as_mut().poll_send(transmit, cx)
    }

    fn max_transmit_segments(&self) -> usize {
        self.inner.max_transmit_segments()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::Semaphore;

    #[tokio::test]
    async fn returns_capacity_only_after_the_last_udp_sender() {
        let slots = Arc::new(Semaphore::new(1));
        let permit = slots.clone().acquire_owned().await.unwrap();
        let socket = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
        let addr = socket.local_addr().unwrap();
        let runtime = quic::default_runtime().unwrap();
        let socket = counted(runtime.wrap_udp_socket(socket).unwrap(), permit);
        let sender = socket.create_sender();
        let last = socket.create_sender();
        drop(socket);
        drop(sender);
        assert_eq!(slots.available_permits(), 0);
        drop(last);
        assert_eq!(slots.available_permits(), 1);
        let _rebound = std::net::UdpSocket::bind(addr).unwrap();
    }
}
