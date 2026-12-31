import { createRenderPipeline } from "./renderer";
import { initTheme, toggleTheme, getTheme } from "./theme";
import {
  openFileDialog,
  readTextFile,
  writeTextFile,
  saveFileDialog,
  startWatchFile,
  stopWatchFile,
  getRecentFiles,
  addRecentFile,
  onFileDrop,
  claimStartupFile,
  onOpenFileRequest,
  getFontSize,
  setFontSize,
  isTauri,
} from "./tauri";
import {
  deriveUiState,
  hasExportableContent,
  defaultMarkdownName,
  defaultHtmlName,
  DRAFT_DISPLAY_NAME,
  type ViewMode,
} from "./document-state";
import { setupCopyDelegation } from "./utils/copy-code";
import { createScrollController } from "./utils/progress";
import { EDITOR_DEBOUNCE_CHARS } from "./utils/large-file";
import "./styles/base.css";
import "./styles/reader.css";
import "./styles/code-block.css";
import "./styles/highlight-theme.css";

const btnOpen = document.getElementById("btn-open") as HTMLButtonElement;
const btnRecent = document.getElementById("btn-recent") as HTMLButtonElement;
const btnSave = document.getElementById("btn-save") as HTMLButtonElement;
const btnExport = document.getElementById("btn-export") as HTMLButtonElement;
const btnTheme = document.getElementById("btn-theme") as HTMLButtonElement;
const btnToggle = document.getElementById("btn-toggle") as HTMLButtonElement;
const btnFullscreen = document.getElementById("btn-fullscreen") as HTMLButtonElement;
const fileInfo = document.getElementById("file-info") as HTMLSpanElement;
const content = document.getElementById("content") as HTMLElement;
const rawView = document.getElementById("raw-view") as HTMLTextAreaElement;
const recentMenu = document.getElementById("recent-menu") as HTMLDivElement;
const tocSidebar = document.getElementById("toc-sidebar") as HTMLElement;
const tocNav = document.getElementById("toc-nav") as HTMLElement;
const reader = document.getElementById("reader") as HTMLElement;
const progressBar = document.getElementById("reading-progress-bar") as HTMLElement;

/** 当前是否为未命名草稿（尚未保存到磁盘）。 */
let isDraft = true;
/** 缓冲区：当前 Markdown 源码。 */
let currentText = "";
/** 当前文件名（用于标题展示）。 */
let currentFileName: string | null = null;
/** 当前文件绝对路径（另存为后更新；浏览器环境为 null）。 */
let currentPath: string | null = null;
/** 缓冲区是否有未保存到磁盘的修改。 */
let dirty = false;
/** 渲染区是否落后于缓冲区（编辑后或外部刷新后尚未重新渲染）。 */
let contentStale = false;
/** 文件被外部程序改动但编辑内容未同步（仅提示，不覆盖编辑）。 */
let externalChangeNotice = false;
/** 加载文件时检测到的行尾风格，保存时还原，避免整文件 diff。 */
let lineEnding = "\n";
/** 原文件是否带 UTF-8 BOM。 */
let hasBom = false;
/** `rawView.value` 是否与 `currentText` 同步（打开大文件时延迟填充以节省内存）。 */
let rawViewSynced = false;
/** 当前文档是否有非空白内容（编辑态增量维护，实现打字零拷贝）。 */
let hasContentFlag = false;
/** 启动阶段是否已初始化首个文档（防止异步 startup 覆盖用户已打开的文件）。 */
let documentInitialized = false;
/** 单调递增文档切换版本号（防止快切文件时旧异步读取/渲染完成后误绑 watcher 或写错最近文件）。 */
let openSeq = 0;

/** 编辑态大文件删除/替换非空选区后的防抖空白检测定时器。 */
let contentCheckTimer: number | null = null;
/** 最近一次 beforeinput 的选区与输入元数据（用于 O(1) 零拷贝判断是否有非空白内容）。 */
let lastBeforeInputCollapsed = true;
let lastBeforeInputData: string | null = null;
let lastBeforeInputType = "";

/** 外部文件变更串行合并队列（防止连续触发并发重读/重渲染）。 */
let reloadInFlight = false;
let reloadPendingPath: string | null = null;

// ============ UI 快照 diff 缓存 ============

let lastTitle = "";
let lastToggleLabel = "";
let lastCanToggle: boolean | null = null;
let lastCanSave: boolean | null = null;
let lastCanExport: boolean | null = null;
let lastFileInfoText = "";
let lastFileInfoTitle = "";

function setFileInfo(text: string, title: string): void {
  if (text !== lastFileInfoText) {
    lastFileInfoText = text;
    fileInfo.textContent = text;
  }
  if (title !== lastFileInfoTitle) {
    lastFileInfoTitle = title;
    fileInfo.title = title;
  }
}

// ============ 统一滚动调度器 & 渲染管线 & 复制委托 ============

const scrollController = createScrollController({
  bar: progressBar,
  reader,
  content,
  rawView,
  tocSidebar,
  tocNav,
  getActive: () =>
    content.hidden && rawView.hidden ? null : rawView.hidden ? reader : rawView,
  onBeforeTocNavigate: () => {
    renderPipeline.flushRemainingChunks();
  },
});

const renderPipeline = createRenderPipeline({
  reader,
  content,
  onTocReady: (toc) => {
    scrollController.setToc(toc);
  },
  onLayoutChanged: () => {
    scrollController.refreshGeometry();
  },
});

// 单次容器级委托绑定全部代码块复制按钮。
setupCopyDelegation(content);

// ============ 文本格式保持（行尾 / BOM） ============

/** 编辑器与内部缓冲区统一用 LF，加载时归一化。 */
function normalizeText(raw: string): string {
  const body = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  return body.includes("\r\n") ? body.replace(/\r\n/g, "\n") : body;
}

/** 记录原文件的行尾风格与 BOM，返回归一化后的文本。 */
function adoptText(raw: string): string {
  hasBom = raw.charCodeAt(0) === 0xfeff;
  lineEnding = raw.includes("\r\n") ? "\r\n" : "\n";
  return normalizeText(raw);
}

/** 保存前恢复原文件的行尾风格与 BOM。 */
function restoreText(text: string): string {
  const body = lineEnding === "\r\n" ? text.replace(/\r?\n/g, "\r\n") : text;
  return hasBom ? `\uFEFF${body}` : body;
}

// ============ 状态显示（按字段 diff，零冗余 DOM / 宿主标题写入） ============

function cancelContentCheck(): void {
  if (contentCheckTimer !== null) {
    window.clearTimeout(contentCheckTimer);
    contentCheckTimer = null;
  }
}

function updateStatusUi(): void {
  const ui = deriveUiState({
    kind: isDraft ? "draft" : "file",
    view: rawView.hidden ? "render" : "raw",
    dirty,
    hasContent: hasContentFlag,
    fileName: currentFileName,
    filePath: currentPath,
    externalChangeNotice,
  });

  if (ui.title !== lastTitle) {
    lastTitle = ui.title;
    document.title = ui.title;
  }
  if (ui.toggleLabel !== lastToggleLabel) {
    lastToggleLabel = ui.toggleLabel;
    btnToggle.textContent = ui.toggleLabel;
  }
  if (ui.canToggle !== lastCanToggle) {
    lastCanToggle = ui.canToggle;
    btnToggle.disabled = !ui.canToggle;
  }
  if (ui.canSave !== lastCanSave) {
    lastCanSave = ui.canSave;
    btnSave.disabled = !ui.canSave;
  }
  if (ui.canExport !== lastCanExport) {
    lastCanExport = ui.canExport;
    btnExport.disabled = !ui.canExport;
  }

  if (isDraft) {
    setFileInfo(ui.fileInfo, ui.fileInfo);
  } else if (currentPath) {
    setFileInfo(ui.fileInfo, currentPath);
  }
}

/** 验证编辑区是否仍含非空白内容（小文件同步，大文件 >50KB 防抖 150ms）。 */
function scheduleEditorContentVerify(): void {
  cancelContentCheck();
  if (rawView.textLength === 0) {
    hasContentFlag = false;
    updateStatusUi();
    return;
  }
  if (rawView.textLength <= EDITOR_DEBOUNCE_CHARS) {
    hasContentFlag = hasExportableContent(rawView.value);
    updateStatusUi();
    return;
  }
  contentCheckTimer = window.setTimeout(() => {
    contentCheckTimer = null;
    if (!rawView.hidden) {
      hasContentFlag = hasExportableContent(rawView.value);
      updateStatusUi();
    }
  }, 150);
}

/**
 * 编辑区内容有变动：仅置脏与增量维护 hasContentFlag，正常打字 100% 零拷贝 `rawView.value`。
 */
function markEdited(): void {
  contentStale = true;
  dirty = true;

  const data = lastBeforeInputData;
  const inputType = lastBeforeInputType;
  const collapsed = lastBeforeInputCollapsed;
  lastBeforeInputData = null;
  lastBeforeInputType = "";

  if (rawView.textLength === 0) {
    // 快路径 1：清空文档（O(1) 读整数属性）。
    cancelContentCheck();
    hasContentFlag = false;
    updateStatusUi();
    return;
  }

  if (data !== null && /\S/.test(data)) {
    // 快路径 2：本次输入包含非空白字符 -> 无论选区是否折叠，结果必含可导出内容。
    cancelContentCheck();
    hasContentFlag = true;
    updateStatusUi();
    return;
  }

  const isPureInsert =
    inputType === "insertText" ||
    inputType === "insertLineBreak" ||
    inputType === "insertParagraph";

  if (collapsed && isPureInsert) {
    // 快路径 3：折叠光标插入空白/换行 -> hasContentFlag 不变，零拷贝。
    updateStatusUi();
    return;
  }

  if (!hasContentFlag && isPureInsert && (data === null || !/\S/.test(data))) {
    // 快路径 4：原本无内容且仍只输入空白/换行 -> 仍无内容，零拷贝。
    updateStatusUi();
    return;
  }

  // 删除、Ctrl+A 后按空格/回车、剪切、粘贴无 data 等路径：精确校验（大文件防抖）。
  updateStatusUi();
  scheduleEditorContentVerify();
}

/** 单光标 Tab 零拷贝快路径专用置脏（折叠光标插入两个空格不改变 hasContentFlag）。 */
function markEditedZeroCopy(): void {
  contentStale = true;
  dirty = true;
  updateStatusUi();
}

/** 把编辑区内容同步到缓冲区（编辑视图可见时同步）。 */
function syncBufferFromEditor(): void {
  if (!rawView.hidden) {
    cancelContentCheck();
    currentText = rawView.value;
    rawViewSynced = true;
    hasContentFlag = hasExportableContent(currentText);
  }
}

/** 有未保存修改时确认一次；返回 false 表示用户取消。 */
function confirmDiscard(): boolean {
  if (!dirty) return true;
  return window.confirm("当前文档有未保存的修改，确定放弃并继续吗？");
}

/**
 * 设置视图模式：render（渲染）/ raw（编辑原文）。
 */
function setViewMode(mode: ViewMode, opts?: { skipRefresh?: boolean }): void {
  const isRaw = mode === "raw";
  const fromRender = isRaw && rawView.hidden;

  let ratio = 0;
  if (fromRender) {
    const max = reader.scrollHeight - reader.clientHeight;
    ratio = max > 0 ? reader.scrollTop / max : 0;
  }

  if (isRaw) {
    renderPipeline.cancelIfIncomplete();
    if (!rawViewSynced) {
      rawView.value = currentText;
      rawViewSynced = true;
    }
    reader.classList.add("raw-mode");
    scrollController.hideToc();
  } else {
    reader.classList.remove("raw-mode");
  }

  rawView.hidden = !isRaw;
  content.hidden = isRaw;
  updateStatusUi();

  if (isRaw) {
    const max = rawView.scrollHeight - rawView.clientHeight;
    rawView.scrollTop = max > 0 ? ratio * max : 0;
    rawView.focus({ preventScroll: true });
  }
  if (!opts?.skipRefresh) {
    scrollController.refresh();
  }
}

/**
 * 渲染 Markdown 文本到阅读区（异步 Worker 解析 + 渐进挂载 + 视口按需渲染）。
 */
async function render(text: string, restoreScrollRatio = 0): Promise<void> {
  const completed = await renderPipeline.render(text, {
    mountAllSync: restoreScrollRatio > 0,
  });
  if (!completed) return;

  content.hidden = !rawView.hidden;
  contentStale = false;

  if (restoreScrollRatio > 0 && rawView.hidden) {
    const max = reader.scrollHeight - reader.clientHeight;
    reader.scrollTop = max > 0 ? restoreScrollRatio * max : 0;
  }
  scrollController.refreshGeometry();
}

/**
 * 重置为一张空白草稿并进入编辑态（无启动文件时的初始页 / 读取失败回退）。
 */
function newDocument(): void {
  openSeq++;
  documentInitialized = true;
  cancelContentCheck();
  renderPipeline.cancel();
  void stopWatchFile();

  isDraft = true;
  currentText = "";
  currentFileName = null;
  currentPath = null;
  dirty = false;
  contentStale = false;
  externalChangeNotice = false;
  lineEnding = "\n";
  hasBom = false;
  hasContentFlag = false;

  content.textContent = "";
  rawView.value = "";
  rawViewSynced = true;
  scrollController.clearToc();

  setViewMode("raw");
  scrollController.refresh();
}

// ============ 文件监听与串行合并外部刷新 ============

async function processSingleReload(changedPath: string): Promise<void> {
  const seq = openSeq;
  try {
    const raw = await readTextFile(changedPath);
    if (seq !== openSeq || changedPath !== currentPath) return;

    const incoming = normalizeText(raw);
    // 预览态绝不跨界读取隐藏的 rawView.value；编辑态仅在已同步时比对编辑区。
    if (incoming === currentText) return;
    if (!rawView.hidden && incoming === rawView.value) return;

    if (dirty) {
      if (!externalChangeNotice) {
        externalChangeNotice = true;
        updateStatusUi();
      }
      return;
    }

    currentText = adoptText(raw);
    hasContentFlag = hasExportableContent(currentText);
    externalChangeNotice = false;

    if (rawView.hidden) {
      // 释放旧编辑区文本缓存，按需在下次切编辑时再填充。
      if (rawViewSynced) {
        rawView.value = "";
        rawViewSynced = false;
      }
      await render(currentText);
    } else {
      rawView.value = currentText;
      rawViewSynced = true;
      // 标记渲染区落后，确保切回预览时渲染最新外部内容而非旧缓存 DOM。
      contentStale = true;
    }
    updateStatusUi();
  } catch (err) {
    console.error("重新读取失败:", err);
  }
}

async function handleExternalFileChange(changedPath: string): Promise<void> {
  if (reloadInFlight) {
    reloadPendingPath = changedPath;
    return;
  }
  reloadInFlight = true;
  try {
    let target: string | null = changedPath;
    while (target) {
      const next = target;
      reloadPendingPath = null;
      if (next !== currentPath) break;
      await processSingleReload(next);
      target = reloadPendingPath;
    }
  } finally {
    reloadInFlight = false;
  }
}

async function startWatching(path: string): Promise<void> {
  try {
    await startWatchFile(path, (changedPath) => {
      void handleExternalFileChange(changedPath);
    });
  } catch (err) {
    console.error("启动文件监听失败:", err);
  }
}

/**
 * 将已读入内存的文件内容载入阅读区（供 openPath 与启动预读共用）。
 * 先切换至 render 视图再渲染，彻底消除 .raw-mode 残留引发的双倍全量布局。
 */
async function loadDocumentContent(
  path: string,
  rawText: string,
  seq = ++openSeq
): Promise<void> {
  if (seq !== openSeq) return;
  documentInitialized = true;
  cancelContentCheck();

  const text = adoptText(rawText);
  isDraft = false;
  currentText = text;
  currentPath = path;
  currentFileName = path.split(/[\\/]/).pop() ?? path;
  dirty = false;
  contentStale = false;
  externalChangeNotice = false;
  hasContentFlag = hasExportableContent(text);

  // 立即清空隐藏 textarea 释放前一份大文档内存，延迟至点击「编辑」时再填充。
  rawView.value = "";
  rawViewSynced = false;

  // 先切入 render 视图移除 .raw-mode，再挂载与排版，避免双倍全量布局。
  setViewMode("render");
  reader.scrollTop = 0;

  await render(text);
  if (seq !== openSeq) return;

  // 后台登记最近文件（菜单隐藏态不触发 refreshRecentMenu）并启动文件监听。
  void addRecentFile(path);
  await startWatching(path);
}

/**
 * 打开指定路径的文件并渲染。
 */
async function openPath(path: string): Promise<void> {
  if (!confirmDiscard()) return;
  const seq = ++openSeq;
  try {
    const raw = await readTextFile(path);
    if (seq !== openSeq) return;
    await loadDocumentContent(path, raw, seq);
  } catch (err) {
    if (seq !== openSeq) return;
    console.error("读取文件失败:", err);
    const message = `读取失败: ${String(err)}`;
    newDocument();
    setFileInfo(message, message);
  }
}

/**
 * 通过系统对话框选择 .md 文件。
 */
async function pickFile(): Promise<void> {
  const path = await openFileDialog();
  if (path) {
    await openPath(path);
  }
}

/**
 * 建立「系统要求打开文件」通道（文件关联 / 命令行 / Finder）。
 * 若启动带有预读文件，直接渲染不经过空白草稿，彻底消除首屏闪烁。
 */
async function initOpenFileChannel(): Promise<void> {
  await onOpenFileRequest((path) => {
    void openPath(path);
  });

  const startup = await claimStartupFile();
  if (startup) {
    if (startup.ok) {
      await loadDocumentContent(startup.path, startup.text);
    } else {
      console.error("启动预读失败:", startup.error);
      const message = `读取失败: ${startup.error}`;
      newDocument();
      setFileInfo(message, message);
    }
    return;
  }

  if (!documentInitialized) {
    newDocument();
  }
}

/** 切换渲染/编辑视图（未改动时 0ms 瞬切回预览）。 */
function toggleView(): void {
  if (rawView.hidden) {
    setViewMode("raw");
    return;
  }

  const textMax = rawView.scrollHeight - rawView.clientHeight;
  const ratio = textMax > 0 ? rawView.scrollTop / textMax : 0;

  // 0ms 快路径：未改任何字符且上次渲染已完整挂载 -> 直接恢复已有 DOM 与 TOC（单次几何刷新）。
  if (
    !contentStale &&
    content.childNodes.length > 0 &&
    renderPipeline.isFullyMounted()
  ) {
    setViewMode("render", { skipRefresh: true });
    scrollController.restoreToc({ skipRefresh: true });
    const max = reader.scrollHeight - reader.clientHeight;
    reader.scrollTop = max > 0 ? ratio * max : 0;
    scrollController.refreshGeometry();
    return;
  }

  syncBufferFromEditor();
  setViewMode("render");
  void render(currentText, ratio);
}

// ============ 保存 ============

async function saveMarkdown(saveAs = false): Promise<void> {
  if (isDraft && !dirty) return;
  syncBufferFromEditor();

  let path = currentPath;
  if (!path || saveAs) {
    const defaultName = defaultMarkdownName(currentFileName);
    const picked = await saveFileDialog(defaultName, "md");
    if (!picked) {
      if (!isTauri()) {
        const { downloadBlob } = await import("./export");
        downloadBlob(
          new Blob([currentText], { type: "text/markdown;charset=utf-8" }),
          defaultName
        );
      }
      return;
    }
    path = picked;
  }

  try {
    await writeTextFile(path, restoreText(currentText));
    if (path !== currentPath) {
      isDraft = false;
      currentPath = path;
      currentFileName = path.split(/[\\/]/).pop() ?? path;
      await startWatching(path);
      void addRecentFile(path);
    }
    dirty = false;
    externalChangeNotice = false;
    updateStatusUi();
    setFileInfo(`${path}（已保存）`, path);
  } catch (err) {
    console.error("保存失败:", err);
    const msg = `保存失败: ${String(err)}`;
    setFileInfo(msg, msg);
  }
}

/** 切换全屏模式。 */
function toggleFullscreen(): void {
  if (document.fullscreenElement) {
    void document.exitFullscreen();
  } else {
    void document.documentElement.requestFullscreen();
  }
}

/** 更新主题按钮文案。 */
function updateThemeBtn(): void {
  btnTheme.textContent = getTheme() === "dark" ? "☀️ 亮色" : "🌙 暗色";
}

// ============ 字号缩放（不再写 :root 变量触发全树样式失效） ============

let fontSize = getFontSize();

function applyFontSize(): void {
  content.style.fontSize = `${fontSize}%`;
  rawView.style.fontSize = `${fontSize}%`;
  scrollController.refreshGeometry();
}

function adjustFontSize(delta: number): void {
  fontSize = Math.min(160, Math.max(80, fontSize + delta));
  setFontSize(fontSize);
  applyFontSize();
}

// ============ 最近文件下拉菜单（仅点击打开时按需拉取） ============

async function refreshRecentMenu(): Promise<void> {
  const list = await getRecentFiles();
  if (list.length === 0) {
    recentMenu.textContent = "";
    closeRecentMenu();
    return;
  }
  const frag = document.createDocumentFragment();
  for (const path of list) {
    const name = path.split(/[\\/]/).pop() ?? path;
    const item = document.createElement("button");
    item.type = "button";
    item.className = "recent-item";
    item.textContent = name;
    item.title = path;
    item.dataset.path = path;
    frag.appendChild(item);
  }
  recentMenu.textContent = "";
  recentMenu.appendChild(frag);
}

async function toggleRecentMenu(): Promise<void> {
  if (recentMenu.style.display === "flex") {
    closeRecentMenu();
  } else {
    await refreshRecentMenu();
    if (recentMenu.childElementCount > 0) {
      recentMenu.style.display = "flex";
    }
  }
}

function closeRecentMenu(): void {
  recentMenu.style.display = "none";
}

// 委托处理最近文件点击。
recentMenu.addEventListener("click", (e) => {
  const item = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>(
    ".recent-item"
  );
  const path = item?.dataset.path;
  if (!path) return;
  closeRecentMenu();
  void openPath(path);
});

// ============ 事件绑定 ============

btnOpen.addEventListener("click", () => void pickFile());
btnRecent.addEventListener("click", (e) => {
  e.stopPropagation();
  void toggleRecentMenu();
});
btnToggle.addEventListener("click", toggleView);
btnSave.addEventListener("click", () => void saveMarkdown());
btnFullscreen.addEventListener("click", toggleFullscreen);

// 编辑区：beforeinput 记录选区折叠与输入内容，供 input 零拷贝维护 hasContentFlag。
rawView.addEventListener("beforeinput", (e) => {
  lastBeforeInputCollapsed = rawView.selectionStart === rawView.selectionEnd;
  lastBeforeInputData = e.data;
  lastBeforeInputType = e.inputType;
});
rawView.addEventListener("input", markEdited);

// Tab 缩进：单光标走 setRangeText 零拷贝快路径，不读取整篇 rawView.value。
rawView.addEventListener("keydown", (e) => {
  if (e.key !== "Tab" || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
  e.preventDefault();
  const start = rawView.selectionStart;
  const end = rawView.selectionEnd;
  if (start === end) {
    rawView.setRangeText("  ", start, end, "end");
    markEditedZeroCopy();
    return;
  }
  const value = rawView.value;
  const lineStart = value.lastIndexOf("\n", start - 1) + 1;
  const affected = value.slice(lineStart, end);
  if (affected.includes("\n")) {
    rawView.setRangeText(affected.replace(/^/gm, "  "), lineStart, end, "select");
    markEditedZeroCopy();
  } else {
    rawView.setRangeText("  ", start, end, "end");
    contentStale = true;
    dirty = true;
    updateStatusUi();
    scheduleEditorContentVerify();
  }
});

// ============ 导出 HTML（按需加载 export.ts + 完整性兜底 + 编辑态离屏渲染） ============

async function exportHtml(): Promise<void> {
  syncBufferFromEditor();
  if (!hasExportableContent(currentText)) return;
  const defaultName = defaultHtmlName(currentFileName);

  const isRaw = !rawView.hidden;
  let bodyHtml: string;

  if (isRaw && (contentStale || !renderPipeline.isFullyMounted())) {
    // 编辑态导出：在离屏容器完成全量解析/高亮/公式/图表，绝不闪显 #content 与 #toc-sidebar。
    bodyHtml = await renderPipeline.renderOffscreenForExport(currentText);
  } else {
    // 预览态导出（或编辑态未改内容）：强制完成所有待挂载分片、代码高亮、KaTeX 与 Mermaid。
    bodyHtml = await renderPipeline.flushAllForExport();
  }

  const { buildExportHtml, downloadBlob } = await import("./export");
  const html = await buildExportHtml(
    currentFileName ?? DRAFT_DISPLAY_NAME,
    fontSize,
    bodyHtml
  );

  const path = await saveFileDialog(defaultName, "html");
  if (path) {
    await writeTextFile(path, html);
  } else if (!isTauri()) {
    downloadBlob(
      new Blob([html], { type: "text/html;charset=utf-8" }),
      defaultName
    );
  }
}

btnExport.addEventListener("click", () => void exportHtml());
btnTheme.addEventListener("click", () => {
  toggleTheme();
  updateThemeBtn();
  renderPipeline.refreshMermaidTheme();
});

// 打印大文档前同步补齐剩余未挂载分片，防止打印缺失文末内容。
window.addEventListener("beforeprint", () => {
  renderPipeline.flushRemainingChunks();
});

document.addEventListener("fullscreenchange", () => {
  btnFullscreen.textContent = document.fullscreenElement ? "退出全屏" : "全屏";
});

// 键盘快捷键：Ctrl+O 打开，Ctrl+S 保存，Ctrl+/- 字号，F11 全屏。
document.addEventListener("keydown", (e) => {
  if (e.ctrlKey || e.metaKey) {
    const key = e.key.toLowerCase();
    if (key === "o") {
      e.preventDefault();
      void pickFile();
    } else if (key === "s") {
      e.preventDefault();
      void saveMarkdown(e.shiftKey);
    } else if (key === "=" || key === "+") {
      e.preventDefault();
      adjustFontSize(10);
    } else if (key === "-") {
      e.preventDefault();
      adjustFontSize(-10);
    } else if (key === "0") {
      e.preventDefault();
      fontSize = 100;
      setFontSize(fontSize);
      applyFontSize();
    }
  }
  if (e.key === "F11") {
    e.preventDefault();
    toggleFullscreen();
  }
});

// 点击空白处关闭最近文件菜单。
document.addEventListener("click", (e) => {
  const target = e.target as HTMLElement;
  if (!target.closest("#recent-wrapper")) {
    closeRecentMenu();
  }
});

// ============ 初始化 ============

initTheme(() => {
  updateThemeBtn();
  renderPipeline.refreshMermaidTheme();
});
updateThemeBtn();
applyFontSize();

void onFileDrop((path) => {
  if (/\.(md|markdown|mdown|mkd)$/i.test(path)) {
    void openPath(path);
  }
});

// Tauri 环境：先领取启动并行预读文件，无启动文件再进入空白草稿（彻底消除空白草稿闪烁）；
// 纯浏览器环境：无启动文件通道，立即进入空白草稿。
if (isTauri()) {
  void initOpenFileChannel().catch((err) => {
    console.error("建立文件打开通道失败:", err);
    if (!documentInitialized) {
      newDocument();
    }
  });
} else {
  newDocument();
}

console.log("MD Viewer 前端已初始化");
