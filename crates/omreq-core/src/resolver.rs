//! Client-local in-flight DNS work. The futures are driven by the waiters.
//! Dropping the last waiter releases the lookup without a detached owner.
use crate::error::lock;
use futures_util::{
    FutureExt,
    future::{BoxFuture, Shared},
};
use std::{
    collections::HashMap,
    io,
    net::{SocketAddr, ToSocketAddrs},
    sync::{Arc, Mutex},
};
use tokio_util::task::AbortOnDropHandle;
use wreq::dns::{Addrs, Name, Resolve, Resolving};

type Work<T> = Shared<BoxFuture<'static, T>>;

struct Job<T> {
    work: Work<T>,
    waiters: usize,
}

pub(crate) struct Lookups<T>(Mutex<HashMap<String, Job<T>>>);

impl<T> Default for Lookups<T> {
    fn default() -> Self {
        Self(Mutex::default())
    }
}

struct Waiter<'a, T> {
    table: &'a Lookups<T>,
    host: &'a str,
    work: Work<T>,
}

impl<T> Drop for Waiter<'_, T> {
    fn drop(&mut self) {
        let mut table = lock(&self.table.0);
        if let Some(job) = table.get_mut(self.host)
            && job.work.ptr_eq(&self.work)
        {
            job.waiters -= 1;
            // A finished result may still have readers. New callers must
            // start a fresh lookup even if those readers haven't woken yet.
            if job.waiters == 0 || job.work.peek().is_some() {
                table.remove(self.host);
            }
        }
    }
}

impl<T: Clone + Send + Sync + 'static> Lookups<T> {
    pub(crate) async fn run(
        &self,
        host: &str,
        lookup: impl Future<Output = T> + Send + 'static,
    ) -> T {
        let work = {
            let mut table = lock(&self.0);
            if table.get(host).is_some_and(|job| job.work.peek().is_some()) {
                table.remove(host);
            }
            let job = table.entry(host.to_owned()).or_insert_with(|| Job {
                work: lookup.boxed().shared(),
                waiters: 0,
            });
            job.waiters += 1;
            job.work.clone()
        };
        let waiter = Waiter {
            table: self,
            host,
            work,
        };
        waiter.work.clone().await
    }
}

type Addresses = Result<Arc<[SocketAddr]>, Arc<io::Error>>;

/// The same system address lookup used by wreq's Tokio resolver. Resolve
/// port zero once, then apply the individual URL ports at the callers.
#[derive(Clone, Default)]
pub(crate) struct Resolver(Arc<Lookups<Addresses>>);

impl Resolver {
    pub(crate) async fn addresses(&self, host: &str) -> Addresses {
        let key = host.to_ascii_lowercase();
        let name = key.clone();
        self.0
            .run(&key, async move {
                let work = tokio::task::spawn_blocking(move || {
                    (name.as_str(), 0)
                        .to_socket_addrs()
                        .map(|addresses| Arc::from(addresses.collect::<Vec<_>>()))
                });
                AbortOnDropHandle::new(work)
                    .await
                    .map_err(io::Error::other)?
                    .map_err(Arc::new)
            })
            .await
    }
}

impl Resolve for Resolver {
    fn resolve(&self, name: Name) -> Resolving {
        let resolver = self.clone();
        Box::pin(async move {
            let addresses = resolver.addresses(name.as_str()).await?;
            // The iterator owns the shared slice and outlives this future.
            Ok(Box::new((0..addresses.len()).map(move |i| addresses[i])) as Addrs)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::sync::oneshot;

    #[tokio::test]
    async fn cancelling_one_reader_keeps_the_lookup_alive_and_errors_are_not_cached() {
        let table = Lookups::<Result<u8, u8>>::default();
        let (tx, rx) = oneshot::channel();
        let mut first = Box::pin(table.run("a", async move { rx.await.unwrap() }));
        assert!(futures_util::poll!(first.as_mut()).is_pending());
        let mut next = Box::pin(table.run("a", async { Ok(9) }));
        assert!(futures_util::poll!(next.as_mut()).is_pending());
        drop(first);
        assert_eq!(table.run("b", async { Ok(3) }).await, Ok(3));
        tx.send(Err(7)).unwrap();
        assert_eq!(next.await, Err(7));
        assert!(lock(&table.0).is_empty());
        assert_eq!(table.run("a", async { Ok(4) }).await, Ok(4));
    }

    #[tokio::test]
    async fn last_cancel_drops_work_and_one_client_cannot_join_another() {
        let a = Lookups::default();
        let b = Lookups::default();
        let (mut tx, rx) = oneshot::channel::<u8>();
        let mut query = Box::pin(a.run("a", async move { rx.await.unwrap() }));
        assert!(futures_util::poll!(query.as_mut()).is_pending());
        assert_eq!(b.run("a", async { 4 }).await, 4);
        drop(query);
        tx.closed().await;
        assert!(lock(&a.0).is_empty());
        assert_eq!(a.run("a", async { 8 }).await, 8);
    }

    #[tokio::test]
    async fn thirty_two_waiters_share_only_the_in_flight_lookup() {
        let table = Lookups::default();
        let started = Arc::new(AtomicUsize::new(0));
        for round in 1..=2 {
            let gate = Arc::new(tokio::sync::Notify::new());
            let mut waiting = Vec::new();
            for _ in 0..32 {
                let started = started.clone();
                let ready = gate.clone();
                let mut query = Box::pin(table.run("same", async move {
                    let id = started.fetch_add(1, Ordering::SeqCst) + 1;
                    ready.notified().await;
                    id
                }));
                assert!(futures_util::poll!(query.as_mut()).is_pending());
                waiting.push(query);
            }
            gate.notify_waiters();
            let results = futures_util::future::join_all(waiting).await;
            assert_eq!(results, vec![round; 32]);
            assert!(lock(&table.0).is_empty());
            assert_eq!(started.load(Ordering::SeqCst), round);
        }
    }

    #[test]
    fn tcp_resolver_shares_32_address_queries_in_a_blocked_system_pool() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .max_blocking_threads(1)
            .build()
            .unwrap();
        rt.block_on(async {
            let (ready_tx, ready_rx) = oneshot::channel();
            let (resume_tx, resume_rx) = std::sync::mpsc::channel();
            let gate = tokio::task::spawn_blocking(move || {
                let _ = ready_tx.send(());
                let _ = resume_rx.recv_timeout(std::time::Duration::from_secs(5));
            });
            ready_rx.await.unwrap();
            let resolver = Resolver::default();
            let mut waiting = Vec::new();
            for i in 0..32 {
                let host = if i % 2 == 0 { "LOCALHOST" } else { "localhost" };
                let mut pending = resolver.resolve(Name::from(host));
                assert!(futures_util::poll!(pending.as_mut()).is_pending());
                waiting.push(pending);
            }
            {
                let jobs = lock(&resolver.0.0);
                assert_eq!(jobs.len(), 1);
                assert_eq!(jobs["localhost"].waiters, 32);
            }
            resume_tx.send(()).unwrap();
            gate.await.unwrap();
            let mut previous = None;
            for result in futures_util::future::join_all(waiting).await {
                let addresses = result.unwrap().collect::<Vec<_>>();
                assert!(!addresses.is_empty());
                assert!(addresses.iter().all(|address| address.port() == 0));
                if let Some(known) = previous.replace(addresses.clone()) {
                    assert_eq!(known, addresses);
                }
            }
            assert!(lock(&resolver.0.0).is_empty());
        });
    }
}
