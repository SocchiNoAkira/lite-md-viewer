// windows.rs — Windows 专属：亚克力（Acrylic）窗口背景。
//
// 仅当 `target_os = "windows"` 时编译（见 lib.rs 的 cfg 声明）。
//
// 策略：
//   - Windows 11 → DWM 原生亚克力（DWMSBT_TRANSIENTWINDOW），模糊桌面并透出窗口；
//   - Windows 10 v1809+ → SetWindowCompositionAttribute 亚克力；
//   - 亚克力失败时尝试 Mica（仅 Win11），仍失败则保留前端 CSS 渐变兜底。

use tauri::{Manager, Runtime, WebviewWindow};
use window_vibrancy::{apply_acrylic, apply_mica};

/// 主窗口 label（与 tauri.conf.json 一致）。
const MAIN_WINDOW: &str = "main";

/// 应用 Windows 玻璃背景。幂等，可在 setup 阶段安全调用一次。
pub fn setup_windows_glass<R: Runtime>(app: &tauri::App<R>) {
    let Some(window) = app.get_webview_window(MAIN_WINDOW) else {
        eprintln!("[glass] 未找到主窗口 '{MAIN_WINDOW}'，跳过亚克力效果");
        return;
    };

    apply_glass_to_window(&window);
}

/// 对单个窗口应用亚克力背景（失败降级 Mica）。
fn apply_glass_to_window<R: Runtime>(window: &WebviewWindow<R>) {
    // 不额外指定着色，保持桌面原始颜色。
    match apply_acrylic(window, None) {
        Ok(()) => {
            eprintln!("[glass] 已应用 Windows 亚克力背景");
        }
        Err(e) => {
            eprintln!("[glass] 应用亚克力失败：{e}，尝试 Mica");
            match apply_mica(window, None) {
                Ok(()) => {
                    eprintln!("[glass] 已应用 Windows Mica 背景");
                }
                Err(e2) => {
                    eprintln!("[glass] 应用 Mica 失败：{e2}，使用 CSS 渐变兜底");
                }
            }
        }
    }
}
