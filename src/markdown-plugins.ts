/**
 * markdown-plugins.ts — O(T) 标题锚点与 O(N) 任务列表插件。
 *
 * 替代存在 O(H×T) / O(K²) 复杂度的 markdown-it-anchor 与 O(N²) 向前扫描的
 * markdown-it-task-lists，产出与原插件 100% 字节级等价的 HTML 结构。
 */

import type MarkdownIt from "markdown-it";
import type Token from "markdown-it/lib/token.mjs";

/** Worker 解析阶段直接产出的大纲条目元数据（无需再扫描 DOM）。 */
export interface TocMeta {
  /** 标题文本。 */
  text: string;
  /** 标题级别（1~3）。 */
  level: number;
  /** 对应标题元素的 id。 */
  id: string;
}

/** 标题 slug 生成规则：与原 markdown-it-anchor 配置完全一致。 */
export function slugifyHeading(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .replace(/[^\w\u4e00-\u9fff -]/g, "")
    .replace(/\s+/g, "-");
}

/**
 * O(T) 标题锚点插件（替代 markdown-it-anchor）。
 *
 * - 为所有 h1~h6 写入唯一 id 与 tabindex="-1"（与 markdown-it-anchor 默认值一致）；
 * - 用 Set + Map 计数消除 tokens.indexOf 的 O(H×T) 与重名标题的 O(K²) 线性探测；
 * - 同趟提取 h1~h3 的 TOC 元数据写入 `state.env.__toc`。
 */
export function fastAnchorPlugin(md: MarkdownIt): void {
  md.core.ruler.push("fast_anchor", (state) => {
    const tokens = state.tokens;
    const used = new Set<string>();
    const nextIdx = new Map<string, number>();
    const toc: TocMeta[] = [];

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.type !== "heading_open") continue;

      const inlineToken = tokens[i + 1];
      const children = inlineToken?.children ?? [];

      // slugSource 仅收集 text 与 code_inline，严格对齐 markdown-it-anchor 默认 getTokensText；
      // tocText 收集 DOM textContent 等价文本（含 emoji 等）。
      let slugSource = "";
      let tocText = "";
      for (let j = 0; j < children.length; j++) {
        const child = children[j];
        const t = child.type;
        if (t === "text" || t === "code_inline") {
          slugSource += child.content;
          tocText += child.content;
        } else if (t === "emoji") {
          tocText += child.content;
        } else if (t === "softbreak") {
          tocText += "\n";
        } else if (t === "inline_math") {
          tocText += `\\(${child.content}\\)`;
        }
      }

      const existingId = token.attrGet("id");
      const base = existingId != null ? existingId : slugifyHeading(slugSource);

      let slug = base;
      if (used.has(slug)) {
        let k = nextIdx.get(base) ?? 1;
        do {
          slug = `${base}-${k}`;
          k += 1;
        } while (used.has(slug));
        nextIdx.set(base, k);
      } else {
        nextIdx.set(base, 1);
      }
      used.add(slug);

      token.attrSet("id", slug);
      token.attrSet("tabindex", "-1");

      const level = Number(token.tag.slice(1));
      if (level >= 1 && level <= 3 && slug) {
        toc.push({
          id: slug,
          level,
          text: tocText.trim(),
        });
      }
    }

    if (state.env && typeof state.env === "object") {
      (state.env as { __toc?: TocMeta[] }).__toc = toc;
    }
  });
}

/**
 * O(N) 任务列表插件（替代 markdown-it-task-lists `{ enabled: true, label: true }`）。
 *
 * 通过按嵌套层维护 openByLevel 栈表，将每个任务项查找父列表 token 的耗时从 O(N) 降至 O(1)。
 */
export function fastTaskListsPlugin(md: MarkdownIt): void {
  md.core.ruler.after("inline", "github-task-lists", (state) => {
    const tokens = state.tokens;
    const openByLevel: Token[] = [];

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.nesting === 1) {
        openByLevel[token.level] = token;
      }

      if (
        i < 2 ||
        token.type !== "inline" ||
        tokens[i - 1].type !== "paragraph_open" ||
        tokens[i - 2].type !== "list_item_open"
      ) {
        continue;
      }

      const content = token.content;
      const isUnchecked = content.startsWith("[ ] ");
      const isChecked =
        !isUnchecked && (content.startsWith("[x] ") || content.startsWith("[X] "));
      if (!isUnchecked && !isChecked) continue;

      const children = token.children;
      if (!children || children.length === 0) continue;

      const checkbox = new state.Token("html_inline", "", 0);
      checkbox.content = isChecked
        ? '<input class="task-list-item-checkbox" checked="" type="checkbox">'
        : '<input class="task-list-item-checkbox" type="checkbox">';

      children.unshift(checkbox);
      // 去掉 "[ ]" / "[x]"（保留后面的空格，与 markdown-it-task-lists 完全一致）。
      children[1].content = children[1].content.slice(3);
      token.content = content.slice(3);

      const labelOpen = new state.Token("html_inline", "", 0);
      labelOpen.content = "<label>";
      const labelClose = new state.Token("html_inline", "", 0);
      labelClose.content = "</label>";
      children.unshift(labelOpen);
      children.push(labelClose);

      const liToken = tokens[i - 2];
      liToken.attrSet("class", "task-list-item enabled");

      const parentToken = liToken.level > 0 ? openByLevel[liToken.level - 1] : undefined;
      if (parentToken) {
        parentToken.attrSet("class", "contains-task-list");
      }
    }
  });
}
