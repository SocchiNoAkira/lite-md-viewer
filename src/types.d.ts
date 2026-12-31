// Third-party modules and Vite asset queries without bundled type declarations.

/** markdown-it-emoji v3：ESM 具名导出 bare/light/full，类型声明缺失。 */
declare module "markdown-it-emoji" {
  import type MarkdownIt from "markdown-it";

  export interface EmojiPlugin {
    (md: MarkdownIt): void;
  }

  export const bare: EmojiPlugin;
  export const light: EmojiPlugin;
  export const full: EmojiPlugin;

  export default function emoji(
    md: MarkdownIt,
    options?: Record<string, unknown>,
  ): void;
}

/** CSS 动态 import（Vite 支持），TS 无类型。 */
declare module "*.css";

/** Vite Worker URL 导入查询（用于 Worker 启动 + macOS < 12 同文件降级 import）。 */
declare module "*?worker&url" {
  const src: string;
  export default src;
}
