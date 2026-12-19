//! Per-environment completion channel for native promises.
//!
//! `Env::spawn_future` creates a threadsafe function per call; at tens of
//! thousands of requests per second that creation, its finalization and the
//! extra wake-up dominate the JavaScript thread. Here every promise within a
//! JavaScript environment (`napi_env`) settles through that environment's own
//! threadsafe function: a worker queues the finished value, and one wake-up of
//! that environment's JavaScript thread settles everything queued.
//!
//! Each channel is referenced (keeps its event loop alive) only while promises
//! are pending, so an idle client does not hold the process or worker open.
//!
//! A panic never crosses the FFI boundary: a panicking future rejects its
//! promise, and a panic while converting or dropping a value on the
//! JavaScript thread rejects (or drops) that promise instead of aborting.
use napi::{
    Env, Error, JsError, Result,
    bindgen_prelude::{PromiseRaw, ToNapiValue},
    check_status, sys,
};
use std::{
    any::Any,
    collections::HashMap,
    ffi::c_void,
    future::Future,
    panic::{AssertUnwindSafe, catch_unwind},
    pin::pin,
    ptr,
    sync::{
        Arc, OnceLock, PoisonError, RwLock,
        atomic::{AtomicU32, Ordering},
    },
    task::Poll,
};

type Settle = Box<dyn FnOnce(sys::napi_env) -> Result<sys::napi_value> + Send>;
struct Completion {
    deferred: sys::napi_deferred,
    settle: Settle,
}
// The deferred handle is only used on the owning environment's JavaScript thread, in `call_js`.
unsafe impl Send for Completion {}

/// Completion channel bound to one `napi_env` (main thread or worker thread).
struct EnvChannel {
    env_key: usize,
    /// The threadsafe function pointer, or `0` after the environment finalized it.
    /// Worker calls hold the read lock so teardown cannot free the function underneath them.
    tsfn: RwLock<usize>,
    /// Pending promises on this environment's JavaScript thread.
    pending: AtomicU32,
}

impl EnvChannel {
    fn deliver(&self, completion: Completion) {
        let data = Box::into_raw(Box::new(completion));
        let tsfn = self.tsfn.read().unwrap_or_else(PoisonError::into_inner);
        if *tsfn != 0 {
            let status = unsafe {
                sys::napi_call_threadsafe_function(
                    *tsfn as sys::napi_threadsafe_function,
                    data.cast(),
                    sys::ThreadsafeFunctionCallMode::nonblocking,
                )
            };
            if status == sys::Status::napi_ok {
                return;
            }
        }
        drop(tsfn);
        // The environment is gone; the promise can never be observed.
        drop(unsafe { Box::from_raw(data) });
    }
}

fn channels() -> &'static RwLock<HashMap<usize, Arc<EnvChannel>>> {
    static CHANNELS: OnceLock<RwLock<HashMap<usize, Arc<EnvChannel>>>> = OnceLock::new();
    CHANNELS.get_or_init(|| RwLock::new(HashMap::new()))
}

/// Rejection for a panic in native code. Rust panics are bugs; the message is
/// generic so no request data leaks into it.
pub(crate) fn panic_error(_panic: Box<dyn Any + Send>) -> Error {
    Error::from_reason(
        omreq_core::error::Error::new("ERR_INTERNAL", "configuration", "Native operation panicked")
            .wire(),
    )
}

unsafe extern "C" fn finalize(_env: sys::napi_env, data: *mut c_void, _hint: *mut c_void) {
    if data.is_null() {
        return;
    }
    let _ = catch_unwind(AssertUnwindSafe(|| {
        // SAFETY: `data` was created with `Arc::into_raw` in `channel()` and is
        // finalized exactly once by Node-API after all `call_js` invocations finish.
        let channel = unsafe { Arc::from_raw(data.cast::<EnvChannel>()) };
        *channel.tsfn.write().unwrap_or_else(PoisonError::into_inner) = 0;
        let mut map = channels().write().unwrap_or_else(PoisonError::into_inner);
        if map
            .get(&channel.env_key)
            .is_some_and(|existing| Arc::ptr_eq(existing, &channel))
        {
            map.remove(&channel.env_key);
        }
    }));
}

unsafe extern "C" fn call_js(
    env: sys::napi_env,
    _callback: sys::napi_value,
    context: *mut c_void,
    data: *mut c_void,
) {
    let completion = unsafe { Box::from_raw(data.cast::<Completion>()) };
    // Null while the environment shuts down: nothing can be settled. Dropping
    // the value runs native destructors; none of them may unwind into Node.
    if env.is_null() {
        let _ = catch_unwind(AssertUnwindSafe(move || drop(completion)));
        return;
    }
    let Completion { deferred, settle } = *completion;
    // Converting a value can run arbitrary native code (and drops the parts
    // it does not hand to JavaScript): settle a panic as a rejection.
    let result =
        catch_unwind(AssertUnwindSafe(move || settle(env))).unwrap_or_else(|p| Err(panic_error(p)));
    unsafe {
        match result {
            Ok(value) => {
                sys::napi_resolve_deferred(env, deferred, value);
            }
            Err(error) => {
                let mut pending = false;
                sys::napi_is_exception_pending(env, &mut pending);
                let mut reason = ptr::null_mut();
                if pending {
                    sys::napi_get_and_clear_last_exception(env, &mut reason);
                } else {
                    reason = JsError::from(error).into_value(env);
                }
                sys::napi_reject_deferred(env, deferred, reason);
            }
        }
        if !context.is_null() {
            // SAFETY: `context` points to the `EnvChannel` whose strong Arc is
            // retained until `finalize` runs after all `call_js` callbacks return.
            let channel = &*context.cast::<EnvChannel>();
            let left = channel.pending.load(Ordering::Relaxed).saturating_sub(1);
            channel.pending.store(left, Ordering::Relaxed);
            if left == 0 {
                let tsfn = channel.tsfn.read().unwrap_or_else(PoisonError::into_inner);
                if *tsfn != 0 {
                    sys::napi_unref_threadsafe_function(
                        env,
                        *tsfn as sys::napi_threadsafe_function,
                    );
                }
            }
        }
    }
}

fn channel(env: sys::napi_env) -> Result<Arc<EnvChannel>> {
    let env_key = env as usize;
    if let Some(existing) = channels()
        .read()
        .unwrap_or_else(PoisonError::into_inner)
        .get(&env_key)
        .cloned()
        && *existing.tsfn.read().unwrap_or_else(PoisonError::into_inner) != 0
    {
        return Ok(existing);
    }
    let mut map = channels().write().unwrap_or_else(PoisonError::into_inner);
    if let Some(existing) = map.get(&env_key).cloned()
        && *existing.tsfn.read().unwrap_or_else(PoisonError::into_inner) != 0
    {
        return Ok(existing);
    }
    let entry = Arc::new(EnvChannel {
        env_key,
        tsfn: RwLock::new(0),
        pending: AtomicU32::new(0),
    });
    // One strong Arc owned by the TSFN until `finalize` reclaims it.
    let raw_ctx = Arc::into_raw(entry.clone()).cast_mut().cast::<c_void>();
    unsafe {
        let mut name = ptr::null_mut();
        if let Err(error) = check_status!(sys::napi_create_string_utf8(
            env,
            c"omreq.settle".as_ptr(),
            "omreq.settle".len() as isize,
            &mut name,
        )) {
            drop(Arc::from_raw(raw_ctx.cast::<EnvChannel>()));
            return Err(error);
        }
        let mut tsfn = ptr::null_mut();
        if let Err(error) = check_status!(sys::napi_create_threadsafe_function(
            env,
            ptr::null_mut(),
            ptr::null_mut(),
            name,
            0,
            1,
            raw_ctx,
            Some(finalize),
            raw_ctx,
            Some(call_js),
            &mut tsfn,
        )) {
            drop(Arc::from_raw(raw_ctx.cast::<EnvChannel>()));
            return Err(error);
        }
        if let Err(error) = check_status!(sys::napi_unref_threadsafe_function(env, tsfn)) {
            sys::napi_release_threadsafe_function(tsfn, sys::ThreadsafeFunctionReleaseMode::abort);
            return Err(error);
        }
        *entry.tsfn.write().unwrap_or_else(PoisonError::into_inner) = tsfn as usize;
        map.insert(env_key, entry.clone());
        Ok(entry)
    }
}

/// Runs `future` on the runtime and settles the returned promise with its
/// output through the owning environment's shared channel.
pub fn spawn<'env, T, F>(env: &'env Env, future: F) -> Result<PromiseRaw<'env, T>>
where
    T: ToNapiValue + Send + 'static,
    F: Future<Output = Result<T>> + Send + 'static,
{
    let raw = env.raw();
    let ch = channel(raw)?;
    let was = ch.pending.load(Ordering::Relaxed);
    let next = was
        .checked_add(1)
        .ok_or_else(|| Error::from_reason("too many pending promises"))?;
    let tsfn = *ch.tsfn.read().unwrap_or_else(PoisonError::into_inner);
    if tsfn == 0 {
        return Err(Error::from_reason("completion channel closed"));
    }
    if was == 0 {
        check_status!(unsafe {
            sys::napi_ref_threadsafe_function(raw, tsfn as sys::napi_threadsafe_function)
        })?;
    }
    let mut deferred = ptr::null_mut();
    let mut promise = ptr::null_mut();
    if let Err(error) =
        check_status!(unsafe { sys::napi_create_promise(raw, &mut deferred, &mut promise) })
    {
        if was == 0 {
            unsafe {
                sys::napi_unref_threadsafe_function(raw, tsfn as sys::napi_threadsafe_function);
            }
        }
        return Err(error);
    }
    ch.pending.store(next, Ordering::Relaxed);
    let deferred = deferred as usize;
    napi::bindgen_prelude::spawn(async move {
        // A panicking future still settles its promise (and releases the
        // channel reference), instead of leaving it pending forever.
        let mut future = pin!(future);
        let result = std::future::poll_fn(|cx| {
            match catch_unwind(AssertUnwindSafe(|| future.as_mut().poll(cx))) {
                Ok(poll) => poll,
                Err(panic) => Poll::Ready(Err(panic_error(panic))),
            }
        })
        .await;
        ch.deliver(Completion {
            deferred: deferred as sys::napi_deferred,
            settle: Box::new(move |env| match result {
                Ok(value) => unsafe { T::to_napi_value(env, value) },
                Err(error) => Err(error),
            }),
        });
    });
    Ok(PromiseRaw::new(raw, promise))
}
