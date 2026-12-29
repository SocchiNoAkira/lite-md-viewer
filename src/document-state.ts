/**
 * document-state.ts — 文档状态到界面展示的纯函数推导。
 *
 * 把「标题 / 文件信息 / 按钮文案与可用性 / 默认文件名」从 main.ts 的 DOM 操作中
 * 抽离出来，便于用无头单元测试覆盖草稿态与文件态的全部组合。
 *
 * 文档有两种形态：
 *   - draft：启动时的未命名草稿（无磁盘路径，可直接编辑）；
 *   - file：已打开或已保存到磁盘的 Markdown 文件。
 */

/** 文档形态：未命名草稿 / 已落盘文件。 */
export type DocumentKind = "draft" | "file";

/** 视图模式：渲染预览 / 原文编辑。 */
export type ViewMode = "render" | "raw";

/** 草稿在界面上的展示名。 */
export const DRAFT_DISPLAY_NAME = "未命名文档";
/** 草稿保存为 Markdown 时的默认文件名。 */
export const DRAFT_MARKDOWN_NAME = "未命名.md";
/** 草稿导出 HTML 时的默认文件名。 */
export const DRAFT_HTML_NAME = "未命名.html";

export interface UiStateInput {
  /** 当前文档形态。 */
  kind: DocumentKind;
  /** 当前视图模式。 */
  view: ViewMode;
  /** 是否有未保存到磁盘的修改。 */
  dirty: boolean;
  /** 当前缓冲区是否包含非空白内容。 */
  hasContent: boolean;
  /** 文件名（不含目录），草稿为 null。 */
  fileName?: string | null;
  /** 文件绝对路径，草稿为 null。 */
  filePath?: string | null;
  /** 文件被外部程序修改且未覆盖编辑内容。 */
  externalChangeNotice?: boolean;
}

export interface UiState {
  /** 窗口标题（含未保存圆点标记）。 */
  title: string;
  /** 顶栏文件信息文本。 */
  fileInfo: string;
  /** 编辑/预览切换按钮文案。 */
  toggleLabel: "编辑" | "预览";
  /** 是否允许切换视图。 */
  canToggle: boolean;
  /** 保存按钮是否可用。 */
  canSave: boolean;
  /** 导出 HTML 按钮是否可用。 */
  canExport: boolean;
}

/** 是否包含可导出的非空白内容。 */
export function hasExportableContent(text: string): boolean {
  return text.trim().length > 0;
}

/** 界面展示名：草稿固定为「未命名文档」，文件取文件名。 */
export function displayName(
  kind: DocumentKind,
  fileName?: string | null
): string {
  if (kind === "draft") return DRAFT_DISPLAY_NAME;
  return fileName || DRAFT_DISPLAY_NAME;
}

/** 根据文档状态推导标题、文件信息与按钮状态。 */
export function deriveUiState(input: UiStateInput): UiState {
  const {
    kind,
    view,
    dirty,
    hasContent,
    fileName = null,
    filePath = null,
    externalChangeNotice = false,
  } = input;

  const name = displayName(kind, fileName);
  const title = `${dirty ? "● " : ""}${name} - MD Viewer`;

  let fileInfo: string;
  if (kind === "draft") {
    fileInfo = DRAFT_DISPLAY_NAME;
  } else if (filePath) {
    fileInfo = externalChangeNotice
      ? `${filePath}（外部已修改）`
      : filePath;
  } else {
    fileInfo = name;
  }

  return {
    title,
    fileInfo,
    toggleLabel: view === "raw" ? "预览" : "编辑",
    canToggle: true,
    canSave: dirty,
    canExport: hasContent,
  };
}

/** 保存 Markdown 时的默认文件名。 */
export function defaultMarkdownName(fileName?: string | null): string {
  return fileName || DRAFT_MARKDOWN_NAME;
}

/** 导出 HTML 时的默认文件名（去掉原扩展名后追加 .html）。 */
export function defaultHtmlName(fileName?: string | null): string {
  if (!fileName) return DRAFT_HTML_NAME;
  const base = fileName.replace(/\.[^.]+$/, "");
  return `${base || DRAFT_DISPLAY_NAME}.html`;
}
