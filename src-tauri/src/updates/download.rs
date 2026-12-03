use std::io::ErrorKind;
use std::path::Path;
use std::time::Duration;

use futures_util::{stream, StreamExt, TryStreamExt};
use reqwest::header::{ACCEPT_ENCODING, CONTENT_RANGE, RANGE};
use reqwest::{Client, Response, StatusCode, Url};
use tokio::fs;

use crate::error::{AppError, AppResult};

const CHUNK: u64 = 512 * 1024;
const PARALLEL: usize = 4;
const ATTEMPTS: usize = 3;

fn network_error(err: reqwest::Error) -> AppError {
    let message = if err.is_timeout() {
        "连接超时或下载长时间没有收到数据"
    } else if err.is_decode() || err.is_body() {
        "下载连接中断，更新包未接收完整"
    } else {
        "无法从更新服务器下载文件"
    };
    AppError::Config(message.into())
}

fn http_error(status: StatusCode) -> AppError {
    AppError::Config(format!("更新包下载失败（HTTP {status}）"))
}

fn range_header(response: &Response) -> Option<(u64, u64, u64)> {
    let range = response
        .headers()
        .get(CONTENT_RANGE)?
        .to_str()
        .ok()?
        .strip_prefix("bytes ")?;
    let (bounds, total) = range.split_once('/')?;
    let (from, to) = bounds.split_once('-')?;
    Some((from.parse().ok()?, to.parse().ok()?, total.parse().ok()?))
}

/// A new signature identifies different bytes even when a release version is reused.
async fn prepare_cache(dir: &Path, signature: &str) -> AppResult<()> {
    let marker = dir.join("signature");
    match fs::read_to_string(&marker).await {
        Ok(saved) if saved == signature => return Ok(()),
        Ok(_) => {}
        Err(err) if err.kind() == ErrorKind::NotFound => {}
        Err(err) => return Err(err.into()),
    }
    clear_cache(dir).await?;
    fs::create_dir_all(dir).await?;
    fs::write(marker, signature).await?;
    Ok(())
}

pub(super) async fn clear_cache(dir: &Path) -> AppResult<()> {
    match fs::remove_dir_all(dir).await {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err.into()),
    }
}

pub(super) async fn package(
    url: &Url,
    signature: &str,
    cache: &Path,
    progress: impl Fn(usize, Option<u64>) + Sync,
) -> AppResult<Vec<u8>> {
    // 与 Tauri 更新器复用同一 TLS 实现。
    let _ = rustls::crypto::ring::default_provider().install_default();
    let client = Client::builder()
        .connect_timeout(Duration::from_secs(15))
        // 只限制连续无数据的时间，慢速但仍在前进的下载可以继续。
        .read_timeout(Duration::from_secs(45))
        .user_agent(concat!("GitDeck/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(network_error)?;
    prepare_cache(cache, signature).await?;
    let mut probe = client
        .get(url.clone())
        .header(RANGE, "bytes=0-0")
        .header(ACCEPT_ENCODING, "identity")
        .send()
        .await
        .map_err(network_error)?;
    if probe.status() == StatusCode::OK {
        let total = probe.content_length();
        let mut data = Vec::new();
        progress(0, total);
        while let Some(bytes) = probe.chunk().await.map_err(network_error)? {
            data.extend_from_slice(&bytes);
            progress(bytes.len(), total);
        }
        if total.is_some_and(|size| size != data.len() as u64) {
            return Err(AppError::Config("更新包未接收完整".into()));
        }
        return Ok(data);
    }
    if probe.status() != StatusCode::PARTIAL_CONTENT {
        return Err(http_error(probe.status()));
    }
    let total = match range_header(&probe) {
        Some((0, 0, size)) if size > 0 => size,
        _ => return Err(AppError::Config("服务器返回了无效的更新包范围".into())),
    };
    drop(probe);
    progress(0, Some(total));
    let parts = stream::iter((0..total).step_by(CHUNK as usize))
        .map(|start| {
            let end = (total - start).min(CHUNK) + start - 1;
            part(&client, url, cache, start, end, total, &progress)
        })
        .buffered(PARALLEL);
    futures_util::pin_mut!(parts);
    let mut bytes = Vec::new();
    while let Some(part) = parts.try_next().await? {
        bytes.extend(part);
    }
    Ok(bytes)
}

async fn part(
    client: &Client,
    url: &Url,
    cache: &Path,
    start: u64,
    end: u64,
    total: u64,
    progress: &(impl Fn(usize, Option<u64>) + Sync),
) -> AppResult<Vec<u8>> {
    let file = cache.join(start.to_string());
    let length = (end - start + 1) as usize;
    let mut bytes = match fs::read(&file).await {
        Ok(bytes) if bytes.len() <= length => bytes,
        Ok(_) => Vec::new(),
        Err(err) if err.kind() == ErrorKind::NotFound => Vec::new(),
        Err(err) => return Err(err.into()),
    };
    progress(bytes.len(), Some(total));
    for attempt in 1..=ATTEMPTS {
        if bytes.len() == length {
            break;
        }
        let offset = start + bytes.len() as u64;
        let transfer: AppResult<()> = async {
            let mut response = client
                .get(url.clone())
                .header(RANGE, format!("bytes={offset}-{end}"))
                .header(ACCEPT_ENCODING, "identity")
                .send()
                .await
                .map_err(network_error)?;
            if response.status() != StatusCode::PARTIAL_CONTENT {
                return Err(http_error(response.status()));
            }
            if range_header(&response) != Some((offset, end, total)) {
                return Err(AppError::Config("更新包的下载范围已变化，请重试".into()));
            }
            while let Some(chunk) = response.chunk().await.map_err(network_error)? {
                if chunk.len() > length - bytes.len() {
                    return Err(AppError::Config("服务器返回的分段大小异常".into()));
                }
                bytes.extend_from_slice(&chunk);
                progress(chunk.len(), Some(total));
            }
            if bytes.len() != length {
                return Err(AppError::Config("更新包分段未接收完整".into()));
            }
            Ok(())
        }
        .await;
        fs::write(&file, &bytes).await?;
        match transfer {
            Ok(()) => break,
            Err(err) if attempt == ATTEMPTS => return Err(err),
            Err(_) => tokio::time::sleep(Duration::from_secs(attempt as u64)).await,
        }
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests;
