/**
 * render-worker.ts — 独立 ES Module Worker：Markdown 解析 + 顶层分片 + 按需代码高亮。
 *
 * 设计要点：
 * - 独占 markdown-it + markdown-it-emoji + O(T) 锚点/任务列表插件 + highlight.js 核心与 29 门语言动态拆包；
 * - 绝不导入 katex（katex 留在主线程与 Mermaid 共享去重后的单份 0.19.x，避免 Vite Worker 重复打入）；
 * - Markdown 解析阶段跳过同步高亮，代码块先输出转义纯文本与行数/语言元数据，供视口按需高亮；
 * - 修复代码块 lang-label 未转义 XSS 隐患与 escapeAttr 无效替换；
 * - 同时导出 parseMarkdownDocument / highlightBatchAsync，供 macOS < 12（无 module Worker）
 *   直接动态 import 同一个构建产物文件在主线程降级执行，零额外包体。
 */

import MarkdownIt from "markdown-it";
import type StateInline from "markdown-it/lib/rules_inline/state_inline.mjs";
import { full as emoji } from "markdown-it-emoji";
import {
  fastAnchorPlugin,
  fastTaskListsPlugin,
  type TocMeta,
} from "./markdown-plugins";
import {
  escapeHtml,
  highlightBatchAsync,
  highlightCodeAsync,
  langLabel,
  resolveCanonicalLang,
} from "./highlight";
import {
  CHUNK_THRESHOLD_CHARS,
  MAX_CODE_HIGHLIGHT_CHARS,
} from "./utils/large-file";

export interface ParseResult {
  /** 顶层块级 HTML 分片（普通文档仅 1 片；大文档按顶层块边界切分，无额外包装 div）。 */
  chunks: string[];
  /** 解析阶段直接提取的 h1~h3 大纲元数据。 */
  toc: TocMeta[];
  /** 文档是否包含行内/块级数学公式。 */
  hasMath: boolean;
  /** 文档是否包含 Mermaid 代码块。 */
  hasMermaid: boolean;
  /** 文档是否包含待高亮的代码块。 */
  hasCodeToHighlight: boolean;
}

interface RenderEnv {
  __toc?: TocMeta[];
  __hasMath?: boolean;
  __hasMermaid?: boolean;
  __hasCodeToHighlight?: boolean;
}

const md: MarkdownIt = new MarkdownIt({
  html: false,
  linkify: true,
  typographer: true,
  breaks: false,
})
  .use(emoji)
  .use(fastAnchorPlugin)
  .use(fastTaskListsPlugin);

// ============ 数学公式（KaTeX）行内/块级 ============

/** 行内公式规则（$...$），无空格要求，非转义。 */
function inlineMath(state: StateInline, silent: boolean): boolean {
  const start = state.pos;
  if (state.src.charCodeAt(start) !== 0x24 /* $ */) return false;
  if (state.src.charCodeAt(start + 1) === 0x24) return false;

  const end = state.src.indexOf("$", start + 1);
  if (end < 0) return false;
  const tex = state.src.slice(start + 1, end);
  if (tex.trim() === "") return false;

  if (!silent) {
    const token = state.push("inline_math", "", 0);
    token.content = tex;
    token.markup = "$";
  }
  state.pos = end + 1;
  return true;
}

/** 块级公式规则（$$...$$）。 */
function blockMath(state: StateInline, silent: boolean): boolean {
  const start = state.pos;
  if (state.src.slice(start, start + 2) !== "$$") return false;

  const end = state.src.indexOf("$$", start + 2);
  if (end < 0) return false;
  const tex = state.src.slice(start + 2, end).trim();
  if (tex === "") return false;

  if (!silent) {
    const token = state.push("block_math", "", 0);
    token.content = tex;
    token.markup = "$$";
  }
  state.pos = end + 2;
  return true;
}

md.inline.ruler.before("text", "inline_math", inlineMath);
md.inline.ruler.before("text", "block_math", blockMath);

md.renderer.rules.inline_math = (tokens, idx, _options, env: RenderEnv) => {
  env.__hasMath = true;
  const tex = tokens[idx].content;
  return `<span class="math-inline" data-tex="${escapeHtml(tex)}">\\(${escapeHtml(tex)}\\)</span>`;
};

md.renderer.rules.block_math = (tokens, idx, _options, env: RenderEnv) => {
  env.__hasMath = true;
  const tex = tokens[idx].content;
  return `<div class="math-block" data-tex="${escapeHtml(tex)}">\\[${escapeHtml(tex)}\\]</div>`;
};

// ============ 表格滚动容器 ============

md.renderer.rules.table_open = () => `<div class="table-wrap"><table>\n`;
md.renderer.rules.table_close = () => `</table></div>\n`;

// ============ 代码块 fence（跳过同步高亮 + 转义 lang-label） ============

function countCodeLines(code: string): number {
  if (!code) return 1;
  const end = code.endsWith("\n") ? code.length - 1 : code.length;
  let lines = 1;
  for (let i = 0; i < end; i++) {
    if (code.charCodeAt(i) === 10) lines++;
  }
  return lines;
}

md.renderer.rules.fence = (tokens, idx, _options, env: RenderEnv) => {
  const token = tokens[idx];
  const lang = (token.info ?? "").trim().split(/\s+/)[0] ?? "";

  if (lang.toLowerCase() === "mermaid") {
    env.__hasMermaid = true;
    const code = token.content.trim();
    return (
      `<pre class="mermaid-placeholder" data-mermaid="${encodeURIComponent(code)}">` +
      `<code class="language-mermaid">${md.utils.escapeHtml(code)}</code>` +
      `</pre>`
    );
  }

  const label = langLabel(lang);
  const canonical = resolveCanonicalLang(lang);
  const needsHighlight =
    canonical !== null &&
    canonical !== "plaintext" &&
    token.content.length <= MAX_CODE_HIGHLIGHT_CHARS;

  if (needsHighlight) {
    env.__hasCodeToHighlight = true;
  }

  const lines = countCodeLines(token.content);
  const highlightAttrs = needsHighlight
    ? ` data-lang="${escapeHtml(canonical)}" data-hl="pending"`
    : "";

  return (
    `<pre class="code-block" data-lines="${lines}"${highlightAttrs}>` +
    `<div class="code-header">` +
    `<span class="lang-label">${escapeHtml(label)}</span>` +
    `<button class="copy-btn" type="button" aria-label="复制代码">复制</button>` +
    `</div>` +
    `<code class="hljs">${escapeHtml(token.content)}</code>` +
    `</pre>`
  );
};

// ============ 顶层块级分片 ============

/** 首片包含的顶层块数量上限（约覆盖前 2 屏内容，确保首帧 < 25ms 挂载可读）。 */
const FIRST_CHUNK_BLOCKS = 32;
/** 后续分片的顶层块数量上限。 */
const NEXT_CHUNK_BLOCKS = 64;
/** 单片渲染 HTML 软上限（字符数），防止少数超长列表/代码块撑大单片。 */
const FIRST_CHUNK_HTML_LIMIT = 18_000;
const NEXT_CHUNK_HTML_LIMIT = 40_000;

/**
 * 解析 Markdown 文档并返回顶层 HTML 分片与结构元数据。
 * 普通文档（<= 150 KB）整篇输出为单片；大文档按顶层块边界切分，不包裹额外容器。
 */
export function parseMarkdownDocument(text: string): ParseResult {
  const env: RenderEnv = {
    __toc: [],
    __hasMath: false,
    __hasMermaid: false,
    __hasCodeToHighlight: false,
  };

  const tokens = md.parse(text, env);
  const chunks: string[] = [];

  if (text.length <= CHUNK_THRESHOLD_CHARS) {
    const html = md.renderer.render(tokens, md.options, env);
    if (html) chunks.push(html);
  } else {
    let depth = 0;
    let sliceStart = 0;
    let blockCount = 0;
    let approxChars = 0;

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      depth += token.nesting;
      approxChars += token.content.length + 16;

      if (depth === 0) {
        blockCount++;
        const isFirst = chunks.length === 0;
        const maxBlocks = isFirst ? FIRST_CHUNK_BLOCKS : NEXT_CHUNK_BLOCKS;
        const maxChars = isFirst ? FIRST_CHUNK_HTML_LIMIT : NEXT_CHUNK_HTML_LIMIT;

        if (blockCount >= maxBlocks || approxChars >= maxChars) {
          const html = md.renderer.render(
            tokens.slice(sliceStart, i + 1),
            md.options,
            env
          );
          if (html) chunks.push(html);
          sliceStart = i + 1;
          blockCount = 0;
          approxChars = 0;
        }
      }
    }

    if (sliceStart < tokens.length) {
      const html = md.renderer.render(tokens.slice(sliceStart), md.options, env);
      if (html) chunks.push(html);
    }
  }

  return {
    chunks,
    toc: env.__toc ?? [],
    hasMath: Boolean(env.__hasMath),
    hasMermaid: Boolean(env.__hasMermaid),
    hasCodeToHighlight: Boolean(env.__hasCodeToHighlight),
  };
}

export { highlightBatchAsync, highlightCodeAsync };

// ============ Worker 消息循环（仅在 Worker 全局上下文中激活） ============

export type WorkerRequest =
  | { id: number; type: "parse"; text: string }
  | {
      id: number;
      type: "highlight-batch";
      items: Array<{ code: string; lang: string }>;
    };

export type WorkerResponse =
  | { type: "ready"; moduleUrl: string }
  | { id: number; ok: true; result: ParseResult | string[] }
  | { id: number; ok: false; error: string; isImportError?: boolean };

if (typeof self !== "undefined" && typeof window === "undefined") {
  // 强制要求 ES Module 上下文：Safari 13/14 (macOS < 12) 不支持 module Worker，
  // 会忽略 { type: "module" } 按经典脚本执行。此处引用 import.meta.url 会在经典 Worker
  // 语法解析阶段即刻抛出 SyntaxError -> 触发 worker.onerror -> 毫秒级切至主线程降级通道，
  // 防止经典 Worker 误报 ready 后在动态 import 语言包时静默失去全部代码高亮。
  const moduleUrl = import.meta.url;

  const workerSelf = self as unknown as {
    onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
    postMessage: (message: WorkerResponse) => void;
  };

  workerSelf.onmessage = async (event: MessageEvent<WorkerRequest>) => {
    const req = event.data;
    try {
      if (req.type === "parse") {
        const result = parseMarkdownDocument(req.text);
        workerSelf.postMessage({ id: req.id, ok: true, result });
      } else if (req.type === "highlight-batch") {
        const result = await highlightBatchAsync(req.items, {
          throwOnLoadError: true,
        });
        workerSelf.postMessage({ id: req.id, ok: true, result });
      }
    } catch (err) {
      workerSelf.postMessage({
        id: req.id,
        ok: false,
        error: String(err),
        isImportError: req.type === "highlight-batch",
      });
    }
  };

  workerSelf.postMessage({ type: "ready", moduleUrl });
} else if (typeof window !== "undefined") {
  // 主线程降级入口（macOS < 12 / Safari < 15 不支持 module Worker）：
  // Vite 构建 Worker 会剥离入口 export，通过全局挂钩暴露同产物内的渲染函数，实现零重复打包。
  (
    window as unknown as {
      __mdViewerRenderFallback?: {
        parseMarkdownDocument: typeof parseMarkdownDocument;
        highlightBatchAsync: typeof highlightBatchAsync;
      };
    }
  ).__mdViewerRenderFallback = {
    parseMarkdownDocument,
    highlightBatchAsync,
  };
}
