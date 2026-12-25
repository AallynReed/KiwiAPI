//! `POST /v1/btt/captures`: Trove packets recorded by the Better Trove Tools
//! capture service. The body is a gzipped pcap file, kept as sent under
//! `<captures_store_dir>/<captured day>/<captured_at>-<sha256>.pcap.gz`. The
//! sender deletes its copy on the answer, so that waits for the file to be
//! synced to disk.

use std::{
    io::{Read, Write},
    path::Path,
    sync::Mutex,
};

use axum::{
    extract::{Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use chrono::{DateTime, Utc};
use serde_json::json;
use sha2::{Digest, Sha256};

use super::internal;
use crate::{
    auth::client::client_ip,
    error::{ApiError, ApiResult, ErrorCode},
    ratelimit::check_rate_limit,
    state::AppState,
};

pub const MAX_BODY: usize = 8 * 1024 * 1024;
const MAX_UNPACKED: u64 = 64 * 1024 * 1024;
const PER_IP_MAX: i64 = 120;
const GLOBAL_MAX: i64 = 5000;
const WINDOW: i64 = 3600;

/// Little-endian pcap 2.4 holding raw IP packets.
const PCAP_MAGIC: [u8; 4] = 0xa1b2_c3d4u32.to_le_bytes();
const RAW_IP: u32 = 101;

fn bad(message: impl Into<String>) -> ApiError {
    ApiError::bad_request(message)
}

/// Reads the whole capture, but not the packets' content, and returns when it began.
fn validate(gz: &[u8], now: DateTime<Utc>) -> ApiResult<DateTime<Utc>> {
    let mut pcap = Vec::new();
    flate2::read::GzDecoder::new(gz)
        .take(MAX_UNPACKED + 1)
        .read_to_end(&mut pcap)
        .map_err(|_| bad("The capture is not valid gzip."))?;
    if pcap.len() as u64 > MAX_UNPACKED {
        return Err(ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, ErrorCode::BadRequest, "The capture is too large."));
    }
    let word = |b: &[u8], at: usize| Some(u32::from_le_bytes(b.get(at..at + 4)?.try_into().ok()?));
    if !pcap.starts_with(&PCAP_MAGIC) || word(&pcap, 20) != Some(RAW_IP) {
        return Err(bad("The capture is not a pcap file of raw IP packets."));
    }
    let mut packets = &pcap[24..];
    let began = word(packets, 0).ok_or_else(|| bad("The capture is empty."))?;
    while !packets.is_empty() {
        packets = word(packets, 8)
            .and_then(|len| packets.get(16 + len as usize..))
            .ok_or_else(|| bad("The capture ends in the middle of a packet."))?;
    }
    DateTime::from_timestamp(began.into(), 0)
        .filter(|t| *t <= now + chrono::Duration::days(1) && *t >= now - chrono::Duration::days(366))
        .ok_or_else(|| bad("The capture's date is out of range."))
}

fn dir_bytes(dir: &Path) -> std::io::Result<u64> {
    let mut sum = 0;
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let meta = entry.metadata()?;
        sum += if meta.is_dir() { dir_bytes(&entry.path())? } else { meta.len() };
    }
    Ok(sum)
}

/// Bytes stored, counted once per process.
static STORED: Mutex<Option<u64>> = Mutex::new(None);

fn save(root: &Path, gz: &[u8], cap: u64, now: DateTime<Utc>, stored: &Mutex<Option<u64>>) -> ApiResult<String> {
    let captured = validate(gz, now)?;
    let sha = hex::encode(Sha256::digest(gz));
    let day = root.join(captured.format("%Y-%m-%d").to_string());
    let path = day.join(format!("{}-{sha}.pcap.gz", captured.timestamp()));

    let mut stored = stored.lock().unwrap_or_else(|e| e.into_inner());
    std::fs::create_dir_all(&day).map_err(internal)?;
    if path.exists() {
        return Ok(sha);
    }
    let used = match *stored {
        Some(n) => n,
        None => dir_bytes(root).map_err(internal)?,
    };
    let after = used + gz.len() as u64;
    if after > cap {
        tracing::warn!("captures: store is full at {used} bytes");
        return Err(ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            ErrorCode::ServiceUnavailable,
            "Capture storage is full.",
        ));
    }
    let tmp = day.join(format!("{sha}.part"));
    let write = || -> std::io::Result<()> {
        let mut options = std::fs::File::options();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut f = options.open(&tmp)?;
        f.write_all(gz)?;
        f.sync_all()?;
        std::fs::rename(&tmp, &path)?;
        #[cfg(unix)]
        for d in [day.as_path(), root] {
            std::fs::File::open(d)?.sync_all()?;
        }
        Ok(())
    };
    if let Err(e) = write() {
        let _ = std::fs::remove_file(&tmp);
        *stored = None;
        return Err(internal(e));
    }
    *stored = Some(after);
    Ok(sha)
}

pub async fn upload(State(state): State<AppState>, req: Request) -> Response {
    let (parts, body) = req.into_parts();
    let ip = client_ip(&parts).unwrap_or_else(|| "unknown".into());
    for (key, max) in [(format!("captures_ip:{ip}"), PER_IP_MAX), ("captures_global".into(), GLOBAL_MAX)] {
        if let Err(rej) = check_rate_limit(&state, &key, max, WINDOW).await {
            return rej.into_response();
        }
    }
    let Ok(gz) = axum::body::to_bytes(body, MAX_BODY).await else {
        return ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, ErrorCode::BadRequest, "The capture is too large.")
            .into_response();
    };
    let root = std::path::PathBuf::from(&state.settings().captures_store_dir);
    let cap = state.settings().captures_store_max_bytes.max(0) as u64;
    match tokio::task::spawn_blocking(move || save(&root, &gz, cap, Utc::now(), &STORED)).await {
        Ok(Ok(sha)) => (StatusCode::CREATED, axum::Json(json!({ "sha256": sha }))).into_response(),
        Ok(Err(e)) => e.into_response(),
        Err(e) => internal(e).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const AT: u32 = 1_782_000_000;

    fn now() -> DateTime<Utc> {
        DateTime::from_timestamp(1_782_100_000, 0).unwrap()
    }

    fn pcap(link: u32, packets: &[(u32, &[u8])]) -> Vec<u8> {
        let words = |w: &[u32]| w.iter().flat_map(|w| w.to_le_bytes()).collect::<Vec<u8>>();
        let mut out = words(&[0xa1b2_c3d4, 0x0004_0002, 0, 0, 0x4_0000, link]);
        for (at, packet) in packets {
            let len = packet.len() as u32;
            out.extend(words(&[*at, 0, len, len]));
            out.extend_from_slice(packet);
        }
        out
    }

    fn pack(plain: &[u8]) -> Vec<u8> {
        let mut e = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        e.write_all(plain).unwrap();
        e.finish().unwrap()
    }

    fn scratch(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("captures-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn saves_once_and_answers_with_the_digest() {
        let root = scratch("save");
        let gz = pack(&pcap(RAW_IP, &[(AT, b"one"), (AT + 9, b""), (AT + 9, b"three")]));
        let stored = Mutex::new(None);
        let sha = save(&root, &gz, u64::MAX, now(), &stored).unwrap();
        assert_eq!(sha, hex::encode(Sha256::digest(&gz)));
        assert_eq!(std::fs::read(root.join("2026-06-21").join(format!("{AT}-{sha}.pcap.gz"))).unwrap(), gz);
        assert_eq!(save(&root, &gz, u64::MAX, now(), &stored).unwrap(), sha);
        assert_eq!(*stored.lock().unwrap(), Some(gz.len() as u64));
        assert_eq!(dir_bytes(&root).unwrap(), gz.len() as u64);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_full_store_keeps_nothing() {
        let root = scratch("full");
        let gz = pack(&pcap(RAW_IP, &[(AT, b"one")]));
        let err = save(&root, &gz, 10, now(), &Mutex::new(None)).unwrap_err();
        assert_eq!(err.status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(dir_bytes(&root).unwrap(), 0);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn refuses_anything_else() {
        let good = pcap(RAW_IP, &[(AT, b"one")]);
        for plain in [
            &b""[..],
            b"not a pcap",
            &good[..24],
            &good[..30],
            &good[..good.len() - 1],
            &pcap(1, &[(AT, b"one")]),
            &pcap(RAW_IP, &[(1, b"one")]),
            &[&good[..], b"tail"].concat(),
        ] {
            assert_eq!(validate(&pack(plain), now()).unwrap_err().status, StatusCode::BAD_REQUEST, "{plain:?}");
        }
        assert!(validate(&good, now()).is_err());
        assert!(validate(&pack(&good), now()).is_ok());
        let bomb = pack(&vec![0; MAX_UNPACKED as usize + 1]);
        assert_eq!(validate(&bomb, now()).unwrap_err().status, StatusCode::PAYLOAD_TOO_LARGE);
    }

    /// `BTT_CAPTURE_SAMPLE=<file the service wrote>`
    #[test]
    #[ignore = "needs a capture"]
    fn accepts_a_real_capture() {
        let gz = std::fs::read(std::env::var_os("BTT_CAPTURE_SAMPLE").unwrap()).unwrap();
        validate(&gz, Utc::now()).unwrap();
    }
}
