//! 系统「打开方式」/ 命令行传入的文件路径与启动并行预读。
//!
//! 两个来源汇入同一条通道：
//!   1. 启动参数 —— Windows / Linux 的文件关联或命令行把路径放进 argv
//!      （POSIX 平台直接跑二进制时同样适用，属于通用兜底）；
//!   2. 运行期事件 —— macOS 上 Finder「打开方式」走 Apple Event（odoc），
//!      由 tao 转成 `RunEvent::Opened`，lib.rs 收到后调用 `push` 转发过来。
//!
//! 并行预读：只要在前端就绪前拿到文件路径（Windows/Linux argv 或 macOS 冷启动 odoc），
//! 立即在独立后台线程读盘并校验 UTF-8，与 WebView2/WKWebView 引导完全并行。
//! 前端调用 `frontend_ready` 时一步以二进制帧领回 `{ path, bytes }`，消除二次 IPC 往返。

use std::fs;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};
use std::thread::{self, JoinHandle};

use crate::watcher::AppState as WatchAppState;

// 运行期推送只在 macOS 用到（其余平台打开文件一律是新进程 → 走启动参数）。
#[cfg(target_os = "macos")]
use tauri::{AppHandle, Emitter, Manager};

/// 前端监听的事件名：运行期要求打开文件（见 [`push`]，仅 macOS）。
#[cfg(target_os = "macos")]
pub const OPEN_FILE_EVENT: &str = "open-file";

/// 状态字节：预读成功（后续为文件原始 UTF-8 字节）。
const STATUS_OK: u8 = 1;
/// 状态字节：预读失败（后续为 UTF-8 错误信息）。
const STATUS_ERR: u8 = 0;

/// 正在后台预读的启动文件。
struct QueuedFile {
    path: String,
    handle: JoinHandle<Result<Vec<u8>, String>>,
}

impl QueuedFile {
    /// 立即在后台线程中预读文件字节并校验 UTF-8。
    fn spawn(path: String) -> Self {
        let read_path = path.clone();
        let handle = thread::spawn(move || {
            let bytes = fs::read(&read_path).map_err(|e| format!("无法读取文件: {e}"))?;
            std::str::from_utf8(&bytes).map_err(|e| format!("无法读取文件: {e}"))?;
            Ok(bytes)
        });
        Self { path, handle }
    }
}

/// 将预读结果打包为二进制帧：`[status: u8][path_len: u32 BE][path UTF-8][payload UTF-8]`。
fn encode_startup_frame(path: &str, result: Result<&[u8], &str>) -> Vec<u8> {
    let path_bytes = path.as_bytes();
    let (status, payload): (u8, &[u8]) = match result {
        Ok(bytes) => (STATUS_OK, bytes),
        Err(msg) => (STATUS_ERR, msg.as_bytes()),
    };
    let mut buf = Vec::with_capacity(1 + 4 + path_bytes.len() + payload.len());
    buf.push(status);
    buf.extend_from_slice(&(path_bytes.len() as u32).to_be_bytes());
    buf.extend_from_slice(path_bytes);
    buf.extend_from_slice(payload);
    buf
}

/// 待领取的启动文件 + 前端就绪标记。
struct Pending {
    /// 前端是否已注册好监听（false 时一概入队，不发事件）。
    ready: bool,
    /// 待领取且已启动并行预读的文件（预览器一次只显示一个文件，保留最后一次请求即可）。
    queued: Option<QueuedFile>,
}

/// 全局状态（在 `lib.rs` 里 `.manage()`）。
pub struct PendingOpen(Mutex<Pending>);

/// 初始化状态：启动参数里若已带文件，立即启动后台线程并行预读。
pub fn init_state() -> PendingOpen {
    PendingOpen(Mutex::new(Pending {
        ready: false,
        queued: initial_file_from_args().map(QueuedFile::spawn),
    }))
}

/// 从启动参数里取第一个「磁盘上真实存在的文件」。
///
/// 用「是否存在」而不是「是否以 `-` 开头」来过滤，可以顺带干掉系统塞进来的
/// 非文件参数（macOS 的 `-psn_0_1234`、各种命令行开关）。
/// 每个参数一次 stat，参数通常只有一个，开销可忽略。
fn initial_file_from_args() -> Option<String> {
    std::env::args_os().skip(1).find_map(|arg| {
        let path = PathBuf::from(arg);
        path.is_file().then(|| path.to_string_lossy().into_owned())
    })
}

/// 前端就绪：标记可用并一步以二进制 IPC 领回已预读的启动文件（无则返回空响应）。
///
/// 响应格式：
/// - 0 字节：无启动文件；
/// - `[1][path_len: u32 BE][path UTF-8][file UTF-8 bytes]`：预读成功；
/// - `[0][path_len: u32 BE][path UTF-8][error UTF-8 bytes]`：预读失败。
#[tauri::command]
pub async fn frontend_ready(
    state: tauri::State<'_, PendingOpen>,
    watch_state: tauri::State<'_, WatchAppState>,
) -> Result<tauri::ipc::Response, String> {
    let queued = {
        let mut pending = lock(&state);
        pending.ready = true;
        pending.queued.take()
    };

    let Some(qf) = queued else {
        return Ok(tauri::ipc::Response::new(Vec::<u8>::new()));
    };

    let known = watch_state.known();
    let frame = tauri::async_runtime::spawn_blocking(move || {
        let read_res = match qf.handle.join() {
            Ok(res) => res,
            Err(_) => Err("启动预读线程异常退出".to_string()),
        };
        match read_res {
            Ok(bytes) => {
                known.record(&qf.path, &bytes);
                encode_startup_frame(&qf.path, Ok(&bytes))
            }
            Err(err) => encode_startup_frame(&qf.path, Err(&err)),
        }
    })
    .await
    .map_err(|e| format!("领取启动文件任务异常: {e}"))?;

    Ok(tauri::ipc::Response::new(frame))
}

/// 运行期要求打开文件：前端已就绪就发事件，否则先入队并立即并行预读。
///
/// 仅 macOS 需要 —— 那里系统会复用已运行的进程（Finder 的 odoc 事件），
/// 其余平台每次打开文件都是新进程，路径由启动参数带进来。
#[cfg(target_os = "macos")]
pub fn push(app: &AppHandle, path: String) {
    let state = app.state::<PendingOpen>();
    let mut pending = lock(&state);
    if pending.ready {
        drop(pending);
        let _ = app.emit(OPEN_FILE_EVENT, path);
    } else {
        pending.queued = Some(QueuedFile::spawn(path));
    }
}

/// 取锁：中毒也继续用（宁可丢弃旧值也不 panic，预览器不能崩）。
fn lock(state: &PendingOpen) -> MutexGuard<'_, Pending> {
    state.0.lock().unwrap_or_else(|e| e.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encode_startup_frame_ok_and_empty_and_err() {
        let path = "/Users/测试/doc.md";
        let f_ok = encode_startup_frame(path, Ok(b"# Hi"));
        assert_eq!(f_ok[0], STATUS_OK);
        let plen = u32::from_be_bytes([f_ok[1], f_ok[2], f_ok[3], f_ok[4]]) as usize;
        assert_eq!(&f_ok[5..5 + plen], path.as_bytes());
        assert_eq!(&f_ok[5 + plen..], b"# Hi");

        // Empty file still produces non-empty frame with STATUS_OK.
        let f_empty = encode_startup_frame("empty.md", Ok(b""));
        assert_eq!(f_empty[0], STATUS_OK);
        assert_eq!(f_empty.len(), 1 + 4 + "empty.md".len());

        let f_err = encode_startup_frame(path, Err("无法读取文件: not found"));
        assert_eq!(f_err[0], STATUS_ERR);
        let plen2 = u32::from_be_bytes([f_err[1], f_err[2], f_err[3], f_err[4]]) as usize;
        assert_eq!(&f_err[5 + plen2..], "无法读取文件: not found".as_bytes());
    }

    #[test]
    fn queued_file_preloads_in_background() {
        let dir = std::env::temp_dir().join(format!(
            "md-viewer-open-test-{}",
            std::process::id()
        ));
        let _ = fs::create_dir_all(&dir);
        let file = dir.join("中文.md");
        fs::write(&file, "你好 Markdown").unwrap();

        let qf = QueuedFile::spawn(file.to_string_lossy().into_owned());
        let bytes = qf.handle.join().unwrap().unwrap();
        assert_eq!(bytes, "你好 Markdown".as_bytes());

        // Invalid UTF-8 rejected cleanly.
        let bad = dir.join("bad.md");
        fs::write(&bad, [0xff, 0xfe, 0xfd]).unwrap();
        let qf_bad = QueuedFile::spawn(bad.to_string_lossy().into_owned());
        assert!(qf_bad.handle.join().unwrap().is_err());

        let _ = fs::remove_file(&file);
        let _ = fs::remove_file(&bad);
        let _ = fs::remove_dir(&dir);
    }
}
