/**
 * Tauri 后端能力的轻量封装（双向二进制 IPC + 极简拖放监听 + 竞态安全的文件监听）。
 *
 * - 不再导入 @tauri-apps/api/webviewWindow（避免拉入 webview.js/window.js/dpi.js 共 17.8 KB
 *   及注册多余的 drag-enter/drag-over/drag-leave 监听）；
 * - 读写大文本与启动预读均走二进制 IPC，彻底消灭 JSON 转义与双倍内存；
 * - 浏览器直接访问时（`vite dev`）安全降级不崩溃。
 */
import { invoke } from "@tauri-apps/api/core";
import { listen, TauriEvent, type UnlistenFn } from "@tauri-apps/api/event";

// 保留 UTF-8 BOM（ignoreBOM: true），确保 main.ts 的 adoptText/restoreText 在保存时完整还原原文件 BOM。
const utf8Decoder = new TextDecoder("utf-8", { ignoreBOM: true });
const utf8Encoder = new TextEncoder();

/** 兼容二进制 IPC（ArrayBuffer / TypedArray）与旧版 WKWebView postMessage 回退（number[]）。 */
type BinaryPayload = ArrayBuffer | ArrayBufferView | number[];

function toUint8Array(raw: BinaryPayload | null | undefined): Uint8Array | null {
  if (!raw) return null;
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (Array.isArray(raw)) {
    return Uint8Array.from(raw);
  }
  return null;
}

/** 判断是否运行在 Tauri 环境（而非纯浏览器）。 */
export function isTauri(): boolean {
  return "__TAURI_INTERNALS__" in window;
}

/** 读取当前 Webview 标签（避免导入 webview.js）。 */
function currentWebviewLabel(): string {
  const internals = (
    window as unknown as {
      __TAURI_INTERNALS__?: {
        metadata?: { currentWebview?: { label?: string } };
      };
    }
  ).__TAURI_INTERNALS__;
  return internals?.metadata?.currentWebview?.label ?? "main";
}

/**
 * 弹出系统文件选择对话框，返回选中的 .md 文件路径（取消返回 null）。
 */
export async function openFileDialog(): Promise<string | null> {
  if (!isTauri()) return null;
  try {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const selected = await open({
      multiple: false,
      directory: false,
      filters: [
        { name: "Markdown", extensions: ["md", "markdown", "mdown", "mkd"] },
        { name: "所有文件", extensions: ["*"] },
      ],
    });
    return typeof selected === "string" ? selected : null;
  } catch (err) {
    console.error("对话框不可用（可能在浏览器环境）:", err);
    return null;
  }
}

/**
 * 读取 UTF-8 文本文件内容（Rust 返回二进制原始字节，前端 TextDecoder 一次解码）。
 */
export async function readTextFile(path: string): Promise<string> {
  const raw = await invoke<BinaryPayload>("read_text_file", { path });
  const bytes = toUint8Array(raw);
  if (!bytes) return "";
  return utf8Decoder.decode(bytes);
}

/**
 * 构造 `write_text_file` 二进制帧：`[4 字节大端 path 长度][UTF-8 path][UTF-8 正文]`。
 * 规避 HTTP Header 不支持中文路径及长度限制的问题，且零 JSON 转义。
 */
export function encodeWriteFrame(path: string, content: string): Uint8Array {
  const pathBytes = utf8Encoder.encode(path);
  const contentBytes = utf8Encoder.encode(content);
  const frame = new Uint8Array(
    4 + pathBytes.byteLength + contentBytes.byteLength
  );
  const view = new DataView(frame.buffer);
  view.setUint32(0, pathBytes.byteLength, false);
  frame.set(pathBytes, 4);
  frame.set(contentBytes, 4 + pathBytes.byteLength);
  return frame;
}

/**
 * 写入 UTF-8 文本文件（Markdown 保存 / 导出 HTML），走二进制 IPC。
 */
export async function writeTextFile(path: string, content: string): Promise<void> {
  const frame = encodeWriteFrame(path, content);
  await invoke("write_text_file", frame);
}

/** 保存对话框的文件类型：Markdown 源文件 / 导出的 HTML。 */
export type SaveKind = "md" | "html";

/**
 * 弹出保存文件对话框，返回目标路径（取消返回 null）。
 */
export async function saveFileDialog(
  defaultName: string,
  kind: SaveKind = "html"
): Promise<string | null> {
  if (!isTauri()) return null;
  const filters: { name: string; extensions: string[] }[] =
    kind === "md"
      ? [
          { name: "Markdown", extensions: ["md", "markdown", "mdown", "mkd"] },
          { name: "所有文件", extensions: ["*"] },
        ]
      : [
          { name: "HTML", extensions: ["html", "htm"] },
          { name: "所有文件", extensions: ["*"] },
        ];
  try {
    const { save } = await import("@tauri-apps/plugin-dialog");
    const selected = await save({ defaultPath: defaultName, filters });
    return typeof selected === "string" ? selected : null;
  } catch (err) {
    console.error("保存对话框不可用:", err);
    return null;
  }
}

// ============ 文件监听（竞态安全 + 原子替换） ============

let watchSeq = 0;
let activeWatchUnlisten: UnlistenFn | null = null;

/**
 * 开始监听指定文件变化（事件名 `file-changed`）。
 * 切换文件时无需额外调用 unwatch_file，由 Rust 侧 watch_file 原子替换旧监听，
 * 配合递增 watchSeq 彻底消除快切文件时的竞态误杀。
 */
export async function startWatchFile(
  path: string,
  onChange: (path: string) => void
): Promise<void> {
  if (!isTauri()) return;

  const seq = ++watchSeq;

  // 先同步移除前端旧事件监听。
  if (activeWatchUnlisten) {
    const prev = activeWatchUnlisten;
    activeWatchUnlisten = null;
    prev();
  }

  const unlisten: UnlistenFn = await listen<string>("file-changed", (e) => {
    if (seq === watchSeq && e.payload === path) {
      onChange(path);
    }
  });

  if (seq !== watchSeq) {
    unlisten();
    return;
  }
  activeWatchUnlisten = unlisten;

  try {
    await invoke("watch_file", { path });
  } catch (err) {
    if (seq === watchSeq && activeWatchUnlisten === unlisten) {
      activeWatchUnlisten = null;
      unlisten();
    }
    throw err;
  }

  if (seq !== watchSeq && activeWatchUnlisten === unlisten) {
    activeWatchUnlisten = null;
    unlisten();
  }
}

/** 停止文件监听（可 await，无未等待竞态）。 */
export async function stopWatchFile(): Promise<void> {
  watchSeq++;
  if (activeWatchUnlisten) {
    const prev = activeWatchUnlisten;
    activeWatchUnlisten = null;
    prev();
  }
  if (!isTauri()) return;
  try {
    await invoke("unwatch_file");
  } catch {
    /* 忽略 */
  }
}

// ============ 最近文件 ============

/** 读取最近文件列表（最新在前）。 */
export async function getRecentFiles(): Promise<string[]> {
  if (!isTauri()) return [];
  try {
    return await invoke<string[]>("get_recent_files");
  } catch (err) {
    console.error("读取最近文件失败:", err);
    return [];
  }
}

/** 添加文件到最近文件列表，返回更新后的列表。 */
export async function addRecentFile(path: string): Promise<string[]> {
  if (!isTauri()) return [];
  try {
    return await invoke<string[]>("add_recent_file", { path });
  } catch (err) {
    console.error("添加最近文件失败:", err);
    return [];
  }
}

// ============ 拖放打开（仅订阅 DRAG_DROP，零 drag-over IPC） ============

/**
 * 监听拖放文件事件（仅订阅 TauriEvent.DRAG_DROP）。
 * 与 getCurrentWebviewWindow().onDragDropEvent 的 drop 分支完全等价，
 * 兼容 Windows / macOS / Linux 且省去 3 次启动 IPC 与全部悬停高频 IPC。
 */
export async function onFileDrop(
  onDrop: (path: string) => void
): Promise<UnlistenFn> {
  if (!isTauri()) return () => {};

  return listen<{ paths?: string[] }>(
    TauriEvent.DRAG_DROP,
    (event) => {
      const paths = event.payload?.paths;
      if (Array.isArray(paths) && paths.length > 0) {
        onDrop(paths[0]);
      }
    },
    { target: { kind: "Webview", label: currentWebviewLabel() } }
  );
}

// ============ 系统打开文件（启动并行预读 + macOS 运行期推送） ============

export type StartupFileResult =
  | { ok: true; path: string; text: string }
  | { ok: false; path: string; error: string };

/** 解析 `frontend_ready` 返回的二进制预读帧。 */
export function decodeStartupFrame(
  raw: BinaryPayload | null | undefined
): StartupFileResult | null {
  const bytes = toUint8Array(raw);
  if (!bytes || bytes.byteLength === 0) return null;
  if (bytes.byteLength < 5) return null;

  const status = bytes[0];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pathLen = view.getUint32(1, false);
  const bodyStart = 5 + pathLen;
  if (bytes.byteLength < bodyStart) return null;

  const path = utf8Decoder.decode(bytes.subarray(5, bodyStart));
  const payload = utf8Decoder.decode(bytes.subarray(bodyStart));

  if (status === 1) {
    return { ok: true, path, text: payload };
  }
  return { ok: false, path, error: payload };
}

/**
 * 监听运行期的「打开文件」请求（macOS Finder 复用进程推送）。
 */
export async function onOpenFileRequest(
  onOpen: (path: string) => void
): Promise<UnlistenFn> {
  if (!isTauri()) return () => {};

  return listen<string>("open-file", (e) => {
    if (e.payload) onOpen(e.payload);
  });
}

/**
 * 通知后端「前端已就绪」，并一步以二进制 IPC 领回启动并行预读好的文件（无则 null）。
 */
export async function claimStartupFile(): Promise<StartupFileResult | null> {
  if (!isTauri()) return null;

  try {
    const raw = await invoke<BinaryPayload>("frontend_ready");
    return decodeStartupFrame(raw);
  } catch (err) {
    console.error("领取启动文件失败:", err);
    return null;
  }
}

// ============ 字号持久化 ============

const FONT_SIZE_KEY = "md-viewer-font-size";

/** 读取持久化的字号（默认 100%）。 */
export function getFontSize(): number {
  const v = localStorage.getItem(FONT_SIZE_KEY);
  const n = v ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 80 && n <= 160 ? n : 100;
}

/** 持久化字号。 */
export function setFontSize(pct: number): void {
  localStorage.setItem(FONT_SIZE_KEY, String(pct));
}
