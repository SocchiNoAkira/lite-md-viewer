//! Tauri IPC 命令（全异步 + 双向二进制 IPC）。
//!
//! 所有磁盘 I/O 均通过 `spawn_blocking` 脱离 UI 主线程：
//! - `read_text_file` 返回原始 UTF-8 字节（`tauri::ipc::Response`），消除大文本 JSON 双重转义；
//! - `write_text_file` 接收二进制帧 `[4 字节大端 path 长度][UTF-8 path][UTF-8 正文]`，
//!   兼容任意 Unicode/长路径且零 JSON 转义，同时在写盘前登记内容指纹供 watcher 抑制自写回环；
//! - `get_recent_files` / `add_recent_file` 异步执行磁盘与存在性检查，防止网络盘/休眠盘阻塞界面。

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Manager};

use crate::watcher::AppState as WatchAppState;

/// 串行化 recent.json 的读写修改，防止快速切文件并发调用 add_recent_file 相互覆盖。
static RECENT_LOCK: Mutex<()> = Mutex::new(());

/// 从 Tauri IPC 请求体提取原始写入字节：
/// 正常路径零拷贝读取 `InvokeBody::Raw`；若旧版 macOS WKWebView 触发 `postMessage` 回退，
/// 则兼容 `InvokeBody::Json(Array<u8>)`。
fn extract_write_bytes<'a>(
    body: &'a tauri::ipc::InvokeBody,
) -> Result<std::borrow::Cow<'a, [u8]>, String> {
    match body {
        tauri::ipc::InvokeBody::Raw(raw) => Ok(std::borrow::Cow::Borrowed(raw.as_slice())),
        tauri::ipc::InvokeBody::Json(serde_json::Value::Array(arr)) => {
            let mut buf = Vec::with_capacity(arr.len());
            for v in arr {
                let n = v
                    .as_u64()
                    .and_then(|u| u8::try_from(u).ok())
                    .ok_or_else(|| "写入载荷包含非字节值".to_string())?;
                buf.push(n);
            }
            Ok(std::borrow::Cow::Owned(buf))
        }
        _ => Err("写入命令需要二进制载荷".to_string()),
    }
}

/// 解析 `write_text_file` 二进制请求帧：`[4 字节大端 path 字节长度][UTF-8 path][UTF-8 正文]`。
fn parse_write_frame(raw: &[u8]) -> Result<(String, Vec<u8>), String> {
    if raw.len() < 4 {
        return Err("写入载荷不完整：缺少路径长度头".to_string());
    }
    let path_len = u32::from_be_bytes([raw[0], raw[1], raw[2], raw[3]]) as usize;
    let body_start = 4usize
        .checked_add(path_len)
        .ok_or_else(|| "写入载荷路径长度溢出".to_string())?;
    if raw.len() < body_start {
        return Err("写入载荷不完整：路径字节被截断".to_string());
    }
    let path = std::str::from_utf8(&raw[4..body_start])
        .map_err(|e| format!("写入路径不是合法 UTF-8: {e}"))?
        .to_owned();
    if path.is_empty() {
        return Err("写入路径不能为空".to_string());
    }
    let content = raw[body_start..].to_vec();
    Ok((path, content))
}

/// 异步读取 UTF-8 文本文件内容，以原始字节（二进制 IPC）返回。
#[tauri::command]
pub async fn read_text_file(
    watch_state: tauri::State<'_, WatchAppState>,
    path: String,
) -> Result<tauri::ipc::Response, String> {
    let known = watch_state.known();
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        let bytes = fs::read(&path).map_err(|e| format!("无法读取文件: {e}"))?;
        // 零拷贝校验 UTF-8，保持与原先 read_to_string 一致的错误语义。
        std::str::from_utf8(&bytes).map_err(|e| format!("无法读取文件: {e}"))?;
        known.record(&path, &bytes);
        Ok::<Vec<u8>, String>(bytes)
    })
    .await
    .map_err(|e| format!("读取任务异常: {e}"))??;

    Ok(tauri::ipc::Response::new(bytes))
}

/// 异步写入 UTF-8 文本文件（Markdown 保存 / 导出 HTML），通过二进制 IPC 接收载荷。
#[tauri::command]
pub async fn write_text_file(
    watch_state: tauri::State<'_, WatchAppState>,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    let raw = extract_write_bytes(request.body())?;
    let (path, content) = parse_write_frame(&raw)?;
    let known = watch_state.known();

    tauri::async_runtime::spawn_blocking(move || {
        // 先登记指纹再写盘，确保 OS 立即触发的文件事件能被 watcher 精准识别为自写回环。
        let prev = known.record(&path, &content);
        if let Err(e) = fs::write(&path, &content) {
            known.restore(&path, prev);
            return Err(format!("无法写入文件: {e}"));
        }
        // 新建文件或符号链接落地后再登记一次，确保规范化路径键与后续 watcher 事件一致。
        known.record(&path, &content);
        Ok(())
    })
    .await
    .map_err(|e| format!("写入任务异常: {e}"))?
}

/// 最近文件列表的存储位置（应用数据目录下 recent.json）。
fn recent_file_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("recent.json")
}

/// 获取应用数据目录（用于存最近文件）。
fn app_data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map_err(|e| format!("获取应用数据目录失败: {e}"))
}

/// 异步读取最近文件列表（最新的在前）。
#[tauri::command]
pub async fn get_recent_files(app: AppHandle) -> Result<Vec<String>, String> {
    let dir = app_data_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let list: Vec<String> = {
            let _guard = RECENT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            let p = recent_file_path(&dir);
            if !p.exists() {
                return Ok(Vec::new());
            }
            let raw = fs::read_to_string(&p).map_err(|e| format!("读取最近文件失败: {e}"))?;
            serde_json::from_str(&raw).unwrap_or_default()
        };
        // 只保留仍然存在的文件（锁已释放且在后台线程执行，不会阻塞主线程或 add_recent_file）。
        Ok(list
            .into_iter()
            .filter(|f| PathBuf::from(f).exists())
            .collect())
    })
    .await
    .map_err(|e| format!("读取最近文件任务异常: {e}"))?
}

/// 异步添加一个文件到最近文件列表（去重、置顶、上限 20）。
#[tauri::command]
pub async fn add_recent_file(app: AppHandle, path: String) -> Result<Vec<String>, String> {
    let dir = app_data_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = RECENT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let p = recent_file_path(&dir);
        let mut list: Vec<String> = if p.exists() {
            let raw = fs::read_to_string(&p).map_err(|e| format!("读取最近文件失败: {e}"))?;
            serde_json::from_str(&raw).unwrap_or_default()
        } else {
            Vec::new()
        };

        // 去重：删除已存在的相同路径。
        list.retain(|f| f != &path);
        // 置顶。
        list.insert(0, path);
        // 上限 20。
        list.truncate(20);

        // 确保目录存在。
        if let Some(parent) = p.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
        }
        let json =
            serde_json::to_string_pretty(&list).map_err(|e| format!("序列化失败: {e}"))?;
        fs::write(&p, json).map_err(|e| format!("写入最近文件失败: {e}"))?;

        Ok(list)
    })
    .await
    .map_err(|e| format!("写入最近文件任务异常: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_frame(path: &str, content: &[u8]) -> Vec<u8> {
        let path_bytes = path.as_bytes();
        let mut buf = Vec::with_capacity(4 + path_bytes.len() + content.len());
        buf.extend_from_slice(&(path_bytes.len() as u32).to_be_bytes());
        buf.extend_from_slice(path_bytes);
        buf.extend_from_slice(content);
        buf
    }

    #[test]
    fn parse_write_frame_unicode_and_empty_body() {
        let path = "/Users/测试/文档/笔记 🚀.md";
        let content = "# 标题\n正文内容".as_bytes();
        let frame = build_frame(path, content);
        let (parsed_path, parsed_content) = parse_write_frame(&frame).unwrap();
        assert_eq!(parsed_path, path);
        assert_eq!(parsed_content, content);

        let empty_frame = build_frame("C:\\temp\\empty.md", b"");
        let (p2, c2) = parse_write_frame(&empty_frame).unwrap();
        assert_eq!(p2, "C:\\temp\\empty.md");
        assert!(c2.is_empty());
    }

    #[test]
    fn parse_write_frame_rejects_malformed() {
        assert!(parse_write_frame(&[]).is_err());
        assert!(parse_write_frame(&[0, 0, 0]).is_err());
        // path_len = 10 but only 2 bytes follow
        assert!(parse_write_frame(&[0, 0, 0, 10, b'a', b'b']).is_err());
        // empty path
        assert!(parse_write_frame(&[0, 0, 0, 0]).is_err());
        // invalid utf-8 in path
        assert!(parse_write_frame(&[0, 0, 0, 2, 0xff, 0xfe]).is_err());
    }

    #[test]
    fn extract_write_bytes_supports_raw_and_json_fallback() {
        let frame = build_frame("/tmp/a.md", b"hello");
        let raw_body = tauri::ipc::InvokeBody::Raw(frame.clone());
        assert_eq!(extract_write_bytes(&raw_body).unwrap().as_ref(), frame.as_slice());

        let json_arr = serde_json::Value::Array(
            frame.iter().map(|&b| serde_json::Value::from(b)).collect(),
        );
        let json_body = tauri::ipc::InvokeBody::Json(json_arr);
        assert_eq!(extract_write_bytes(&json_body).unwrap().as_ref(), frame.as_slice());

        let bad_body = tauri::ipc::InvokeBody::Json(serde_json::json!({ "path": "a" }));
        assert!(extract_write_bytes(&bad_body).is_err());
    }
}
