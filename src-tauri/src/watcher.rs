//! 文件监听（异步 + 父目录监听兼容原子保存 + 防抖 + 自写内容哈希去重）。
//!
//! 设计：同一时间只监听一个文件（预览器一次只显示一个文件）。
//! - 监听父目录（NonRecursive）并按规范化文件名过滤，兼容外部编辑器「写临时文件再 rename 替换」的原子保存；
//! - 独立轻量防抖线程：普通文件 100 ms，大文件（>= 300 KB）350 ms，合并突发写入风暴；
//! - 基于 64-bit FNV-1a + 字节长度的内容指纹过滤自写回环与无变更写入，避免冗余读盘与 IPC；
//! - 原子递增版本号 watch_gen 防止快速切文件时的并发竞态。

use std::borrow::Cow;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use tauri::{AppHandle, Emitter};

/// 大文件阈值：与前端 `LARGE_FILE_BYTES`（300 KB）一致。
const LARGE_FILE_BYTES: u64 = 300_000;
/// 普通文件防抖窗口。
const DEBOUNCE_NORMAL: Duration = Duration::from_millis(100);
/// 大文件防抖窗口。
const DEBOUNCE_LARGE: Duration = Duration::from_millis(350);
/// 文件暂时被外部编辑器锁住/替换中时的单次重试等待。
const READ_RETRY_DELAY: Duration = Duration::from_millis(120);

/// 内容指纹：(字节长度, 64-bit FNV-1a 哈希)。
pub type ContentDigest = (usize, u64);

/// 计算字节切片的 64-bit FNV-1a + 长度指纹（零额外依赖、GB/s 级吞吐）。
pub fn content_digest(bytes: &[u8]) -> ContentDigest {
    const FNV_OFFSET_BASIS: u64 = 0xcbf29ce484222325;
    const FNV_PRIME: u64 = 0x00000100000001b3;
    let mut hash = FNV_OFFSET_BASIS;
    for &b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(FNV_PRIME);
    }
    (bytes.len(), hash)
}

/// 将已解析路径转为跨模块一致的归一化键（Windows 下统一 `/` 与 `\\?\` / `\\?\UNC\` 前缀）。
fn normalize_resolved_path_key(resolved: &Path) -> String {
    let raw = resolved.to_string_lossy();
    #[cfg(target_os = "windows")]
    let raw: Cow<'_, str> = if raw.contains('/') {
        Cow::Owned(raw.replace('/', r"\"))
    } else {
        raw
    };
    let stripped = strip_extended_prefix(&raw);
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
        stripped.to_lowercase()
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        stripped.into_owned()
    }
}

/// 规范化路径键（用于跨模块比对当前打开/写入文件）。
///
/// - 优先 canonicalize 目标文件以消除 macOS `/var` <-> `/private/var` 等符号链接差异；
/// - 若文件尚未创建（如「另存为」新文件）或短暂处于原子替换间隙，则 canonicalize 其父目录
///   再拼回文件名，确保 Windows（`\\?\` 前缀）与 macOS（`/private` 前缀）在写盘前后产出完全一致的键；
/// - 在 Windows 与 macOS 上对常见大小写不敏感文件系统做小写归一化。
fn normalize_path_key(path: &Path) -> String {
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| {
        if let Some(name) = path.file_name() {
            let parent = path
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or_else(|| Path::new("."));
            if let Ok(canon_parent) = fs::canonicalize(parent) {
                return canon_parent.join(name);
            }
        }
        path.to_path_buf()
    });
    normalize_resolved_path_key(&resolved)
}

/// 归一化 Windows canonicalize 的 `\\?\` / `\\?\UNC\` 扩展路径前缀，便于与 notify 事件路径比对目录。
///
/// - `\\?\UNC\server\share...` -> `\\server\share...`（保留 UNC 前导 `\\`）；
/// - `\\?\C:\...` -> `C:\...`（仅剥离盘符路径前缀，保留 `\\?\Volume{...}\...` 等卷 GUID 路径避免与相对路径冲突）；
/// - 其余路径（及非 Windows 平台）原样返回。
fn strip_extended_prefix(s: &str) -> Cow<'_, str> {
    #[cfg(target_os = "windows")]
    {
        if s.len() >= 8 && s.as_bytes()[..8].eq_ignore_ascii_case(br"\\?\UNC\") {
            return Cow::Owned(format!(r"\\{}", &s[8..]));
        }
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            let bytes = rest.as_bytes();
            if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
                return Cow::Borrowed(rest);
            }
        }
    }
    Cow::Borrowed(s)
}

/// 去除目录路径尾部多余的路径分隔符（保留驱动器根 `C:\`、单根 `\`、UNC 前导 `\\` 与 POSIX `/`）。
fn trim_trailing_dir_sep(s: &str) -> &str {
    #[cfg(target_os = "windows")]
    {
        let mut cur = s;
        while let Some(without) = cur.strip_suffix('\\') {
            if without.is_empty()
                || without == r"\"
                || (without.len() == 2
                    && without.as_bytes()[0].is_ascii_alphabetic()
                    && without.as_bytes()[1] == b':')
            {
                break;
            }
            cur = without;
        }
        cur
    }
    #[cfg(not(target_os = "windows"))]
    {
        let trimmed = s.trim_end_matches('/');
        if trimmed.is_empty() && !s.is_empty() {
            "/"
        } else {
            trimmed
        }
    }
}

/// 将目录路径归一化为可跨 `canonicalize` 与 `notify` 事件直接比对的字符串。
fn normalize_dir_for_compare(dir: &Path) -> String {
    let raw = dir.to_string_lossy();
    #[cfg(target_os = "windows")]
    let raw: Cow<'_, str> = if raw.contains('/') {
        Cow::Owned(raw.replace('/', r"\"))
    } else {
        raw
    };
    let stripped = strip_extended_prefix(&raw);
    let trimmed = trim_trailing_dir_sep(&stripped);
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
        trimmed.to_lowercase()
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        trimmed.to_owned()
    }
}

/// 比较事件路径是否精确命中被监听父目录中的目标文件。
///
/// 除比对文件名外，当事件路径包含父目录时同步校验父目录是否等于 `watch_dir`，
/// 防止 macOS FSEvents 在极端情况下漏出子目录同名文件事件导致无意义读盘。
fn event_path_matches(
    event_path: &Path,
    watch_dir: &Path,
    target_name: &std::ffi::OsStr,
) -> bool {
    if !file_name_matches(event_path, target_name) {
        return false;
    }
    let Some(parent) = event_path.parent().filter(|p| !p.as_os_str().is_empty()) else {
        return true;
    };
    normalize_dir_for_compare(parent) == normalize_dir_for_compare(watch_dir)
}

/// 比较两个文件名是否指向同一目标（Windows / macOS 大小写不敏感，其余精确匹配）。
fn file_name_matches(event_path: &Path, target_name: &std::ffi::OsStr) -> bool {
    let Some(name) = event_path.file_name() else {
        return false;
    };
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
        match (name.to_str(), target_name.to_str()) {
            (Some(a), Some(b)) => a.to_lowercase() == b.to_lowercase(),
            _ => name == target_name,
        }
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        name == target_name
    }
}

/// 记录最近由本应用读取/写入的文件内容指纹（跨线程共享，支持多路径防导出 HTML 顶掉当前打开文件指纹）。
#[derive(Clone, Default)]
pub struct KnownContent {
    inner: Arc<Mutex<HashMap<String, ContentDigest>>>,
}

impl KnownContent {
    /// 记录指定路径的已知内容指纹（读取完成、预读完成或写入磁盘前调用），返回旧指纹以便写入失败时回滚。
    pub fn record(&self, path: &str, bytes: &[u8]) -> Option<ContentDigest> {
        let key = normalize_path_key(Path::new(path));
        let digest = content_digest(bytes);
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.len() >= 16 && !guard.contains_key(&key) {
            guard.clear();
        }
        guard.insert(key, digest)
    }

    /// 写入失败时恢复写入前的已知指纹（若此前无记录则移除），避免破坏既有自写抑制状态。
    pub fn restore(&self, path: &str, prev: Option<ContentDigest>) {
        let key = normalize_path_key(Path::new(path));
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        match prev {
            Some(digest) => {
                guard.insert(key, digest);
            }
            None => {
                guard.remove(&key);
            }
        }
    }

    /// 若内容指纹与已知指纹一致则返回 false；若不同则更新并返回 true。
    pub fn check_and_update(&self, path: &Path, digest: ContentDigest) -> bool {
        let key = normalize_path_key(path);
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.get(&key).copied() == Some(digest) {
            return false;
        }
        if guard.len() >= 16 && !guard.contains_key(&key) {
            guard.clear();
        }
        guard.insert(key, digest);
        true
    }
}

enum DebounceMsg {
    Event,
    Stop,
}

/// 当前监听的 watcher 与防抖线程停止句柄。
struct WatchState {
    #[allow(dead_code)]
    watcher: RecommendedWatcher,
    stop_tx: mpsc::Sender<DebounceMsg>,
}

impl Drop for WatchState {
    fn drop(&mut self) {
        let _ = self.stop_tx.send(DebounceMsg::Stop);
    }
}

/// 全局监听状态（单文件）。
pub struct AppState {
    watch: Arc<Mutex<Option<WatchState>>>,
    watch_gen: Arc<AtomicU64>,
    known: KnownContent,
}

impl AppState {
    /// 获取可克隆的已知内容指纹跟踪器，供命令与启动预读模块更新。
    pub fn known(&self) -> KnownContent {
        self.known.clone()
    }
}

/// 初始化应用状态（在 run() 中注册）。
pub fn init_state() -> AppState {
    AppState {
        watch: Arc::new(Mutex::new(None)),
        watch_gen: Arc::new(AtomicU64::new(0)),
        known: KnownContent::default(),
    }
}

/// 防抖线程主循环：合并高频事件后读盘比对指纹，仅在内容真变化时触发回调。
fn run_debounce_loop<F>(
    rx: mpsc::Receiver<DebounceMsg>,
    target_path: PathBuf,
    known: KnownContent,
    mut on_changed: F,
) where
    F: FnMut(),
{
    loop {
        match rx.recv() {
            Ok(DebounceMsg::Event) => {}
            Ok(DebounceMsg::Stop) | Err(_) => return,
        }

        // 根据文件大小自适应防抖窗口。
        let delay = match fs::metadata(&target_path) {
            Ok(meta) if meta.len() >= LARGE_FILE_BYTES => DEBOUNCE_LARGE,
            _ => DEBOUNCE_NORMAL,
        };

        // 尾部防抖：窗口内持续收到写入事件则顺延，合并为单次通知。
        loop {
            match rx.recv_timeout(delay) {
                Ok(DebounceMsg::Event) => continue,
                Ok(DebounceMsg::Stop) | Err(RecvTimeoutError::Disconnected) => return,
                Err(RecvTimeoutError::Timeout) => break,
            }
        }

        // 读取磁盘内容；若外部编辑器正在原子替换或短暂持锁，完整等待重试窗口后再读一次
        // （期间若收到新的 Event 不提前打断等待，仅在 Stop/Disconnected 时立刻退出）。
        let bytes = match fs::read(&target_path) {
            Ok(b) => b,
            Err(_) => {
                let deadline = Instant::now() + READ_RETRY_DELAY;
                while let Some(rem) = deadline.checked_duration_since(Instant::now()) {
                    if rem.is_zero() {
                        break;
                    }
                    match rx.recv_timeout(rem) {
                        Ok(DebounceMsg::Event) => continue,
                        Ok(DebounceMsg::Stop) | Err(RecvTimeoutError::Disconnected) => return,
                        Err(RecvTimeoutError::Timeout) => break,
                    }
                }
                match fs::read(&target_path) {
                    Ok(b) => b,
                    Err(_) => continue,
                }
            }
        };

        let digest = content_digest(&bytes);
        if known.check_and_update(&target_path, digest) {
            on_changed();
        }
    }
}

/// 开始监听指定文件（全异步）。切换文件时原子替换旧 watcher。
///
/// 事件名：`file-changed`，payload 为文件路径（字符串）。
#[tauri::command]
pub async fn watch_file(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    path: String,
) -> Result<(), String> {
    let my_gen = state.watch_gen.fetch_add(1, Ordering::SeqCst) + 1;
    let watch_arc = Arc::clone(&state.watch);
    let gen_arc = Arc::clone(&state.watch_gen);
    let known = state.known();

    tauri::async_runtime::spawn_blocking(move || {
        let path_buf = PathBuf::from(&path);
        let target_name = path_buf
            .file_name()
            .ok_or_else(|| "无效的文件路径：缺少文件名".to_string())?
            .to_os_string();

        // 监听父目录（NonRecursive）以兼容外部编辑器写临时文件后 rename 覆盖的原子保存。
        let raw_parent = path_buf
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."));
        let watch_dir = fs::canonicalize(&raw_parent).unwrap_or(raw_parent);

        let (tx, rx) = mpsc::channel::<DebounceMsg>();
        let notify_tx = tx.clone();

        // 启动防抖与指纹比对线程。
        {
            let app = app.clone();
            let emit_path = path.clone();
            let target_path = path_buf.clone();
            let known = known.clone();
            thread::Builder::new()
                .name("md-viewer-watch-debounce".into())
                .spawn(move || {
                    run_debounce_loop(rx, target_path, known, move || {
                        let _ = app.emit("file-changed", &emit_path);
                    });
                })
                .map_err(|e| format!("启动监听防抖线程失败: {e}"))?;
        }

        // 构建 OS watcher：只转发命中目标目录与目标文件名的写入/创建事件。
        let handler = {
            let app = app.clone();
            let watch_dir_for_cb = watch_dir.clone();
            move |res: notify::Result<Event>| match res {
                Ok(event) => {
                    let is_write = matches!(
                        event.kind,
                        EventKind::Modify(_) | EventKind::Create(_) | EventKind::Any
                    );
                    if !is_write {
                        return;
                    }
                    // macOS FSEvents 极端聚合事件可能 paths 为空，此时交给防抖+哈希兜底；
                    // 正常情况校验父目录与文件名，避免同目录其他文件或子目录同名文件触发读盘。
                    let matched = event.paths.is_empty()
                        || event.paths.iter().any(|p| {
                            event_path_matches(p, &watch_dir_for_cb, &target_name)
                        });
                    if matched {
                        let _ = notify_tx.send(DebounceMsg::Event);
                    }
                }
                Err(e) => {
                    let _ = app.emit("watch-error", format!("{e}"));
                }
            }
        };

        let mut watcher = notify::recommended_watcher(handler)
            .map_err(|e| format!("创建 watcher 失败: {e}"))?;

        watcher
            .watch(&watch_dir, RecursiveMode::NonRecursive)
            .map_err(|e| format!("监听目录失败: {e}"))?;

        let new_state = WatchState {
            watcher,
            stop_tx: tx,
        };

        // 安装前检查版本号，若期间有更新的 watch/unwatch 请求则直接丢弃自身。
        let old_state = {
            let mut guard = watch_arc.lock().unwrap_or_else(|e| e.into_inner());
            if gen_arc.load(Ordering::SeqCst) != my_gen {
                // 新请求已到达，让 new_state 在锁外释放。
                drop(guard);
                drop(new_state);
                return Ok(());
            }
            guard.replace(new_state)
        };
        // 在锁外释放旧 watcher 与防抖线程，避免阻塞其他调用。
        drop(old_state);

        Ok(())
    })
    .await
    .map_err(|e| format!("监听任务异常: {e}"))?
}

/// 停止监听（全异步）。
#[tauri::command]
pub async fn unwatch_file(state: tauri::State<'_, AppState>) -> Result<(), String> {
    state.watch_gen.fetch_add(1, Ordering::SeqCst);
    let watch_arc = Arc::clone(&state.watch);

    tauri::async_runtime::spawn_blocking(move || {
        let old_state = {
            let mut guard = watch_arc.lock().unwrap_or_else(|e| e.into_inner());
            guard.take()
        };
        drop(old_state);
    })
    .await
    .map_err(|e| format!("停止监听任务异常: {e}"))?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    #[test]
    fn content_digest_distinguishes_changes() {
        let d1 = content_digest(b"# Hello\n");
        let d2 = content_digest(b"# Hello!\n");
        let d3 = content_digest(b"# Hello\n");
        assert_eq!(d1, d3);
        assert_ne!(d1, d2);
        assert_eq!(content_digest(b"").0, 0);
    }

    #[test]
    fn file_name_matches_handles_paths() {
        let target = std::ffi::OsStr::new("README.md");
        assert!(file_name_matches(Path::new("/a/b/README.md"), target));
        assert!(!file_name_matches(Path::new("/a/b/other.md"), target));
        #[cfg(any(target_os = "windows", target_os = "macos"))]
        assert!(file_name_matches(Path::new("/a/b/readme.MD"), target));
        #[cfg(target_os = "windows")]
        assert!(file_name_matches(Path::new(r"C:\docs\readme.MD"), target));
        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        assert!(!file_name_matches(Path::new("/a/b/readme.MD"), target));
    }

    #[test]
    fn event_path_matches_rejects_subdirectory_same_filename() {
        let target = std::ffi::OsStr::new("README.md");
        let watch_dir = Path::new("/a/b");
        assert!(event_path_matches(Path::new("/a/b/README.md"), watch_dir, target));
        assert!(event_path_matches(
            Path::new("/a/b/README.md"),
            Path::new("/a/b/"),
            target
        ));
        assert!(event_path_matches(
            Path::new("/a/b/README.md"),
            Path::new("/a/b///"),
            target
        ));
        assert!(event_path_matches(
            Path::new("/README.md"),
            Path::new("/"),
            target
        ));
        assert!(!event_path_matches(
            Path::new("/sub/README.md"),
            Path::new("/"),
            target
        ));
        assert!(!event_path_matches(
            Path::new("/a/b/sub/README.md"),
            watch_dir,
            target
        ));
        assert!(!event_path_matches(
            Path::new("/a/b/other.md"),
            watch_dir,
            target
        ));
        #[cfg(any(target_os = "windows", target_os = "macos"))]
        assert!(event_path_matches(
            Path::new("/A/B/readme.MD"),
            Path::new("/a/b/"),
            target
        ));
        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        assert!(!event_path_matches(
            Path::new("/a/b/readme.MD"),
            watch_dir,
            target
        ));
        #[cfg(not(target_os = "windows"))]
        {
            assert_eq!(strip_extended_prefix("/private/var/docs"), "/private/var/docs");
            assert_eq!(
                strip_extended_prefix(r"\\?\UNC\literal"),
                r"\\?\UNC\literal"
            );
            assert_eq!(trim_trailing_dir_sep("///"), "/");
            assert_eq!(trim_trailing_dir_sep(""), "");
        }
        #[cfg(target_os = "windows")]
        {
            let win_watch = Path::new(r"\\?\C:\docs\proj");
            assert!(event_path_matches(
                Path::new(r"C:\docs\proj\readme.md"),
                win_watch,
                target
            ));
            assert!(!event_path_matches(
                Path::new(r"C:\docs\proj\nested\README.md"),
                win_watch,
                target
            ));
            // 盘符根目录（且拒绝盘符相对路径 C:README.md）
            let root_watch = Path::new(r"\\?\C:\");
            assert!(event_path_matches(
                Path::new(r"C:\README.md"),
                root_watch,
                target
            ));
            assert!(!event_path_matches(
                Path::new(r"C:\sub\README.md"),
                root_watch,
                target
            ));
            assert!(!event_path_matches(
                Path::new(r"C:README.md"),
                root_watch,
                target
            ));
        }
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn strip_extended_prefix_and_event_path_matches_handle_windows_unc_paths() {
        // strip_extended_prefix 直接断言：UNC 保留前导 \\，盘符路径剥离 \\?\，卷 GUID/退化前缀原样保留，中文路径无 panic
        assert_eq!(
            strip_extended_prefix(r"\\?\UNC\server\share"),
            r"\\server\share"
        );
        assert_eq!(
            strip_extended_prefix(r"\\?\UNC\server\share\docs"),
            r"\\server\share\docs"
        );
        assert_eq!(
            strip_extended_prefix(r"\\?\unc\Server\Share\Docs"),
            r"\\Server\Share\Docs"
        );
        assert_eq!(strip_extended_prefix(r"\\?\C:\docs\proj"), r"C:\docs\proj");
        assert_eq!(strip_extended_prefix(r"\\?\c:\"), r"c:\");
        assert_eq!(
            strip_extended_prefix(r"\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\docs"),
            r"\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\docs"
        );
        assert_eq!(strip_extended_prefix(r"\\?\"), r"\\?\");
        assert_eq!(strip_extended_prefix(r"\\server\share"), r"\\server\share");
        assert_eq!(strip_extended_prefix("中文路径"), "中文路径");
        assert_eq!(strip_extended_prefix("中文"), "中文");

        let target = std::ffi::OsStr::new("README.md");

        // 卷 GUID 扩展路径不与相对路径误碰撞
        let vol_watch = Path::new(r"\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\docs");
        assert!(event_path_matches(
            Path::new(r"\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\docs\README.md"),
            vol_watch,
            target
        ));
        assert!(!event_path_matches(
            Path::new(r"Volume{01234567-89ab-cdef-0123-456789abcdef}\docs\README.md"),
            vol_watch,
            target
        ));

        // 1. UNC 共享根目录：canonicalize 可能无尾斜杠或带尾斜杠，notify 事件父目录带尾斜杠
        for unc_root in [
            Path::new(r"\\?\UNC\server\share"),
            Path::new(r"\\?\UNC\server\share\"),
        ] {
            assert!(event_path_matches(
                Path::new(r"\\server\share\README.md"),
                unc_root,
                target
            ));
            assert!(event_path_matches(
                Path::new(r"\\?\UNC\server\share\README.md"),
                unc_root,
                target
            ));
            assert!(event_path_matches(
                Path::new("//?/UNC/server/share/README.md"),
                unc_root,
                target
            ));
            assert!(event_path_matches(
                Path::new(r"\\SERVER\Share\readme.MD"),
                unc_root,
                target
            ));
            // 拒绝子目录同名文件、不同服务器/共享、以及缺少前导 \\ 的非 UNC 相对路径
            assert!(!event_path_matches(
                Path::new(r"\\server\share\sub\README.md"),
                unc_root,
                target
            ));
            assert!(!event_path_matches(
                Path::new(r"\\other\share\README.md"),
                unc_root,
                target
            ));
            assert!(!event_path_matches(
                Path::new(r"\\server\other\README.md"),
                unc_root,
                target
            ));
            assert!(!event_path_matches(
                Path::new(r"server\share\README.md"),
                unc_root,
                target
            ));
        }

        // 2. UNC 子目录（含大小写、正斜杠与 Unicode 路径）
        let unc_sub = Path::new(r"\\?\UNC\server\share\docs");
        assert!(event_path_matches(
            Path::new(r"\\server\share\docs\README.md"),
            unc_sub,
            target
        ));
        assert!(event_path_matches(
            Path::new("//server/share/docs/README.md"),
            unc_sub,
            target
        ));
        assert!(!event_path_matches(
            Path::new(r"\\server\share\docs\nested\README.md"),
            unc_sub,
            target
        ));
        assert!(!event_path_matches(
            Path::new(r"\\server\share\README.md"),
            unc_sub,
            target
        ));

        let unc_unicode = Path::new(r"\\?\UNC\文件服务器\共享目录\文档");
        assert!(event_path_matches(
            Path::new(r"\\文件服务器\共享目录\文档\说明.md"),
            unc_unicode,
            std::ffi::OsStr::new("说明.md")
        ));
        assert!(!event_path_matches(
            Path::new(r"\\文件服务器\共享目录\文档\子目录\说明.md"),
            unc_unicode,
            std::ffi::OsStr::new("说明.md")
        ));

        // 3. normalize_resolved_path_key 在 UNC 扩展前缀、普通 UNC、正斜杠及 Save As join 形式间产出一致的键
        let k_ext = normalize_resolved_path_key(Path::new(r"\\?\UNC\server\share\docs\note.md"));
        let k_unc = normalize_resolved_path_key(Path::new(r"\\server\share\docs\note.md"));
        let k_fwd = normalize_resolved_path_key(Path::new("//SERVER/Share/Docs/NOTE.MD"));
        assert_eq!(k_ext, k_unc);
        assert_eq!(k_ext, k_fwd);
        assert_eq!(
            normalize_resolved_path_key(&Path::new(r"\\?\UNC\server\share").join("brand-new.md")),
            normalize_resolved_path_key(Path::new(r"\\server\share\brand-new.md"))
        );
        assert_ne!(
            k_ext,
            normalize_resolved_path_key(Path::new(r"server\share\docs\note.md"))
        );
    }

    #[test]
    fn known_content_suppresses_save_as_new_file() {
        let dir = std::env::temp_dir().join(format!(
            "md-viewer-saveas-test-{}",
            std::process::id()
        ));
        let _ = fs::create_dir_all(&dir);
        let new_file = dir.join("brand-new.md");
        let _ = fs::remove_file(&new_file);

        let known = KnownContent::default();
        // 模拟 Save As：文件尚未创建前先登记指纹，再写盘。
        let body = b"# Brand New\n";
        known.record(&new_file.to_string_lossy(), body);
        fs::write(&new_file, body).unwrap();

        // 写盘后文件已存在，canonicalize 会命中真实路径（Windows 带 \\?\，macOS 带 /private）；
        // 必须精确识别为自写并抑制。
        let digest = content_digest(body);
        assert!(
            !known.check_and_update(&new_file, digest),
            "Save As 新建文件的自写事件必须被抑制"
        );

        let _ = fs::remove_file(&new_file);
        let _ = fs::remove_dir(&dir);
    }

    #[test]
    fn debounce_coalesces_burst_and_suppresses_self_write() {
        let dir = std::env::temp_dir().join(format!(
            "md-viewer-watch-test-{}",
            std::process::id()
        ));
        let _ = fs::create_dir_all(&dir);
        let file = dir.join("sample.md");
        fs::write(&file, b"v1").unwrap();

        let known = KnownContent::default();
        known.record(&file.to_string_lossy(), b"v1");

        let (tx, rx) = mpsc::channel();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_clone = Arc::clone(&hits);
        let path_clone = file.clone();
        let known_clone = known.clone();

        let handle = thread::spawn(move || {
            run_debounce_loop(rx, path_clone, known_clone, move || {
                hits_clone.fetch_add(1, Ordering::SeqCst);
            });
        });

        // 1. 自写/无变化：连发 5 次事件，内容仍是 v1 -> 应被完全抑制（0 次通知）。
        for _ in 0..5 {
            tx.send(DebounceMsg::Event).unwrap();
        }
        thread::sleep(Duration::from_millis(220));
        assert_eq!(hits.load(Ordering::SeqCst), 0);

        // 2. 外部修改为 v2 并突发 4 次事件 -> 防抖合并为精确 1 次通知。
        fs::write(&file, b"v2").unwrap();
        for _ in 0..4 {
            tx.send(DebounceMsg::Event).unwrap();
            thread::sleep(Duration::from_millis(15));
        }
        thread::sleep(Duration::from_millis(240));
        assert_eq!(hits.load(Ordering::SeqCst), 1);

        // 3. 模拟本应用保存 v3（先记录指纹再写盘）-> 自写回环应被抑制（仍是 1 次）。
        known.record(&file.to_string_lossy(), b"v3");
        fs::write(&file, b"v3").unwrap();
        tx.send(DebounceMsg::Event).unwrap();
        thread::sleep(Duration::from_millis(220));
        assert_eq!(hits.load(Ordering::SeqCst), 1);

        // 4. 模拟外部原子保存（写临时文件再 rename 替换成 v4）-> 精确触发第 2 次通知。
        let tmp = dir.join("sample.md.tmp");
        fs::write(&tmp, b"v4-atomic").unwrap();
        fs::rename(&tmp, &file).unwrap();
        tx.send(DebounceMsg::Event).unwrap();
        thread::sleep(Duration::from_millis(220));
        assert_eq!(hits.load(Ordering::SeqCst), 2);

        tx.send(DebounceMsg::Stop).unwrap();
        handle.join().unwrap();
        let _ = fs::remove_file(&file);
        let _ = fs::remove_dir(&dir);
    }
}
