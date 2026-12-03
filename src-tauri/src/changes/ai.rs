use super::types::CommitAiConfig;
use crate::error::{AppError, AppResult};
use serde_json::{json, Value};
use std::io::Write;
use std::process::{Command, Stdio};
use tauri::Url;

pub(super) fn complete(config: &CommitAiConfig, system: &str, content: &str) -> AppResult<String> {
    let url = completion_url(config)?;
    let body = json!({
        "model": config.model.trim(),
        "messages": [
            { "role": "system", "content": system },
            { "role": "user", "content": content },
        ],
    });
    request_completion(&url, config.api_key.trim(), &body)
}

fn completion_url(config: &CommitAiConfig) -> AppResult<Url> {
    if config.model.trim().is_empty() || config.base_url.trim().is_empty() {
        return Err(AppError::invalid(
            "请先在设置的「AI 提交与冲突解决」中填写 API 地址和模型名",
        ));
    }
    if config.api_key.trim().chars().any(char::is_control) {
        return Err(AppError::invalid("API Key 含有无效字符"));
    }
    let mut url =
        Url::parse(config.base_url.trim()).map_err(|_| AppError::invalid("API 地址无效"))?;
    if !matches!(url.scheme(), "https" | "http")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(AppError::invalid("请填写 HTTP 或 HTTPS 的 API 基础地址"));
    }
    let path = url.path().trim_end_matches('/');
    let endpoint = if path.ends_with("/chat/completions") {
        path.to_owned()
    } else {
        format!("{path}/chat/completions")
    };
    url.set_path(&endpoint);
    Ok(url)
}

fn request_completion(url: &Url, key: &str, body: &Value) -> AppResult<String> {
    // curl 从 stdin 读取配置，密钥和差异不会出现在进程参数中。
    let mut input = format!("data-raw = {}\n", serde_json::to_string(&body.to_string())?);
    if !key.is_empty() {
        let header = serde_json::to_string(&format!("Authorization: Bearer {key}"))?;
        input.push_str(&format!("header = {header}\n"));
    }
    let mut cmd = Command::new("curl");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let mut child = cmd
        .args([
            "--disable",
            "--silent",
            "--globoff",
            "--max-time",
            "45",
            "--max-filesize",
            "1048576",
            "--header",
            "Content-Type: application/json",
            "--write-out",
            "\n%{http_code}",
            "--config",
            "-",
            "--url",
            url.as_str(),
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| AppError::Config("无法启动系统 curl，请检查是否已安装".into()))?;
    let written = child.stdin.take().unwrap().write_all(input.as_bytes());
    let output = child.wait_with_output()?;
    if !output.status.success() {
        let msg = match output.status.code() {
            Some(28) => "模型请求超时，请重试",
            Some(60) => "模型服务证书验证失败",
            Some(63) => "模型返回的数据过大",
            _ => "无法连接模型服务，请检查 API 地址和网络",
        };
        return Err(AppError::invalid(msg));
    }
    written?;
    let response = String::from_utf8_lossy(&output.stdout);
    let (body, code) = response
        .rsplit_once('\n')
        .ok_or_else(|| AppError::invalid("模型响应格式无效"))?;
    if !code.starts_with('2') {
        return Err(AppError::invalid(format!(
            "模型服务返回 HTTP {code}，请检查 API 地址、模型名和 Key"
        )));
    }
    let json: Value =
        serde_json::from_str(body).map_err(|_| AppError::invalid("模型服务没有返回有效 JSON"))?;
    json.pointer("/choices/0/message/content")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(String::from)
        .ok_or_else(|| AppError::invalid("模型返回了空内容"))
}
