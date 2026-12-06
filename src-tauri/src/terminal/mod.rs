use crate::error::{blocking, AppError, AppResult};
use portable_pty::{native_pty_system, Child, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{ipc::Channel, State};

const READ_BUF_SIZE: usize = 8192;
const COALESCE_WINDOW: Duration = Duration::from_millis(6);
const MAX_BATCH_BYTES: usize = 32 * 1024;
const OUTPUT_QUEUE_CAPACITY: usize = 32;
const BASE64_TABLE: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

struct Session {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    killer: Box<dyn ChildKiller + Send + Sync>,
}

struct SpawnedShell {
    session: Session,
    reader: Box<dyn Read + Send>,
    child: Box<dyn Child + Send + Sync>,
}

#[derive(Clone, Default)]
pub struct Sessions(Arc<Mutex<HashMap<String, Arc<Mutex<Session>>>>>);

impl Sessions {
    fn get(&self, id: &str) -> AppResult<Arc<Mutex<Session>>> {
        self.0
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| AppError::NotFound("终端会话已结束".into()))
    }

    pub fn clear(&self) {
        let sessions = std::mem::take(&mut *self.0.lock().unwrap());
        for session in sessions.into_values() {
            let _ = session.lock().unwrap().killer.kill();
        }
    }

    fn remove(&self, id: &str, terminate: bool) {
        let session = self.0.lock().unwrap().remove(id);
        if let Some(session) = session {
            if terminate {
                let _ = session.lock().unwrap().killer.kill();
            }
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(tag = "type", content = "data", rename_all = "camelCase")]
pub enum TerminalEvent {
    Output(String),
    Exit,
}

fn encode_base64(input: &[u8]) -> String {
    if input.is_empty() {
        return String::new();
    }
    let mut out = Vec::with_capacity(input.len().div_ceil(3) * 4);
    let mut chunks = input.chunks_exact(3);
    for chunk in &mut chunks {
        let n = ((chunk[0] as u32) << 16) | ((chunk[1] as u32) << 8) | (chunk[2] as u32);
        out.push(BASE64_TABLE[((n >> 18) & 0x3f) as usize]);
        out.push(BASE64_TABLE[((n >> 12) & 0x3f) as usize]);
        out.push(BASE64_TABLE[((n >> 6) & 0x3f) as usize]);
        out.push(BASE64_TABLE[(n & 0x3f) as usize]);
    }
    match chunks.remainder() {
        [a] => {
            let n = (*a as u32) << 16;
            out.push(BASE64_TABLE[((n >> 18) & 0x3f) as usize]);
            out.push(BASE64_TABLE[((n >> 12) & 0x3f) as usize]);
            out.push(b'=');
            out.push(b'=');
        }
        [a, b] => {
            let n = ((*a as u32) << 16) | ((*b as u32) << 8);
            out.push(BASE64_TABLE[((n >> 18) & 0x3f) as usize]);
            out.push(BASE64_TABLE[((n >> 12) & 0x3f) as usize]);
            out.push(BASE64_TABLE[((n >> 6) & 0x3f) as usize]);
            out.push(b'=');
        }
        _ => {}
    }
    String::from_utf8(out).expect("base64 output is valid ASCII")
}

/// 合并高频突发终端输出：空闲后首包立即发送（保持交互键入 0ms 额外延迟），
/// 突发期间在 `coalesce_window` 内最多合并到 `max_batch_bytes` 后再发出。
fn pump_output<F>(
    rx: mpsc::Receiver<Vec<u8>>,
    coalesce_window: Duration,
    max_batch_bytes: usize,
    mut emit: F,
) -> bool
where
    F: FnMut(&[u8]) -> bool,
{
    let max_batch_bytes = max_batch_bytes.max(1);
    let mut batch = Vec::new();
    let mut last_flush: Option<Instant> = None;

    loop {
        let first = match rx.recv() {
            Ok(chunk) => chunk,
            Err(_) => return true,
        };
        if first.is_empty() {
            continue;
        }
        batch.extend_from_slice(&first);

        let now = Instant::now();
        let was_idle = match last_flush {
            None => true,
            Some(prev) => now.saturating_duration_since(prev) >= coalesce_window,
        };

        if was_idle {
            loop {
                if batch.len() >= max_batch_bytes {
                    break;
                }
                match rx.try_recv() {
                    Ok(chunk) => {
                        if chunk.is_empty() {
                            continue;
                        }
                        if !batch.is_empty() && batch.len() + chunk.len() > max_batch_bytes {
                            if !emit(&batch) {
                                return false;
                            }
                            batch.clear();
                            last_flush = Some(Instant::now());
                            batch.extend_from_slice(&chunk);
                            break;
                        }
                        batch.extend_from_slice(&chunk);
                    }
                    Err(mpsc::TryRecvError::Empty) => {
                        if !emit(&batch) {
                            return false;
                        }
                        batch.clear();
                        last_flush = Some(Instant::now());
                        break;
                    }
                    Err(mpsc::TryRecvError::Disconnected) => {
                        return emit(&batch);
                    }
                }
            }
            if batch.is_empty() {
                continue;
            }
            if batch.len() >= max_batch_bytes {
                if !emit(&batch) {
                    return false;
                }
                batch.clear();
                last_flush = Some(Instant::now());
                continue;
            }
        }

        let mut deadline = Instant::now() + coalesce_window;
        loop {
            if batch.len() >= max_batch_bytes {
                if !emit(&batch) {
                    return false;
                }
                batch.clear();
                last_flush = Some(Instant::now());
                break;
            }

            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                if !emit(&batch) {
                    return false;
                }
                batch.clear();
                last_flush = Some(Instant::now());
                break;
            }

            match rx.recv_timeout(remaining) {
                Ok(chunk) => {
                    if chunk.is_empty() {
                        continue;
                    }
                    if !batch.is_empty() && batch.len() + chunk.len() > max_batch_bytes {
                        if !emit(&batch) {
                            return false;
                        }
                        batch.clear();
                        last_flush = Some(Instant::now());
                        batch.extend_from_slice(&chunk);
                        deadline = Instant::now() + coalesce_window;
                    } else {
                        batch.extend_from_slice(&chunk);
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    if !batch.is_empty() {
                        if !emit(&batch) {
                            return false;
                        }
                        batch.clear();
                        last_flush = Some(Instant::now());
                    }
                    break;
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    if !batch.is_empty() {
                        return emit(&batch);
                    }
                    return true;
                }
            }
        }
    }
}

fn size(cols: u16, rows: u16) -> AppResult<PtySize> {
    if cols == 0 || rows == 0 {
        return Err(AppError::invalid("终端尺寸无效"));
    }
    Ok(PtySize {
        cols,
        rows,
        pixel_width: 0,
        pixel_height: 0,
    })
}

fn pty_error(err: impl std::fmt::Display) -> AppError {
    std::io::Error::other(format!("终端操作失败：{err}")).into()
}

fn spawn(repo: &Path, size: PtySize) -> AppResult<SpawnedShell> {
    if !repo.is_absolute() || !repo.join(".git").exists() {
        return Err(AppError::invalid("仓库目录无效"));
    }
    let pair = native_pty_system().openpty(size).map_err(pty_error)?;
    let reader = pair.master.try_clone_reader().map_err(pty_error)?;
    let writer = pair.master.take_writer().map_err(pty_error)?;
    let mut cmd = CommandBuilder::new_default_prog();
    cmd.cwd(repo);
    cmd.env("TERM", "xterm-256color");
    let child = pair.slave.spawn_command(cmd).map_err(pty_error)?;
    Ok(SpawnedShell {
        session: Session {
            master: pair.master,
            writer,
            killer: child.clone_killer(),
        },
        reader,
        child,
    })
}

#[tauri::command]
pub async fn terminal_open(
    sessions: State<'_, Sessions>,
    repo_path: String,
    cols: u16,
    rows: u16,
    on_event: Channel<TerminalEvent>,
) -> AppResult<String> {
    let sessions = sessions.inner().clone();
    blocking(move || {
        let SpawnedShell {
            session,
            mut reader,
            mut child,
        } = spawn(Path::new(&repo_path), size(cols, rows)?)?;
        let id = uuid::Uuid::new_v4().to_string();
        sessions
            .0
            .lock()
            .unwrap()
            .insert(id.clone(), Arc::new(Mutex::new(session)));
        // ConPTY 的输出管道会随控制台句柄关闭。先等待 shell 退出并释放 master，再读到 EOF。
        let finished = sessions.clone();
        let child_id = id.clone();
        std::thread::spawn(move || {
            let _ = child.wait();
            finished.remove(&child_id, false);
        });
        let reader_id = id.clone();
        let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(OUTPUT_QUEUE_CAPACITY);
        std::thread::spawn(move || {
            let mut buf = [0; READ_BUF_SIZE];
            while let Ok(count) = reader.read(&mut buf) {
                if count == 0 {
                    break;
                }
                if tx.send(buf[..count].to_vec()).is_err() {
                    break;
                }
            }
        });
        std::thread::spawn(move || {
            let completed = pump_output(rx, COALESCE_WINDOW, MAX_BATCH_BYTES, |bytes| {
                on_event
                    .send(TerminalEvent::Output(encode_base64(bytes)))
                    .is_ok()
            });
            if completed {
                let _ = on_event.send(TerminalEvent::Exit);
            } else {
                sessions.remove(&reader_id, true);
            }
        });
        Ok(id)
    })
    .await
}

#[tauri::command]
pub async fn terminal_write(
    sessions: State<'_, Sessions>,
    session_id: String,
    data: String,
) -> AppResult<()> {
    let session = sessions.get(&session_id)?;
    blocking(move || {
        let mut session = session.lock().unwrap();
        session.writer.write_all(data.as_bytes())?;
        session.writer.flush()?;
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn terminal_resize(
    sessions: State<'_, Sessions>,
    session_id: String,
    cols: u16,
    rows: u16,
) -> AppResult<()> {
    let session = sessions.get(&session_id)?;
    let size = size(cols, rows)?;
    blocking(move || {
        session
            .lock()
            .unwrap()
            .master
            .resize(size)
            .map_err(pty_error)
    })
    .await
}

#[tauri::command]
pub async fn terminal_close(sessions: State<'_, Sessions>, session_id: String) -> AppResult<()> {
    let sessions = sessions.inner().clone();
    blocking(move || {
        sessions.remove(&session_id, true);
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::testutil::TempRepo;

    fn decode_base64_for_test(input: &str) -> Vec<u8> {
        let bytes = input.as_bytes();
        assert_eq!(bytes.len() % 4, 0, "base64 length must be multiple of 4");
        let val = |b: u8| -> u8 {
            match b {
                b'A'..=b'Z' => b - b'A',
                b'a'..=b'z' => b - b'a' + 26,
                b'0'..=b'9' => b - b'0' + 52,
                b'+' => 62,
                b'/' => 63,
                _ => panic!("invalid base64 byte: {b}"),
            }
        };
        let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
        for chunk in bytes.chunks_exact(4) {
            let a = val(chunk[0]) as u32;
            let b = val(chunk[1]) as u32;
            let c = if chunk[2] == b'=' { 0 } else { val(chunk[2]) as u32 };
            let d = if chunk[3] == b'=' { 0 } else { val(chunk[3]) as u32 };
            let n = (a << 18) | (b << 12) | (c << 6) | d;
            out.push(((n >> 16) & 0xff) as u8);
            if chunk[2] != b'=' {
                out.push(((n >> 8) & 0xff) as u8);
            }
            if chunk[3] != b'=' {
                out.push((n & 0xff) as u8);
            }
        }
        out
    }

    #[test]
    fn encode_base64_matches_rfc4648_and_binary_round_trip() {
        let vectors = [
            ("", ""),
            ("f", "Zg=="),
            ("fo", "Zm8="),
            ("foo", "Zm9v"),
            ("foob", "Zm9vYg=="),
            ("fooba", "Zm9vYmE="),
            ("foobar", "Zm9vYmFy"),
        ];
        for (plain, expected) in vectors {
            assert_eq!(encode_base64(plain.as_bytes()), expected);
        }

        let all_bytes: Vec<u8> = (0u8..=255).collect();
        assert_eq!(decode_base64_for_test(&encode_base64(&all_bytes)), all_bytes);

        let mixed = b"\x1b[32m\xe4\xb8\xad\xe6\x96\x87\x1b[0m\x00\xff\x80";
        assert_eq!(decode_base64_for_test(&encode_base64(mixed)), mixed);
    }

    #[test]
    fn terminal_event_serializes_base64_output_and_exit() {
        let output = serde_json::to_value(TerminalEvent::Output(encode_base64(b"hi"))).unwrap();
        assert_eq!(output, serde_json::json!({ "type": "output", "data": "aGk=" }));
        let exit = serde_json::to_value(TerminalEvent::Exit).unwrap();
        assert_eq!(exit, serde_json::json!({ "type": "exit" }));
    }

    #[test]
    fn pump_output_flushes_first_idle_chunk_immediately() {
        let (tx, rx) = mpsc::channel();
        let (emitted_tx, emitted_rx) = mpsc::channel();
        let handle = std::thread::spawn(move || {
            pump_output(rx, Duration::from_millis(300), MAX_BATCH_BYTES, |bytes| {
                emitted_tx.send(bytes.to_vec()).is_ok()
            })
        });

        let started = Instant::now();
        tx.send(b"a".to_vec()).unwrap();
        let first = emitted_rx
            .recv_timeout(Duration::from_millis(120))
            .expect("idle chunk should flush without waiting for coalesce window");
        assert_eq!(first, b"a");
        assert!(started.elapsed() < Duration::from_millis(200));

        drop(tx);
        assert!(handle.join().unwrap());
    }

    #[test]
    fn pump_output_coalesces_rapid_burst_chunks() {
        let (tx, rx) = mpsc::channel();
        let (emitted_tx, emitted_rx) = mpsc::channel();
        let handle = std::thread::spawn(move || {
            pump_output(rx, Duration::from_millis(40), MAX_BATCH_BYTES, |bytes| {
                emitted_tx.send(bytes.to_vec()).is_ok()
            })
        });

        // 首包在空闲态立即发出
        tx.send(b"head:".to_vec()).unwrap();
        assert_eq!(
            emitted_rx.recv_timeout(Duration::from_millis(100)).unwrap(),
            b"head:"
        );

        // 突发多包在合并窗口内合并发出
        let mut expected = Vec::new();
        for i in 0..10 {
            let chunk = format!("line-{i}\n").into_bytes();
            expected.extend_from_slice(&chunk);
            tx.send(chunk).unwrap();
        }

        // 等窗口到期再关闭通道，验证不是因为 EOF 才合并
        let burst = emitted_rx.recv_timeout(Duration::from_millis(200)).unwrap();
        assert_eq!(burst, expected);

        drop(tx);
        assert!(handle.join().unwrap());
        assert!(emitted_rx.try_recv().is_err());
    }

    #[test]
    fn pump_output_respects_max_batch_bytes_cap() {
        let (tx, rx) = mpsc::channel();
        let (emitted_tx, emitted_rx) = mpsc::channel();
        let handle = std::thread::spawn(move || {
            pump_output(rx, Duration::from_millis(400), 16, |bytes| {
                emitted_tx.send(bytes.to_vec()).is_ok()
            })
        });

        tx.send(b"init".to_vec()).unwrap();
        assert_eq!(
            emitted_rx.recv_timeout(Duration::from_millis(100)).unwrap(),
            b"init"
        );

        let started = Instant::now();
        for chunk in [b"111111", b"222222", b"333333", b"444444"] {
            tx.send(chunk.to_vec()).unwrap();
        }
        // 6 + 6 = 12 <= 16，第 3 包会使长度超过 16，立即刷新前 12 字节而不等 400ms
        let batch1 = emitted_rx
            .recv_timeout(Duration::from_millis(150))
            .expect("batch exceeding cap should flush immediately");
        assert_eq!(batch1, b"111111222222");
        assert!(started.elapsed() < Duration::from_millis(250));

        drop(tx);
        let batch2 = emitted_rx.recv_timeout(Duration::from_millis(150)).unwrap();
        assert_eq!(batch2, b"333333444444");
        assert!(handle.join().unwrap());
    }

    #[test]
    fn pump_output_stops_cleanly_when_emit_fails() {
        let (tx, rx) = mpsc::channel();
        tx.send(b"hello".to_vec()).unwrap();
        tx.send(b"world".to_vec()).unwrap();
        drop(tx);
        let mut calls = 0;
        let completed = pump_output(rx, Duration::from_millis(20), MAX_BATCH_BYTES, |_| {
            calls += 1;
            false
        });
        assert!(!completed);
        assert_eq!(calls, 1);
    }

    #[test]
    fn shells_read_from_their_own_repo_and_close() {
        let first = TempRepo::new();
        let second = TempRepo::new();
        let mut sessions = Vec::new();
        for repo in [&first, &second] {
            let marker = uuid::Uuid::new_v4().to_string();
            repo.write("marker.txt", &marker);
            let SpawnedShell {
                mut session,
                reader,
                child,
            } = spawn(repo.path(), size(80, 24).unwrap()).unwrap();
            let (done, output) = mpsc::channel();
            let (requested, cursor_query) = mpsc::channel();
            std::thread::spawn(move || {
                use std::io::{BufRead, BufReader};
                let mut reader = BufReader::new(reader);
                let mut bytes = Vec::new();
                if cfg!(windows) {
                    while !bytes.ends_with(b"\x1b[6n") {
                        if reader.read_until(b'n', &mut bytes).unwrap() == 0 { return; }
                    }
                    let _ = requested.send(());
                }
                let _ = reader.read_to_end(&mut bytes);
                let _ = done.send(String::from_utf8_lossy(&bytes).into_owned());
            });
            // ConPTY 启用 INHERIT_CURSOR；正常界面由 xterm 回答初始光标位置查询。
            if cfg!(windows) {
                cursor_query.recv_timeout(Duration::from_secs(15)).expect("ConPTY cursor query");
                session.writer.write_all(b"\x1b[1;1R").unwrap();
                session.writer.flush().unwrap();
            }
            sessions.push((session, child, output, marker));
        }
        for (mut session, mut child, output, marker) in sessions {
            session.master.resize(size(90, 30).unwrap()).unwrap();
            let command = if cfg!(windows) {
                "type marker.txt & exit\r"
            } else {
                "cat marker.txt; exit\n"
            };
            session.writer.write_all(command.as_bytes()).unwrap();
            session.writer.flush().unwrap();
            let (exited, wait) = mpsc::channel();
            std::thread::spawn(move || { let _ = exited.send(child.wait()); });
            if wait.recv_timeout(Duration::from_secs(15)).is_err() {
                let _ = session.killer.kill();
                panic!("shell did not exit after receiving the exit command");
            }
            drop(session);
            assert!(output
                .recv_timeout(Duration::from_secs(12))
                .expect("shell exited")
                .contains(&marker));
        }
    }
}
