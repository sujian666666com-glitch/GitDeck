use serde::Serialize;
use std::time::{Duration, Instant};
use tauri::{ipc::JavaScriptChannelId, AppHandle, Manager, Webview};
mod download;
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::error::{AppError, AppResult};

#[derive(Serialize)]
pub struct AvailableUpdate {
    version: String,
    notes: Option<String>,
}

async fn latest(app: &AppHandle) -> AppResult<Option<Update>> {
    let updater = app
        .updater_builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|err| AppError::Config(format!("更新配置无效：{err}")))?;
    updater
        .check()
        .await
        .map_err(|err| AppError::Config(format!("检查更新失败：{err}")))
}

#[tauri::command]
pub async fn settings_check_update(app: AppHandle) -> AppResult<Option<AvailableUpdate>> {
    Ok(latest(&app).await?.map(|update| AvailableUpdate {
        version: update.version,
        notes: update.body,
    }))
}

#[derive(Clone, Copy, Serialize)]
#[serde(tag = "phase", rename_all = "camelCase")]
pub enum UpdateProgress {
    Downloading { downloaded: u64, total: Option<u64> },
    Installing,
}

#[tauri::command]
pub async fn settings_install_update(
    webview: Webview,
    version: String,
    on_progress: Option<JavaScriptChannelId>,
) -> AppResult<()> {
    let app = webview.app_handle().clone();
    let on_progress = on_progress.map(|id| id.channel_on(webview));
    static INSTALL: tauri::async_runtime::Mutex<()> = tauri::async_runtime::Mutex::const_new(());
    let _install = INSTALL
        .try_lock()
        .map_err(|_| AppError::invalid("更新正在进行中"))?;
    let update = latest(&app)
        .await?
        .filter(|update| update.version == version)
        .ok_or_else(|| AppError::invalid("可用版本已变更，请重新检查更新"))?;
    let cache = app
        .path()
        .app_cache_dir()
        .map_err(|e| AppError::Config(e.to_string()))?
        .join("update-download");
    let progress = std::sync::Mutex::new((0u64, None::<Instant>));
    let bytes = download::package(
        &update.download_url,
        &update.signature,
        &cache,
        |delta, total| {
            let Some(channel) = &on_progress else {
                return;
            };
            let mut state = progress.lock().unwrap();
            state.0 += delta as u64;
            if state
                .1
                .is_none_or(|last| last.elapsed() >= Duration::from_millis(150))
                || total == Some(state.0)
            {
                let _ = channel.send(UpdateProgress::Downloading {
                    downloaded: state.0,
                    total,
                });
                state.1 = Some(Instant::now());
            }
        },
    )
    .await?;
    if let Some(channel) = &on_progress {
        let _ = channel.send(UpdateProgress::Installing);
    }
    if let Err(err) = update.verify(&bytes) {
        download::clear_cache(&cache).await?;
        return Err(AppError::Config(format!(
            "更新包验签失败，请重新下载：{err}"
        )));
    }
    crate::error::blocking(move || {
        update
            .install(bytes)
            .map_err(|err| AppError::Config(format!("安装更新失败：{err}")))
    })
    .await?;
    // Windows 启动安装器后退出；下一次下载会按签名清理旧缓存。
    let _ = download::clear_cache(&cache).await;
    app.request_restart();
    Ok(())
}
