/**
 * highlight.ts — 代码高亮（highlight.js 核心 + 29 门语言按需动态加载）。
 *
 * 仅在 render-worker.ts 中使用，避免进入主线程首屏包体。
 * 内置跨语言 subLanguage 依赖表（LANG_DEPS），保证动态拆包后嵌套高亮
 * （如 HTML 内嵌 JS/CSS、JSX/TSX、Dockerfile/Shell 内嵌 Bash、Markdown 内嵌 XML、YAML 内嵌 Ruby）
 * 与全量注册行为 100% 一致，且无循环加载死锁。
 */

import hljs from "highlight.js/lib/core";
import type { LanguageFn } from "highlight.js";
import { MAX_CODE_HIGHLIGHT_CHARS } from "./utils/large-file";

type LangModule = { default: LanguageFn };

/** 29 门语言按需动态 import 映射（html 复用 xml，less 复用 css）。 */
const LANG_LOADERS: Record<string, () => Promise<LangModule>> = {
  javascript: () => import("highlight.js/lib/languages/javascript"),
  typescript: () => import("highlight.js/lib/languages/typescript"),
  python: () => import("highlight.js/lib/languages/python"),
  java: () => import("highlight.js/lib/languages/java"),
  c: () => import("highlight.js/lib/languages/c"),
  cpp: () => import("highlight.js/lib/languages/cpp"),
  csharp: () => import("highlight.js/lib/languages/csharp"),
  go: () => import("highlight.js/lib/languages/go"),
  rust: () => import("highlight.js/lib/languages/rust"),
  ruby: () => import("highlight.js/lib/languages/ruby"),
  php: () => import("highlight.js/lib/languages/php"),
  swift: () => import("highlight.js/lib/languages/swift"),
  kotlin: () => import("highlight.js/lib/languages/kotlin"),
  scala: () => import("highlight.js/lib/languages/scala"),
  bash: () => import("highlight.js/lib/languages/bash"),
  shell: () => import("highlight.js/lib/languages/shell"),
  powershell: () => import("highlight.js/lib/languages/powershell"),
  sql: () => import("highlight.js/lib/languages/sql"),
  json: () => import("highlight.js/lib/languages/json"),
  yaml: () => import("highlight.js/lib/languages/yaml"),
  xml: () => import("highlight.js/lib/languages/xml"),
  css: () => import("highlight.js/lib/languages/css"),
  scss: () => import("highlight.js/lib/languages/scss"),
  markdown: () => import("highlight.js/lib/languages/markdown"),
  dockerfile: () => import("highlight.js/lib/languages/dockerfile"),
  makefile: () => import("highlight.js/lib/languages/makefile"),
  ini: () => import("highlight.js/lib/languages/ini"),
  diff: () => import("highlight.js/lib/languages/diff"),
  plaintext: () => import("highlight.js/lib/languages/plaintext"),
};

/** 别名 -> 规范语言名（完整覆盖原全量注册时的 47 个显式名及全部 highlight.js 内置语言别名）。 */
const ALIAS_TO_CANONICAL: Record<string, string> = {
  javascript: "javascript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  typescript: "typescript",
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  python: "python",
  py: "python",
  gyp: "python",
  ipython: "python",
  java: "java",
  jsp: "java",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  "c++": "cpp",
  "h++": "cpp",
  hpp: "cpp",
  hh: "cpp",
  hxx: "cpp",
  cxx: "cpp",
  csharp: "csharp",
  cs: "csharp",
  "c#": "csharp",
  go: "go",
  golang: "go",
  rust: "rust",
  rs: "rust",
  ruby: "ruby",
  rb: "ruby",
  gemspec: "ruby",
  podspec: "ruby",
  thor: "ruby",
  irb: "ruby",
  php: "php",
  swift: "swift",
  kotlin: "kotlin",
  kt: "kotlin",
  kts: "kotlin",
  ktm: "kotlin",
  ktx: "kotlin",
  scala: "scala",
  bash: "bash",
  sh: "bash",
  shell: "shell",
  zsh: "shell",
  console: "shell",
  shellsession: "shell",
  powershell: "powershell",
  pwsh: "powershell",
  ps: "powershell",
  ps1: "powershell",
  sql: "sql",
  json: "json",
  jsonc: "json",
  json5: "json",
  yaml: "yaml",
  yml: "yaml",
  xml: "xml",
  html: "xml",
  htm: "xml",
  xhtml: "xml",
  rss: "xml",
  atom: "xml",
  xjb: "xml",
  xsd: "xml",
  xsl: "xml",
  plist: "xml",
  wsf: "xml",
  svg: "xml",
  css: "css",
  less: "css",
  scss: "scss",
  markdown: "markdown",
  md: "markdown",
  mkdown: "markdown",
  mkd: "markdown",
  dockerfile: "dockerfile",
  docker: "dockerfile",
  makefile: "makefile",
  mk: "makefile",
  mak: "makefile",
  make: "makefile",
  ini: "ini",
  toml: "ini",
  diff: "diff",
  patch: "diff",
  plaintext: "plaintext",
  text: "plaintext",
  txt: "plaintext",
};

/** 规范语言名 -> 注册别名列表（供 hljs subLanguage 内部查表）。 */
const CANONICAL_ALIASES: Record<string, string[]> = {
  javascript: ["js", "jsx"],
  typescript: ["ts", "tsx"],
  python: ["py"],
  cpp: ["c++"],
  csharp: ["cs"],
  go: ["golang"],
  rust: ["rs"],
  ruby: ["rb"],
  kotlin: ["kt"],
  bash: ["sh"],
  shell: ["zsh"],
  powershell: ["ps1"],
  json: ["jsonc"],
  yaml: ["yml"],
  xml: ["html", "htm"],
  css: ["less"],
  markdown: ["md"],
  dockerfile: ["docker"],
  ini: ["toml"],
  plaintext: ["text", "txt"],
};

/**
 * 跨语言 subLanguage 依赖表（从 highlight.js 语言定义核验提取）。
 * 注意 xml <-> javascript 存在双向引用，加载器使用 visited 集合防止递归死循环。
 */
const LANG_DEPS: Record<string, string[]> = {
  javascript: ["xml", "css"],
  typescript: ["xml", "css"],
  xml: ["css", "javascript"],
  shell: ["bash"],
  dockerfile: ["bash"],
  markdown: ["xml"],
  yaml: ["ruby"],
};

/** 语言别名 -> 显示名（用于代码块语言标签）。 */
const LANG_LABELS: Record<string, string> = {
  js: "JavaScript",
  jsx: "JSX",
  ts: "TypeScript",
  tsx: "TSX",
  py: "Python",
  cpp: "C++",
  cs: "C#",
  golang: "Go",
  rs: "Rust",
  rb: "Ruby",
  sh: "Bash",
  zsh: "Shell",
  ps1: "PowerShell",
  jsonc: "JSON",
  yml: "YAML",
  htm: "HTML",
  md: "Markdown",
  docker: "Dockerfile",
  txt: "Text",
  text: "Text",
};

/** 把语言标识转成人类可读标签。 */
export function langLabel(lang: string): string {
  const lower = lang.toLowerCase();
  if (LANG_LABELS[lower]) return LANG_LABELS[lower];
  if (!lang) return "code";
  return lang;
}

/** 将输入语言标识归一化为受支持的规范语言名；未支持则返回 null。 */
export function resolveCanonicalLang(lang: string): string | null {
  if (!lang) return null;
  return ALIAS_TO_CANONICAL[lang.toLowerCase()] ?? null;
}

const loadedLangs = new Set<string>();
const loadingPromises = new Map<string, Promise<void>>();

/** 按需加载目标语言及其全部 subLanguage 依赖（支持双向依赖，无死锁）。 */
async function ensureLanguageLoaded(
  canonical: string,
  visited = new Set<string>()
): Promise<void> {
  if (visited.has(canonical)) return;
  visited.add(canonical);

  let selfLoad = loadingPromises.get(canonical);
  if (!selfLoad && !loadedLangs.has(canonical)) {
    const loader = LANG_LOADERS[canonical];
    if (!loader) return;
    selfLoad = loader()
      .then((mod) => {
        const fn = mod.default;
        hljs.registerLanguage(canonical, fn);
        for (const alias of CANONICAL_ALIASES[canonical] ?? []) {
          hljs.registerLanguage(alias, fn);
        }
        loadedLangs.add(canonical);
      })
      .catch((err) => {
        loadingPromises.delete(canonical);
        throw err;
      });
    loadingPromises.set(canonical, selfLoad);
  }

  const deps = LANG_DEPS[canonical];
  if (deps && deps.length > 0) {
    await Promise.all([
      selfLoad,
      ...deps.map((dep) => ensureLanguageLoaded(dep, visited)),
    ]);
  } else if (selfLoad) {
    await selfLoad;
  }
}

/** 转义 HTML 特殊字符。 */
export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * 异步高亮单个代码块（按需加载对应语言及依赖）。
 * 超长代码块（> MAX_CODE_HIGHLIGHT_CHARS）或未识别语言降级为转义纯文本。
 */
export async function highlightCodeAsync(code: string, lang: string): Promise<string> {
  if (code.length > MAX_CODE_HIGHLIGHT_CHARS) {
    return escapeHtml(code);
  }
  const canonical = resolveCanonicalLang(lang);
  if (!canonical || canonical === "plaintext") {
    return escapeHtml(code);
  }
  try {
    await ensureLanguageLoaded(canonical);
    if (hljs.getLanguage(canonical)) {
      return hljs.highlight(code, { language: canonical, ignoreIllegals: true }).value;
    }
  } catch {
    // 高亮异常时安全降级为转义纯文本。
  }
  return escapeHtml(code);
}

/** 批量异步高亮（先并行加载本批涉及的所有语言，再同步依次高亮）。 */
export async function highlightBatchAsync(
  items: ReadonlyArray<{ code: string; lang: string }>,
  opts?: { throwOnLoadError?: boolean }
): Promise<string[]> {
  const needed = new Set<string>();
  for (const item of items) {
    if (item.code.length > MAX_CODE_HIGHLIGHT_CHARS) continue;
    const canonical = resolveCanonicalLang(item.lang);
    if (canonical && canonical !== "plaintext") {
      needed.add(canonical);
    }
  }

  if (needed.size > 0) {
    if (opts?.throwOnLoadError) {
      await Promise.all(
        Array.from(needed, (lang) => ensureLanguageLoaded(lang))
      );
    } else {
      await Promise.all(
        Array.from(needed, (lang) =>
          ensureLanguageLoaded(lang).catch(() => {
            /* 单门语言加载失败时由下方降级为纯文本 */
          })
        )
      );
    }
  }

  return items.map(({ code, lang }) => {
    if (code.length > MAX_CODE_HIGHLIGHT_CHARS) {
      return escapeHtml(code);
    }
    const canonical = resolveCanonicalLang(lang);
    if (canonical && canonical !== "plaintext" && hljs.getLanguage(canonical)) {
      try {
        return hljs.highlight(code, { language: canonical, ignoreIllegals: true }).value;
      } catch {
        // 降级为纯文本
      }
    }
    return escapeHtml(code);
  });
}

export { hljs };
