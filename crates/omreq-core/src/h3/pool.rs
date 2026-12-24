//! Reservations cover the entire use of an origin, including the gap between
//! selecting a connection and opening a stream. The pool lock never crosses I/O.

use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
};

use tokio::sync::{Mutex as AsyncMutex, Notify, OwnedMutexGuard};
use tokio_util::sync::CancellationToken;

use super::{Mode, conn::H3Connection};
use crate::error::{Error, Result, lock};

type Connection = Option<Arc<H3Connection>>;

struct Slot {
    connection: Arc<AsyncMutex<Connection>>,
    users: AtomicUsize,
    available: Arc<Notify>,
}

impl Slot {
    // Called under the map lock, which also protects acquiring a lease.
    fn idle(&self) -> bool {
        self.users.load(Ordering::Acquire) == 0
    }

    fn close(&self) {
        if let Ok(mut state) = self.connection.try_lock()
            && let Some(connection) = state.take()
        {
            connection.close();
        }
    }
}

/// One reservation per request. A detached handshake keeps its lease until it
/// publishes the connection, even when the initiating request was cancelled.
pub(crate) struct Lease(Arc<Slot>);

impl Lease {
    pub(super) async fn lock(&self) -> OwnedMutexGuard<Connection> {
        self.0.connection.clone().lock_owned().await
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        if self.0.users.fetch_sub(1, Ordering::Release) == 1 {
            self.0.available.notify_waiters();
        }
    }
}

pub(super) struct Pool {
    slots: Mutex<HashMap<String, Arc<Slot>>>,
    limit: usize,
    available: Arc<Notify>,
    waiters: AsyncMutex<()>,
}

impl Pool {
    pub(super) fn new(limit: usize) -> Self {
        Self {
            slots: Mutex::new(HashMap::new()),
            limit,
            available: Arc::new(Notify::new()),
            waiters: AsyncMutex::new(()),
        }
    }

    fn reserve(
        &self,
        key: &str,
        closed: &CancellationToken,
        allow_new: bool,
    ) -> Result<Option<Lease>> {
        let mut slots = lock(&self.slots);
        if closed.is_cancelled() {
            return Err(Error::new("ERR_CLIENT_CLOSED", "queue", "Client is closed"));
        }
        let slot = match slots.get(key) {
            Some(slot) => slot.clone(),
            None if !allow_new => return Ok(None),
            None => {
                if slots.len() >= self.limit {
                    let Some(victim) = slots
                        .iter()
                        .find(|(_, slot)| slot.idle())
                        .map(|(key, _)| key.clone())
                    else {
                        return Ok(None);
                    };
                    if let Some(old) = slots.remove(&victim) {
                        old.close();
                    }
                }
                let slot = Arc::new(Slot {
                    connection: Arc::new(AsyncMutex::new(None)),
                    users: AtomicUsize::new(0),
                    available: self.available.clone(),
                });
                slots.insert(key.to_owned(), slot.clone());
                slot
            }
        };
        slot.users.fetch_add(1, Ordering::Relaxed);
        Ok(Some(Lease(slot)))
    }

    pub(super) fn existing(&self, key: &str, closed: &CancellationToken) -> Result<Option<Lease>> {
        self.reserve(key, closed, false)
    }

    pub(super) async fn acquire(
        &self,
        key: &str,
        mode: Mode,
        closed: &CancellationToken,
    ) -> Result<Option<Lease>> {
        let attempt = self.reserve(key, closed, true)?;
        if attempt.is_some() || mode == Mode::Auto {
            return Ok(attempt);
        }
        // Queue only requests needing a new origin. Existing connections can
        // still be multiplexed while a different origin waits for capacity.
        let wait = async {
            let _turn = self.waiters.lock().await;
            loop {
                let ready = self.available.notified();
                tokio::pin!(ready);
                ready.as_mut().enable();
                if let Some(lease) = self.reserve(key, closed, true)? {
                    return Ok(Some(lease));
                }
                ready.await;
            }
        };
        tokio::select! {
            biased;
            _ = closed.cancelled() => Err(Error::new("ERR_CLIENT_CLOSED", "queue", "Client is closed")),
            result = wait => result,
        }
    }

    pub(super) fn close(&self) {
        for slot in std::mem::take(&mut *lock(&self.slots)).into_values() {
            slot.close();
        }
        self.available.notify_waiters();
    }

    pub(super) fn evict_idle(&self) {
        lock(&self.slots).retain(|_, slot| {
            if slot.idle() {
                slot.close();
                false
            } else {
                true
            }
        });
        self.available.notify_waiters();
    }

    pub(super) fn open_connections(&self) -> usize {
        lock(&self.slots)
            .values()
            .filter(|slot| {
                slot.connection
                    .try_lock()
                    .is_ok_and(|s| s.as_ref().is_some_and(|c| c.is_usable()))
            })
            .count()
    }

    #[cfg(test)]
    fn size(&self) -> usize {
        lock(&self.slots).len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::task::Poll;

    #[tokio::test]
    async fn leases_pin_both_connecting_and_multiplexed_origins() {
        let pool = Pool::new(1);
        let closed = CancellationToken::new();
        let a = pool
            .acquire("A", Mode::Only, &closed)
            .await
            .unwrap()
            .unwrap();
        let also_a = pool
            .acquire("A", Mode::Only, &closed)
            .await
            .unwrap()
            .unwrap();
        assert!(
            pool.acquire("B", Mode::Auto, &closed)
                .await
                .unwrap()
                .is_none()
        );
        pool.evict_idle();
        assert_eq!(pool.size(), 1);
        let b = pool.acquire("B", Mode::Only, &closed);
        tokio::pin!(b);
        assert!(matches!(futures_util::poll!(&mut b), Poll::Pending));
        drop(a);
        assert!(matches!(futures_util::poll!(&mut b), Poll::Pending));
        drop(also_a);
        let _b = b.await.unwrap().unwrap();
        assert_eq!(pool.size(), 1);
    }

    #[tokio::test]
    async fn strict_wait_is_cancellable_and_close_refuses_new_reservations() {
        let pool = Pool::new(1);
        let closed = CancellationToken::new();
        let _a = pool
            .acquire("A", Mode::Only, &closed)
            .await
            .unwrap()
            .unwrap();
        for _ in 0..10 {
            let b = pool.acquire("B", Mode::Only, &closed);
            tokio::pin!(b);
            assert!(futures_util::poll!(&mut b).is_pending());
        }
        let b = pool.acquire("B", Mode::Only, &closed);
        tokio::pin!(b);
        assert!(futures_util::poll!(&mut b).is_pending());
        closed.cancel();
        pool.close();
        assert_eq!(b.await.err().unwrap().code, "ERR_CLIENT_CLOSED");
        assert!(pool.acquire("A", Mode::Auto, &closed).await.is_err());
        assert_eq!(pool.size(), 0);
    }
}
