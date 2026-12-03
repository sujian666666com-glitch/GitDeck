use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;

use super::*;

struct Server {
    url: Url,
    stop: Arc<AtomicBool>,
    worker: Option<thread::JoinHandle<()>>,
}

impl Server {
    fn start(serve: impl Fn(TcpStream, &str) + Send + 'static) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let stopped = stop.clone();
        let worker = thread::spawn(move || {
            for connection in listener.incoming() {
                if stopped.load(Ordering::SeqCst) {
                    break;
                }
                let socket = connection.unwrap();
                let mut reader = BufReader::new(&socket);
                let mut range = String::new();
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                        break;
                    }
                    if let Some(value) = line.to_lowercase().strip_prefix("range: bytes=") {
                        range = value.trim().to_owned();
                    }
                }
                serve(socket, &range);
            }
        });
        Self {
            url: format!("http://{addr}/package").parse().unwrap(),
            stop,
            worker: Some(worker),
        }
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect(self.url.socket_addrs(|| None).unwrap()[0]);
        self.worker.take().unwrap().join().unwrap();
    }
}

#[test]
fn resumes_interrupted_ranges_and_reuses_only_the_same_signed_package() {
    let data: Vec<u8> = (0..CHUNK as usize * 2 + 53)
        .map(|i| (i % 239) as u8)
        .collect();
    let payload = data.clone();
    let requests = Arc::new(Mutex::new(Vec::new()));
    let log = requests.clone();
    let dropped = AtomicBool::new(false);
    let server = Server::start(move |mut socket, range| {
        log.lock().unwrap().push(range.to_owned());
        let (from, to) = range.split_once('-').unwrap();
        let (start, end) = (from.parse::<usize>().unwrap(), to.parse::<usize>().unwrap());
        write!(socket, "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {range}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",payload.len(), end-start+1).unwrap();
        let bytes = &payload[start..=end];
        if start == 0 && end != 0 && !dropped.swap(true, Ordering::SeqCst) {
            socket.write_all(&bytes[..32768]).unwrap();
            socket.flush().unwrap();
            thread::sleep(Duration::from_millis(50));
        } else {
            let _ = socket.write_all(bytes);
        }
    });
    let tmp = tempfile::tempdir().unwrap();
    let cache = tmp.path().join("update");
    let received = AtomicUsize::new(0);
    tauri::async_runtime::block_on(async {
        let bytes = package(&server.url, "first", &cache, |n, len| {
            assert_eq!(len, Some(data.len() as u64));
            received.fetch_add(n, Ordering::SeqCst);
        })
        .await
        .unwrap();
        assert_eq!(bytes, data);
        assert_eq!(received.load(Ordering::SeqCst), data.len());
        assert!(requests
            .lock()
            .unwrap()
            .contains(&format!("32768-{}", CHUNK - 1)));
        requests.lock().unwrap().clear();
        assert_eq!(
            package(&server.url, "first", &cache, |_, _| {})
                .await
                .unwrap(),
            data
        );
        assert_eq!(*requests.lock().unwrap(), ["0-0"]);
        requests.lock().unwrap().clear();
        assert_eq!(
            package(&server.url, "next", &cache, |_, _| {})
                .await
                .unwrap(),
            data
        );
        assert!(requests.lock().unwrap().len() > 1);
    });
}

#[test]
fn accepts_full_body_when_the_server_ignores_range() {
    let server = Server::start(|mut socket, _| {
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello")
            .unwrap();
    });
    let tmp = tempfile::tempdir().unwrap();
    let result = tauri::async_runtime::block_on(package(
        &server.url,
        "sig",
        &tmp.path().join("update"),
        |_, _| {},
    ))
    .unwrap();
    assert_eq!(result, b"hello");
}

#[test]
fn rejects_a_mismatched_partial_response() {
    let server = Server::start(|mut socket, _| {
        socket.write_all(b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 9-9/10\r\nContent-Length: 1\r\nConnection: close\r\n\r\nx").unwrap();
    });
    let tmp = tempfile::tempdir().unwrap();
    let result = tauri::async_runtime::block_on(package(
        &server.url,
        "sig",
        &tmp.path().join("update"),
        |_, _| {},
    ));
    assert!(result.unwrap_err().to_string().contains("范围"));
}

#[test]
fn retry_after_failure_keeps_the_prefix_and_validates_the_range() {
    let allow_retry = Arc::new(AtomicBool::new(false));
    let ready = allow_retry.clone();
    let server = Server::start(move |mut socket, range| match range {
        "0-0" => {
            let _ = socket.write_all(b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-0/8\r\nContent-Length: 1\r\nConnection: close\r\n\r\na");
        }
        "0-7" => {
            socket.write_all(b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-7/8\r\nContent-Length: 8\r\nConnection: close\r\n\r\nabcd").unwrap();
            socket.flush().unwrap();
            thread::sleep(Duration::from_millis(40));
        }
        "4-7" if ready.load(Ordering::SeqCst) => {
            let _ = socket.write_all(b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 4-7/8\r\nContent-Length: 4\r\nConnection: close\r\n\r\nefgh");
        }
        "4-7" => {
            let _ = socket.write_all(b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-3/8\r\nContent-Length: 4\r\nConnection: close\r\n\r\nxxxx");
        }
        _ => panic!("unexpected range {range}"),
    });
    let tmp = tempfile::tempdir().unwrap();
    let cache = tmp.path().join("update");
    tauri::async_runtime::block_on(async {
        let error = package(&server.url, "sig", &cache, |_, _| {})
            .await
            .unwrap_err();
        assert!(error.to_string().contains("范围"));
        assert_eq!(fs::read(cache.join("0")).await.unwrap(), b"abcd");
        allow_retry.store(true, Ordering::SeqCst);
        let received = package(&server.url, "sig", &cache, |_, _| {})
            .await
            .unwrap();
        assert_eq!(received, b"abcdefgh");
    });
}
