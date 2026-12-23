//! One typed JSON object per ID, one writer per pool. Use a dedicated database.
//! Keep callbacks synchronous and free of external effects. Only a successful
//! return authorizes a reply. An I/O failure can mean the update committed.
use ramdb::Config;
use ramdb_archive::{BlockView, GroupCommit};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;
use std::{io, marker::PhantomData, path::Path, sync::Arc};

mod batch;
mod cli;
pub mod service;
mod typed;
pub use cli::objectd;

type Local = GroupCommit<(), fn((), Arc<BlockView>) -> io::Result<()>>;
enum Backend {
    Local(Box<Local>),
    #[cfg(feature = "s3")]
    Remote(Box<ramdb_archive::S3Owner>),
}

#[derive(Serialize, Deserialize)]
struct Record {
    rev: u64,
    data: Value,
}

/// A synchronous, single-writer pool. T is the application's JSON schema.
pub struct Objects<T> {
    backend: Option<Backend>,
    schema: PhantomData<T>,
}

fn invalid(msg: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, msg)
}

/// Check an object ID at a public route before dispatch.
pub fn valid_id(id: &str) -> bool {
    (1..=40).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn key(id: &str) -> io::Result<String> {
    if !valid_id(id) {
        return Err(invalid(
            "expected a lowercase object ID of 1 to 40 letters, digits or hyphens",
        ));
    }
    Ok(format!("objects/v1/{id}"))
}

fn stopped() -> io::Error {
    io::Error::other("object pool stopped")
}

impl<T> Objects<T> {
    /// Open or resume one filesystem writer. Store the bucket on independent
    /// storage if it must survive loss of the source device.
    pub fn open(source: impl AsRef<Path>, bucket: impl AsRef<Path>) -> io::Result<Self> {
        let gate = Local::open_with_async_snapshots(
            source,
            bucket,
            Config::default(),
            96,
            128,
            |_, _| Ok(()),
        )?;
        Ok(Self {
            backend: Some(Backend::Local(Box::new(gate))),
            schema: PhantomData,
        })
    }

    /// Consume a successfully activated owner using the default item size.
    /// Use this synchronous API outside an async runtime.
    #[cfg(feature = "s3")]
    pub fn from_owner(owner: ramdb_archive::S3Owner) -> Self {
        Self {
            backend: Some(Backend::Remote(Box::new(owner))),
            schema: PhantomData,
        }
    }

    /// Prepare and conditionally activate a fresh S3 owner. Use the expected
    /// LSN as well as the epoch when moving an application to a new host.
    /// Run outside Tokio after binding the listening socket.
    #[cfg(feature = "s3")]
    pub fn takeover(
        bucket: &str,
        prefix: &str,
        expected: u64,
        lsn: Option<u64>,
        scratch: impl AsRef<Path>,
    ) -> io::Result<Self> {
        let remote = ramdb_archive::S3Bucket::from_env(bucket, prefix)?
            .with_manifest_packs()
            .with_prepare_downloads(8)?
            .with_parallel_publication()
            .with_async_checkpoints(96, 128)?;
        let candidate = remote.prepare_takeover(expected, scratch, ramdb::Config::default())?;
        if lsn.is_some_and(|lsn| lsn != candidate.prepared_lsn()) {
            return Err(io::Error::other("bucket LSN changed before activation"));
        }
        Ok(Self::from_owner(candidate.activate()?))
    }

    fn load(&mut self, key: &str) -> io::Result<Option<Record>> {
        let bytes = match self.backend.as_mut().ok_or_else(stopped)? {
            Backend::Local(gate) => gate.reader().current().view.get(key.as_bytes()),
            #[cfg(feature = "s3")]
            Backend::Remote(owner) => owner.read(key.as_bytes())?.record.map(|(_, value)| value),
        };
        bytes
            .map(|b| serde_json::from_slice(&b))
            .transpose()
            .map_err(Into::into)
    }

    fn publish(&mut self, key: &str, rev: u64, data: Value) -> io::Result<()>
    where
        T: DeserializeOwned,
    {
        self.publish_all(&[(key.to_owned(), Self::encode(key, rev, data)?)])
    }

    fn encode(key: &str, rev: u64, data: Value) -> io::Result<Vec<u8>>
    where
        T: DeserializeOwned,
    {
        let rev = rev
            .checked_add(1)
            .ok_or_else(|| io::Error::other("revision exhausted"))?;
        let bytes = serde_json::to_vec(&Record { rev, data })?;
        if !Config::default().item_fits(key.len(), bytes.len()) {
            return Err(invalid("object too large"));
        }
        // JSON can encode a non-finite float as null. Reject a draft that
        // cannot be reopened using the application's read path.
        let encoded: Record = serde_json::from_slice(&bytes)?;
        serde_json::from_value::<T>(encoded.data)?;
        Ok(bytes)
    }

    fn publish_all(&mut self, writes: &[(String, Vec<u8>)]) -> io::Result<()> {
        let apply = |_: &ramdb::ReadView, e: &ramdb::Epoch<'_>| {
            for (key, bytes) in writes {
                e.put(key.as_bytes(), bytes)?;
            }
            Ok(())
        };
        // Do not leave a readable GroupReader behind after uncertain publication.
        let mut backend = self.backend.take().ok_or_else(stopped)?;
        match &mut backend {
            Backend::Local(gate) => {
                // open_with_async_snapshots uses a one-block publication window.
                gate.submit(false, apply)?;
            }
            #[cfg(feature = "s3")]
            Backend::Remote(owner) => {
                owner.commit(false, apply)?;
            }
        }
        self.backend = Some(backend);
        Ok(())
    }

    /// Wait for any pending filesystem snapshot and close the pool.
    pub fn finish(mut self) -> io::Result<()> {
        match self.backend.take().ok_or_else(stopped)? {
            Backend::Local(gate) => {
                gate.finish()?;
            }
            #[cfg(feature = "s3")]
            Backend::Remote(_) => {}
        }
        Ok(())
    }
}

impl<T: Default + Serialize + DeserializeOwned> Objects<T> {
    fn current(&mut self, key: &str) -> io::Result<(u64, T)> {
        match self.load(key)? {
            Some(r) => Ok((r.rev, serde_json::from_value(r.data)?)),
            None => Ok((0, T::default())),
        }
    }

    /// Return an owned snapshot. A missing ID reads as T::default().
    pub fn read(&mut self, id: &str) -> io::Result<T> {
        Ok(self.current(&key(id)?)?.1)
    }

    /// Decide once from fresh state. A change commits before the reply escapes.
    /// An Err from the callback discards the draft. To return a business
    /// rejection, leave the draft unchanged and return Ok(reply).
    pub fn update<R>(
        &mut self,
        id: &str,
        decide: impl FnOnce(&mut T) -> io::Result<R>,
    ) -> io::Result<R> {
        let key = key(id)?;
        let (rev, mut draft) = self.current(&key)?;
        let before = serde_json::to_value(&draft)?;
        let reply = decide(&mut draft)?;
        let after = serde_json::to_value(&draft)?;
        if before != after {
            self.publish(&key, rev, after)?;
        }
        Ok(reply)
    }
}
