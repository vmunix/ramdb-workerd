use crate::{Objects, service::binding};
use std::io;

/// Run the private object service or a bucket administration command.
pub fn objectd() -> io::Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    match args.as_slice() {
        #[cfg(feature = "s3")]
        [cmd, bucket, prefix] if cmd == "--position" => {
            let (epoch, lsn) = ramdb_archive::S3Bucket::from_env(bucket, prefix)?.position()?;
            println!("{epoch}:{lsn}");
            return Ok(());
        }
        #[cfg(feature = "s3")]
        [cmd, bucket, prefix, db, source @ ..] if cmd == "--init" => {
            let cfg = ramdb::Config::default();
            let remote = ramdb_archive::S3Bucket::from_env(bucket, prefix)?;
            let expected = match source {
                [] => {
                    std::fs::create_dir(db)?;
                    0
                }
                // Copy one published HEAD. Never upload pending writes from the live database.
                [local] => ramdb_archive::restore(local, db, None, &cfg)?,
                _ => return Err(usage()),
            };
            let progress = remote.create(db, cfg)?.finish()?;
            if progress.published != expected || remote.position()? != (0, expected) {
                return Err(io::Error::other(
                    "unexpected bucket position after initialization",
                ));
            }
            println!("0:{expected}");
            return Ok(());
        }
        [cmd, ..] if cmd.starts_with("--") => return Err(usage()),
        _ => {}
    }
    let [socket, args @ ..] = args.as_slice() else {
        return Err(usage());
    };
    // Fail on an existing endpoint before acquiring any remote ownership.
    let listener = std::os::unix::net::UnixListener::bind(socket)?;
    listener.set_nonblocking(true)?;
    let router = match args {
        [flag, db] if flag == "--typed" => crate::typed::binding(db.into()),
        [db, bucket] => binding(Objects::open(db, bucket)?)?,
        #[cfg(feature = "s3")]
        [bucket, prefix, epoch, scratch] => {
            let (epoch, lsn) = match epoch.split_once(':') {
                Some((epoch, lsn)) => (epoch, Some(lsn.parse::<u64>().map_err(|_| usage())?)),
                None => (epoch.as_str(), None),
            };
            let expected = epoch.parse().map_err(|_| usage())?;
            binding(Objects::takeover(bucket, prefix, expected, lsn, scratch)?)?
        }
        _ => return Err(usage()),
    };
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(async {
            let listener = tokio::net::UnixListener::from_std(listener)?;
            println!("READY");
            axum::serve(listener, router).await
        })
}

fn usage() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidInput,
        "objectd PRIVATE_SOCKET --typed DB | PRIVATE_SOCKET DB DIRECTORY_BUCKET | PRIVATE_SOCKET BUCKET PREFIX EXPECTED_EPOCH[:LSN] SCRATCH | --position BUCKET PREFIX | --init BUCKET PREFIX NEW_DB [LOCAL_BUCKET] (remote commands require s3)",
    )
}
