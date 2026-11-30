use serde::Serialize;
use std::time::Duration;
use tauri::AppHandle;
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

#[tauri::command]
pub async fn settings_install_update(app: AppHandle, version: String) -> AppResult<()> {
    // 安装前重新获取签名清单，确保安装的是用户刚刚确认的版本。
    let mut update = latest(&app)
        .await?
        .filter(|update| update.version == version)
        .ok_or_else(|| AppError::invalid("可用版本已变更，请重新检查更新"))?;
    update.timeout = Some(Duration::from_secs(300));
    update
        .download_and_install(|_, _| {}, || {})
        .await
        .map_err(|err| AppError::Config(format!("安装更新失败：{err}")))?;
    app.request_restart();
    Ok(())
}
