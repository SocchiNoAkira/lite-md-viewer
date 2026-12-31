/**
 * lazy-load.ts — KaTeX / Mermaid 懒加载与安全渲染工具。
 *
 * - KaTeX 留在主线程与 Mermaid 共享去重后的单份 0.19.x（避免 Vite Worker 重复打包）；
 * - 仅在文档确实包含公式 / Mermaid 时才按需动态 import，并支持两者并行加载；
 * - Mermaid 仅在主题变化时调用 initialize()，渲染异常时清理 document.body 残留临时节点。
 */

export type KatexModule = typeof import("katex")["default"];
export type MermaidModule = typeof import("mermaid")["default"];

// ============ KaTeX ============

let katexPromise: Promise<KatexModule> | null = null;

/** 懒加载 KaTeX 与精简后的 woff2-only 样式（缓存单例）。 */
export function loadKatex(): Promise<KatexModule> {
  if (!katexPromise) {
    katexPromise = Promise.all([
      import("katex"),
      import("katex/dist/katex.min.css"),
    ])
      .then(([mod]) => mod.default ?? (mod as unknown as KatexModule))
      .catch((err) => {
        katexPromise = null;
        throw err;
      });
  }
  return katexPromise;
}

/** 用已加载的 KaTeX 渲染单条公式为 HTML 字符串。 */
export function renderKatexToString(
  katex: KatexModule,
  tex: string,
  displayMode: boolean
): string {
  return katex.renderToString(tex, {
    displayMode,
    throwOnError: false,
  });
}

// ============ Mermaid ============

let mermaidPromise: Promise<MermaidModule> | null = null;
let initializedMermaidTheme: string | null = null;
let mermaidSeq = 0;
/** 串行化 mermaid.render() 调用，防止视口渲染与导出并发进入非重入的 Mermaid 渲染器。 */
let mermaidRenderChain: Promise<unknown> = Promise.resolve();

/** 懒加载 Mermaid（缓存单例）。 */
export function loadMermaid(): Promise<MermaidModule> {
  if (!mermaidPromise) {
    mermaidPromise = import("mermaid")
      .then((mod) => mod.default)
      .catch((err) => {
        mermaidPromise = null;
        throw err;
      });
  }
  return mermaidPromise;
}

/** 获取当前文档对应的 Mermaid 主题名。 */
export function currentMermaidTheme(): "dark" | "default" {
  return document.documentElement.dataset.theme === "dark" ? "dark" : "default";
}

/** 仅在主题变化时初始化 Mermaid，避免每次渲染重复配置开销。 */
function ensureMermaidInitialized(mermaid: MermaidModule, theme: "dark" | "default"): void {
  if (initializedMermaidTheme === theme) return;
  mermaid.initialize({
    startOnLoad: false,
    theme,
    securityLevel: "strict",
  });
  initializedMermaidTheme = theme;
}

/** 清理 Mermaid 渲染失败或中断后可能残留在 document.body 上的孤立临时节点。 */
function cleanupMermaidTempNodes(renderId: string): void {
  const wrapper = document.getElementById(`d${renderId}`);
  if (wrapper && wrapper.parentElement === document.body) {
    wrapper.remove();
  }
  const stray = document.getElementById(renderId);
  if (stray && stray.parentElement === document.body) {
    stray.remove();
  }
}

/** 串行渲染单个 Mermaid 图表为 SVG 字符串，失败时自动清理临时节点并抛出异常。 */
export function renderMermaidSvg(
  mermaid: MermaidModule,
  code: string,
  theme: "dark" | "default"
): Promise<string> {
  const task = mermaidRenderChain.then(async () => {
    ensureMermaidInitialized(mermaid, theme);
    const renderId = `mermaid-${++mermaidSeq}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      const { svg } = await mermaid.render(renderId, code);
      return svg;
    } finally {
      cleanupMermaidTempNodes(renderId);
    }
  });
  // 无论单张图表成功或失败，都不阻断队列中后续图表的渲染。
  mermaidRenderChain = task.then(
    () => undefined,
    () => undefined
  );
  return task;
}
