/**
 * renderer.ts — 轻量主线程渲染协调器（Worker 管线 + 渐进挂载 + 视口按需渲染 + 有界 LRU + 取消机制）。
 *
 * 设计要点：
 * - 首屏入口零静态引入 markdown-it / highlight.js / DOMPurify / KaTeX / Mermaid；
 * - Markdown 解析与 29 门语言代码高亮全部在独立 ES Module Worker（render-worker.ts）执行；
 *   macOS < 12（Safari < 15 不支持 module Worker）或 Worker 初始化失败时自动无缝降级到
 *   动态 import 同一 Worker 产物文件在主线程执行，零包体重复；
 * - 与 Worker 解析并行按需加载 DOMPurify，使用 RETURN_DOM_FRAGMENT: true 直接产出
 *   DocumentFragment 挂载，彻底消除二次 HTML 序列化与二次解析；
 * - 普通文档（<=150 KB）一次挂载；大文档首帧挂载前 ~2 屏并立刻渲染完整 TOC，剩余顶层分片
 *   按 <=8 ms/帧预算增量挂载（点击文末 TOC 或深处切回预览时可随时同步 flush）；
 * - 单一 IntersectionObserver（root: reader, rootMargin: "800px 0px"）统一调度：
 *   1) 代码块按需批量回传 Worker 高亮 + 256 项 LRU 缓存；
 *   2) KaTeX 主线程 <=6 ms 时间切片渲染 + 512 项 LRU 缓存（仅 hasMath 时懒加载）；
 *   3) Mermaid 顺序渲染 + 64 项主题键控 SVG LRU 缓存（仅 hasMermaid 时与 KaTeX 并行懒加载）；
 * - 单调递增 renderSeq 取消令牌彻底消除快切文件 / 外部刷新造成的旧异步结果污染。
 */

import renderWorkerUrl from "./render-worker?worker&url";
import type {
  ParseResult,
  WorkerRequest,
  WorkerResponse,
} from "./render-worker";
import type { TocItem } from "./toc";
import { LruCache, hashString } from "./utils/lru";
import {
  currentMermaidTheme,
  loadKatex,
  loadMermaid,
  renderKatexToString,
  renderMermaidSvg,
  type KatexModule,
  type MermaidModule,
} from "./utils/lazy-load";

type DomPurifyInstance = typeof import("dompurify")["default"];
type WorkerFallbackModule = {
  parseMarkdownDocument: (text: string) => ParseResult;
  highlightBatchAsync: (
    items: ReadonlyArray<{ code: string; lang: string }>
  ) => Promise<string[]>;
};

// ============ 共享懒加载单例与有界 LRU 缓存 ============

let purifyPromise: Promise<DomPurifyInstance> | null = null;

function loadDomPurify(): Promise<DomPurifyInstance> {
  if (!purifyPromise) {
    purifyPromise = import("dompurify")
      .then((mod) => mod.default)
      .catch((err) => {
        purifyPromise = null;
        throw err;
      });
  }
  return purifyPromise;
}

const PURIFY_CHUNK_CONFIG = {
  USE_PROFILES: { html: true },
  ADD_ATTR: [
    "target",
    "rel",
    "class",
    "tabindex",
    "data-copy-bound",
    "data-tex",
    "data-mermaid",
    "data-lang",
    "data-lines",
    "data-hl",
  ],
  ADD_TAGS: ["span", "div"],
  RETURN_DOM_FRAGMENT: true as const,
};

const PURIFY_HIGHLIGHT_CONFIG = {
  ALLOWED_TAGS: ["span"],
  ALLOWED_ATTR: ["class"],
  RETURN_DOM_FRAGMENT: true as const,
};

/** 有界 LRU 缓存：代码块高亮 256 / KaTeX 512 / Mermaid SVG 64。 */
const highlightCache = new LruCache<string, string>(256);
const katexCache = new LruCache<string, string>(512);
const mermaidCache = new LruCache<string, string>(64);

// ============ Worker 客户端（自动兼容 macOS < 12 降级） ============

interface PendingWorkerCall {
  req: WorkerRequest;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
}

class RenderWorkerClient {
  private worker: Worker | null = null;
  private workerReady = false;
  private bootTimer: number | null = null;
  private useFallback = false;
  private fallbackMod: Promise<WorkerFallbackModule> | null = null;
  private nextReqId = 1;
  private readonly pending = new Map<number, PendingWorkerCall>();

  private loadFallback(): Promise<WorkerFallbackModule> {
    if (!this.fallbackMod) {
      this.fallbackMod = import(/* @vite-ignore */ renderWorkerUrl)
        .then((mod) => {
          const direct = mod as Partial<WorkerFallbackModule>;
          if (
            typeof direct.parseMarkdownDocument === "function" &&
            typeof direct.highlightBatchAsync === "function"
          ) {
            return direct as WorkerFallbackModule;
          }
          const hook = (
            window as unknown as {
              __mdViewerRenderFallback?: WorkerFallbackModule;
            }
          ).__mdViewerRenderFallback;
          if (hook) return hook;
          throw new Error("主线程渲染降级模块加载失败");
        })
        .catch((err) => {
          this.fallbackMod = null;
          throw err;
        });
    }
    return this.fallbackMod;
  }

  private async runOnFallback(req: WorkerRequest): Promise<unknown> {
    const mod = await this.loadFallback();
    if (req.type === "parse") {
      return mod.parseMarkdownDocument(req.text);
    }
    return mod.highlightBatchAsync(req.items);
  }

  private switchToFallback(): void {
    if (this.bootTimer !== null) {
      window.clearTimeout(this.bootTimer);
      this.bootTimer = null;
    }
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        /* 忽略 */
      }
      this.worker = null;
    }
    this.useFallback = true;

    // 将在途请求透明重放到主线程降级模块，确保零丢失。
    const inFlight = Array.from(this.pending.values());
    this.pending.clear();
    for (const call of inFlight) {
      this.runOnFallback(call.req).then(call.resolve, call.reject);
    }
  }

  private ensureWorker(): Worker | null {
    if (this.useFallback) return null;
    if (this.worker) return this.worker;
    if (typeof Worker === "undefined") {
      this.useFallback = true;
      return null;
    }

    try {
      const worker = new Worker(renderWorkerUrl, { type: "module" });
      worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
        const msg = event.data;
        if ("type" in msg && msg.type === "ready") {
          this.workerReady = true;
          if (this.bootTimer !== null) {
            window.clearTimeout(this.bootTimer);
            this.bootTimer = null;
          }
          return;
        }
        if ("id" in msg) {
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          if (!msg.ok && msg.isImportError) {
            // Worker 内动态加载语言包失败（如旧版 macOS WKWebView 自定义协议限制），
            // 自动切到主线程降级通道并透明重试本请求及全部在途请求。
            this.switchToFallback();
            return;
          }
          this.pending.delete(msg.id);
          if (msg.ok) {
            entry.resolve(msg.result);
          } else {
            entry.reject(new Error(msg.error));
          }
        }
      };

      worker.onerror = () => {
        this.switchToFallback();
      };
      worker.onmessageerror = () => {
        this.switchToFallback();
      };

      // 若旧版 WKWebView 静默忽略 module Worker 而未触发 error，超时后自动降级。
      this.bootTimer = window.setTimeout(() => {
        if (!this.workerReady && !this.useFallback) {
          this.switchToFallback();
        }
      }, 2000);

      this.worker = worker;
      return worker;
    } catch {
      this.useFallback = true;
      return null;
    }
  }

  private send<T>(req: WorkerRequest): Promise<T> {
    const worker = this.ensureWorker();
    if (!worker) {
      return this.runOnFallback(req) as Promise<T>;
    }
    return new Promise<T>((resolve, reject) => {
      this.pending.set(req.id, {
        req,
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      try {
        worker.postMessage(req);
      } catch {
        this.switchToFallback();
      }
    });
  }

  parse(text: string): Promise<ParseResult> {
    return this.send<ParseResult>({
      id: this.nextReqId++,
      type: "parse",
      text,
    });
  }

  highlightBatch(
    items: Array<{ code: string; lang: string }>
  ): Promise<string[]> {
    if (items.length === 0) return Promise.resolve([]);
    return this.send<string[]>({
      id: this.nextReqId++,
      type: "highlight-batch",
      items,
    });
  }
}

const workerClient = new RenderWorkerClient();

// ============ 渲染管线 ============

export interface RenderPipelineOptions {
  /** 阅读区滚动容器（作为 IntersectionObserver root）。 */
  reader: HTMLElement;
  /** 渲染正文容器（#content）。 */
  content: HTMLElement;
  /** 首屏分片挂载完成后立刻回调完整 TOC（不等待 KaTeX/Mermaid）。 */
  onTocReady: (toc: ReadonlyArray<TocItem>) => void;
  /** 所有渐进分片挂载完成、或异步块导致高度变化时回调。 */
  onLayoutChanged: () => void;
}

export interface RenderOptions {
  /** 若为 true，一次性同步挂载全部分片（例如从编辑区深处切回预览需精确恢复 scrollTop）。 */
  mountAllSync?: boolean;
}

export interface RenderPipeline {
  /** 异步渲染文档到 #content（内置 renderSeq 取消保护）。返回是否未被新渲染取消。 */
  render: (text: string, opts?: RenderOptions) => Promise<boolean>;
  /** 立即同步补齐全部尚未挂载的剩余分片（TOC 跳转或切回深处时调用）。 */
  flushRemainingChunks: () => void;
  /** 当前文档是否已解析并完整挂载（用于 0ms 切回预览判断）。 */
  isFullyMounted: () => boolean;
  /** 取消所有在途解析/渐进挂载/视口异步渲染。 */
  cancel: () => void;
  /** 若正在解析或分片未挂完则取消（用于进入编辑态时安全保底，已挂完则保留现场）。 */
  cancelIfIncomplete: () => void;
  /** 主题切换后按当前主题刷新已渲染的 Mermaid 图表（复用主题键控 SVG LRU 缓存）。 */
  refreshMermaidTheme: () => void;
  /** 导出前强制完成全量分片、代码高亮、KaTeX 与 Mermaid，并返回纯净正文 HTML。 */
  flushAllForExport: () => Promise<string>;
  /** 编辑态离屏完整渲染导出，绝不触碰或闪显 #content 与 #toc-sidebar。 */
  renderOffscreenForExport: (text: string) => Promise<string>;
}

/** 从挂载容器克隆或序列化出不含临时 --code-lines 内联样式的纯净导出 HTML。 */
function extractCleanExportHtml(container: HTMLElement): string {
  const clone = container.cloneNode(true) as HTMLElement;
  clone.querySelectorAll<HTMLElement>("pre.code-block[style]").forEach((pre) => {
    pre.style.removeProperty("--code-lines");
    if (!pre.getAttribute("style")?.trim()) {
      pre.removeAttribute("style");
    }
  });
  return clone.innerHTML;
}

/** 对已缓存或 Worker 返回的高亮 HTML 经 DOMPurify 清洗后写入 <code>。 */
function applyHighlightedHtml(
  purify: DomPurifyInstance,
  pre: HTMLElement,
  highlightedHtml: string
): void {
  const codeEl = pre.querySelector<HTMLElement>("code");
  if (!codeEl) return;
  const frag = purify.sanitize(
    highlightedHtml,
    PURIFY_HIGHLIGHT_CONFIG
  ) as unknown as DocumentFragment;
  // 避免 Safari 14+ 才引入的 replaceChildren()，确保 macOS 10.15 / Safari 13 完全兼容。
  codeEl.textContent = "";
  codeEl.appendChild(frag);
  pre.dataset.hl = "done";
}

/** 批量高亮容器内全部尚未高亮的代码块（复用 highlightCache LRU）。 */
async function highlightAllElements(
  purify: DomPurifyInstance,
  elements: HTMLElement[],
  isStillValid: () => boolean
): Promise<void> {
  const uncachedEls: HTMLElement[] = [];
  const uncachedKeys: string[] = [];
  const uncachedItems: Array<{ code: string; lang: string }> = [];

  for (const pre of elements) {
    if (pre.dataset.hl === "done") continue;
    const lang = pre.dataset.lang ?? "";
    const codeEl = pre.querySelector<HTMLElement>("code");
    if (!lang || !codeEl) {
      pre.dataset.hl = "done";
      continue;
    }
    const rawCode = codeEl.textContent ?? "";
    const cacheKey = `${lang}\0${hashString(rawCode)}`;
    const cached = highlightCache.get(cacheKey);
    if (cached !== undefined) {
      applyHighlightedHtml(purify, pre, cached);
    } else {
      pre.dataset.hl = "queued";
      uncachedEls.push(pre);
      uncachedKeys.push(cacheKey);
      uncachedItems.push({ code: rawCode, lang });
    }
  }

  if (uncachedItems.length === 0) return;

  const results = await workerClient.highlightBatch(uncachedItems);
  if (!isStillValid()) return;

  for (let i = 0; i < uncachedEls.length; i++) {
    const html = results[i];
    if (html === undefined) continue;
    highlightCache.set(uncachedKeys[i], html);
    applyHighlightedHtml(purify, uncachedEls[i], html);
  }
}

/** 渲染单条 KaTeX 元素（带 512 项 LRU 缓存）。 */
function renderSingleKatexElement(katex: KatexModule, el: HTMLElement): void {
  if (el.dataset.mathDone === "1") return;
  const displayMode = el.classList.contains("math-block");
  const tex = el.dataset.tex ?? "";
  const cacheKey = `${displayMode ? "D" : "I"}\0${tex}`;
  let html = katexCache.get(cacheKey);
  if (html === undefined) {
    try {
      html = renderKatexToString(katex, tex, displayMode);
      katexCache.set(cacheKey, html);
    } catch (err) {
      console.error("KaTeX 渲染失败:", err);
      el.dataset.mathDone = "1";
      return;
    }
  }
  el.innerHTML = html;
  el.dataset.mathDone = "1";
}

/** 渲染或按新主题重绘单个 Mermaid 图表（带 64 项主题键控 LRU 缓存）。 */
async function renderSingleMermaidElement(
  mermaid: MermaidModule,
  ph: HTMLElement,
  theme: "dark" | "default",
  isStillValid: () => boolean
): Promise<boolean> {
  const isPlaceholder = ph.classList.contains("mermaid-placeholder");
  const isThemeStale =
    ph.classList.contains("mermaid-rendered") &&
    ph.dataset.mermaidTheme !== theme;
  if (!isPlaceholder && !isThemeStale) return false;
  if (!ph.dataset.mermaid) return false;

  const code = decodeURIComponent(ph.dataset.mermaid);
  const cacheKey = `${theme}\0${hashString(code)}`;
  const cachedSvg = mermaidCache.get(cacheKey);
  if (cachedSvg !== undefined) {
    ph.innerHTML = cachedSvg;
    ph.classList.remove("mermaid-placeholder");
    ph.classList.add("mermaid-rendered");
    ph.dataset.mermaidTheme = theme;
    return true;
  }

  try {
    const svg = await renderMermaidSvg(mermaid, code, theme);
    if (!isStillValid()) return false;
    mermaidCache.set(cacheKey, svg);
    ph.innerHTML = svg;
    ph.classList.remove("mermaid-placeholder");
    ph.classList.add("mermaid-rendered");
    ph.dataset.mermaidTheme = theme;
    return true;
  } catch (err) {
    if (!isStillValid()) return false;
    ph.classList.add("mermaid-error");
    ph.title = `Mermaid 渲染失败: ${String(err)}`;
    return false;
  }
}

export function createRenderPipeline(
  options: RenderPipelineOptions
): RenderPipeline {
  const { reader, content, onTocReady, onLayoutChanged } = options;

  let activeSeq = 0;
  let fullyMounted = false;
  let activePurify: DomPurifyInstance | null = null;

  let remainingChunks: string[] = [];
  let chunkRafId: number | null = null;

  let io: IntersectionObserver | null = null;

  let hlQueue: HTMLElement[] = [];
  let hlBatchScheduled = false;

  let katexQueue: HTMLElement[] = [];
  let katexRafId: number | null = null;
  let katexLoaded: KatexModule | null = null;
  let katexLoadingSeq = -1;

  let mermaidQueue: HTMLElement[] = [];
  let mermaidDraining = false;

  const stopAsyncWork = (): void => {
    if (chunkRafId !== null) {
      cancelAnimationFrame(chunkRafId);
      chunkRafId = null;
    }
    if (katexRafId !== null) {
      cancelAnimationFrame(katexRafId);
      katexRafId = null;
    }
    if (io) {
      io.disconnect();
      io = null;
    }
    remainingChunks = [];
    hlQueue = [];
    hlBatchScheduled = false;
    katexQueue = [];
    mermaidQueue = [];
    mermaidDraining = false;
  };

  /** 将分片清洗为 DocumentFragment、注入行数估算变量并挂载到 #content，随后纳入 IO 观测。 */
  const mountChunkHtml = (
    purify: DomPurifyInstance,
    chunkHtml: string,
    observer: IntersectionObserver | null,
    applyLineVars: boolean
  ): void => {
    const frag = purify.sanitize(
      chunkHtml,
      PURIFY_CHUNK_CONFIG
    ) as unknown as DocumentFragment;

    if (applyLineVars) {
      frag
        .querySelectorAll<HTMLElement>("pre.code-block[data-lines]")
        .forEach((pre) => {
          const lines = pre.dataset.lines;
          if (lines) {
            pre.style.setProperty("--code-lines", lines);
          }
        });
    }

    const targets: HTMLElement[] = [];
    if (observer) {
      frag
        .querySelectorAll<HTMLElement>(
          'pre.code-block[data-hl="pending"], .math-inline, .math-block, .mermaid-placeholder'
        )
        .forEach((el) => targets.push(el));
    }

    content.appendChild(frag);

    if (observer) {
      for (let i = 0; i < targets.length; i++) {
        observer.observe(targets[i]);
      }
    }
  };

  // ---- 代码高亮批量冲刷（合并同一帧进入视口的代码块，减少 postMessage 往返） ----
  const scheduleHighlightFlush = (seq: number): void => {
    if (hlBatchScheduled) return;
    hlBatchScheduled = true;
    queueMicrotask(() => {
      hlBatchScheduled = false;
      if (seq !== activeSeq || !activePurify || hlQueue.length === 0) return;
      const batch = hlQueue;
      hlQueue = [];
      void highlightAllElements(activePurify, batch, () => seq === activeSeq);
    });
  };

  // ---- KaTeX 主线程 <=6 ms 时间切片冲刷 ----
  const scheduleKatexSlice = (seq: number): void => {
    if (katexRafId !== null || katexQueue.length === 0) return;

    if (!katexLoaded) {
      if (katexLoadingSeq === seq) return;
      katexLoadingSeq = seq;
      void loadKatex()
        .then((mod) => {
          katexLoaded = mod;
          if (seq === activeSeq && katexQueue.length > 0) {
            scheduleKatexSlice(seq);
          }
        })
        .catch((err) => {
          console.error("加载 KaTeX 失败:", err);
        });
      return;
    }

    katexRafId = requestAnimationFrame(() => {
      katexRafId = null;
      if (seq !== activeSeq || !katexLoaded) return;

      const start = performance.now();
      let renderedAny = false;
      while (katexQueue.length > 0 && performance.now() - start < 6) {
        const el = katexQueue.shift()!;
        if (el.isConnected && el.dataset.mathDone !== "1") {
          renderSingleKatexElement(katexLoaded, el);
          renderedAny = true;
        }
      }

      if (renderedAny) {
        onLayoutChanged();
      }
      if (katexQueue.length > 0 && seq === activeSeq) {
        scheduleKatexSlice(seq);
      }
    });
  };

  // ---- Mermaid 顺序冲刷（仅在视口临近时渲染，复用 SVG LRU） ----
  const drainMermaidQueue = (seq: number): void => {
    if (mermaidDraining || mermaidQueue.length === 0) return;
    mermaidDraining = true;

    void (async () => {
      try {
        const mermaid = await loadMermaid();
        while (mermaidQueue.length > 0 && seq === activeSeq) {
          const ph = mermaidQueue.shift()!;
          const theme = currentMermaidTheme();
          const needsRender =
            ph.classList.contains("mermaid-placeholder") ||
            (ph.classList.contains("mermaid-rendered") &&
              ph.dataset.mermaidTheme !== theme);
          if (!ph.isConnected || !needsRender) {
            continue;
          }
          const changed = await renderSingleMermaidElement(
            mermaid,
            ph,
            theme,
            () => seq === activeSeq
          );
          if (changed && seq === activeSeq) {
            onLayoutChanged();
          }
        }
      } catch (err) {
        console.error("加载 Mermaid 失败:", err);
      } finally {
        if (seq === activeSeq) {
          mermaidDraining = false;
          if (mermaidQueue.length > 0) {
            drainMermaidQueue(seq);
          }
        }
      }
    })();
  };

  /** 构建统一视口观测器（root: #reader, rootMargin: 800px 提前预渲染）。 */
  const createObserver = (seq: number): IntersectionObserver | null => {
    if (typeof IntersectionObserver === "undefined") return null;
    return new IntersectionObserver(
      (entries, observer) => {
        if (seq !== activeSeq) {
          observer.disconnect();
          return;
        }
        let needHl = false;
        let needKatex = false;
        let needMermaid = false;

        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          if (!entry.isIntersecting) continue;
          const el = entry.target as HTMLElement;
          observer.unobserve(el);

          if (el.dataset.hl === "pending") {
            el.dataset.hl = "queued";
            hlQueue.push(el);
            needHl = true;
          } else if (
            (el.classList.contains("math-inline") ||
              el.classList.contains("math-block")) &&
            !el.dataset.mathDone
          ) {
            el.dataset.mathDone = "queued";
            katexQueue.push(el);
            needKatex = true;
          } else if (el.classList.contains("mermaid-placeholder")) {
            mermaidQueue.push(el);
            needMermaid = true;
          }
        }

        if (needHl) scheduleHighlightFlush(seq);
        if (needKatex) scheduleKatexSlice(seq);
        if (needMermaid) drainMermaidQueue(seq);
      },
      {
        root: reader,
        rootMargin: "800px 0px",
      }
    );
  };

  const flushRemainingChunksImpl = (): void => {
    if (chunkRafId !== null) {
      cancelAnimationFrame(chunkRafId);
      chunkRafId = null;
    }
    if (remainingChunks.length === 0 || !activePurify) return;

    const pending = remainingChunks;
    remainingChunks = [];
    for (let i = 0; i < pending.length; i++) {
      mountChunkHtml(activePurify, pending[i], io, true);
    }
    fullyMounted = true;
    onLayoutChanged();
  };

  /** 无 IntersectionObserver 环境降级：立即排队处理全部可见/离屏块。 */
  const enqueueAllWithoutObserver = (seq: number): void => {
    if (!activePurify) return;
    const codeBlocks = Array.from(
      content.querySelectorAll<HTMLElement>('pre.code-block[data-hl="pending"]')
    );
    if (codeBlocks.length > 0) {
      hlQueue.push(...codeBlocks);
      scheduleHighlightFlush(seq);
    }
    const mathEls = Array.from(
      content.querySelectorAll<HTMLElement>(".math-inline, .math-block")
    );
    if (mathEls.length > 0) {
      katexQueue.push(...mathEls);
      scheduleKatexSlice(seq);
    }
    const mermaidEls = Array.from(
      content.querySelectorAll<HTMLElement>(".mermaid-placeholder")
    );
    if (mermaidEls.length > 0) {
      mermaidQueue.push(...mermaidEls);
      drainMermaidQueue(seq);
    }
  };

  return {
    async render(text: string, opts?: RenderOptions): Promise<boolean> {
      const seq = ++activeSeq;
      fullyMounted = false;
      stopAsyncWork();

      // Worker 解析与 DOMPurify 懒加载并行执行，消除串行等待。
      const [parsed, purify] = await Promise.all([
        workerClient.parse(text),
        loadDomPurify(),
      ]);

      if (seq !== activeSeq) return false;

      activePurify = purify;
      content.textContent = "";

      // 若文档包含公式/Mermaid，立刻并行预加载依赖模块，完全不阻塞正文挂载与 TOC。
      if (parsed.hasMath) {
        void loadKatex()
          .then((mod) => {
            katexLoaded = mod;
          })
          .catch(() => {});
      }
      if (parsed.hasMermaid) {
        void loadMermaid().catch(() => {});
      }

      const needsObserver =
        parsed.hasCodeToHighlight || parsed.hasMath || parsed.hasMermaid;
      io = needsObserver ? createObserver(seq) : null;

      if (parsed.chunks.length === 0) {
        fullyMounted = true;
        onTocReady(parsed.toc);
        return true;
      }

      if (opts?.mountAllSync || parsed.chunks.length === 1) {
        for (let i = 0; i < parsed.chunks.length; i++) {
          mountChunkHtml(purify, parsed.chunks[i], io, true);
        }
        fullyMounted = true;
        onTocReady(parsed.toc);
        if (needsObserver && !io) {
          enqueueAllWithoutObserver(seq);
        }
        return true;
      }

      // 大文档渐进挂载：首帧仅挂载第 0 片（~前 2 屏）+ 立刻输出完整 TOC。
      mountChunkHtml(purify, parsed.chunks[0], io, true);
      remainingChunks = parsed.chunks.slice(1);
      onTocReady(parsed.toc);

      // 剩余分片按每帧 <= 8ms 预算增量挂载，保持滚动与交互流畅。
      const mountNextSlice = (): void => {
        chunkRafId = null;
        if (seq !== activeSeq || !activePurify) return;

        const start = performance.now();
        let mountedCount = 0;
        while (remainingChunks.length > 0) {
          const nextHtml = remainingChunks.shift()!;
          mountChunkHtml(activePurify, nextHtml, io, true);
          mountedCount++;
          if (performance.now() - start >= 8) break;
        }

        if (remainingChunks.length > 0) {
          if (mountedCount > 0) onLayoutChanged();
          chunkRafId = requestAnimationFrame(mountNextSlice);
        } else {
          fullyMounted = true;
          onLayoutChanged();
          if (needsObserver && !io) {
            enqueueAllWithoutObserver(seq);
          }
        }
      };

      chunkRafId = requestAnimationFrame(mountNextSlice);
      return true;
    },

    flushRemainingChunks() {
      flushRemainingChunksImpl();
    },

    isFullyMounted() {
      return fullyMounted && remainingChunks.length === 0;
    },

    cancel() {
      activeSeq++;
      fullyMounted = false;
      stopAsyncWork();
    },

    cancelIfIncomplete() {
      if (!fullyMounted || remainingChunks.length > 0) {
        activeSeq++;
        fullyMounted = false;
        stopAsyncWork();
      }
    },

    refreshMermaidTheme() {
      const seq = activeSeq;
      const theme = currentMermaidTheme();
      const stale = Array.from(
        content.querySelectorAll<HTMLElement>("pre.mermaid-rendered[data-mermaid]")
      ).filter((el) => el.dataset.mermaidTheme !== theme);
      if (stale.length === 0) return;
      for (const el of stale) {
        if (!mermaidQueue.includes(el)) {
          mermaidQueue.push(el);
        }
      }
      drainMermaidQueue(seq);
    },

    async flushAllForExport(): Promise<string> {
      const seq = activeSeq;
      flushRemainingChunksImpl();

      const purify = activePurify ?? (await loadDomPurify());

      // 1. 强制补齐所有尚未高亮的代码块。
      const pendingCode = Array.from(
        content.querySelectorAll<HTMLElement>(
          'pre.code-block[data-hl="pending"], pre.code-block[data-hl="queued"]'
        )
      );
      if (pendingCode.length > 0) {
        await highlightAllElements(purify, pendingCode, () => seq === activeSeq);
      }

      // 2. 强制补齐所有尚未渲染的 KaTeX 公式。
      const pendingMath = Array.from(
        content.querySelectorAll<HTMLElement>(
          '.math-inline:not([data-math-done="1"]), .math-block:not([data-math-done="1"])'
        )
      );
      if (pendingMath.length > 0) {
        try {
          const katex = katexLoaded ?? (await loadKatex());
          katexLoaded = katex;
          for (const el of pendingMath) {
            renderSingleKatexElement(katex, el);
          }
        } catch (err) {
          console.error("导出前加载 KaTeX 失败:", err);
        }
      }

      // 3. 强制补齐所有尚未渲染或主题已过期的 Mermaid 图表。
      const theme = currentMermaidTheme();
      const pendingMermaid = Array.from(
        content.querySelectorAll<HTMLElement>(
          ".mermaid-placeholder, pre.mermaid-rendered[data-mermaid]"
        )
      ).filter(
        (el) =>
          el.classList.contains("mermaid-placeholder") ||
          el.dataset.mermaidTheme !== theme
      );
      if (pendingMermaid.length > 0) {
        try {
          const mermaid = await loadMermaid();
          for (const ph of pendingMermaid) {
            await renderSingleMermaidElement(mermaid, ph, theme, () => true);
          }
        } catch (err) {
          console.error("导出前加载 Mermaid 失败:", err);
        }
      }

      onLayoutChanged();
      return extractCleanExportHtml(content);
    },

    async renderOffscreenForExport(text: string): Promise<string> {
      const [parsed, purify] = await Promise.all([
        workerClient.parse(text),
        loadDomPurify(),
      ]);

      const offscreen = document.createElement("div");
      for (let i = 0; i < parsed.chunks.length; i++) {
        const frag = purify.sanitize(
          parsed.chunks[i],
          PURIFY_CHUNK_CONFIG
        ) as unknown as DocumentFragment;
        offscreen.appendChild(frag);
      }

      // 1. 批量高亮全部代码块。
      const codeBlocks = Array.from(
        offscreen.querySelectorAll<HTMLElement>('pre.code-block[data-hl="pending"]')
      );
      if (codeBlocks.length > 0) {
        await highlightAllElements(purify, codeBlocks, () => true);
      }

      // 2. 并行预加载并渲染公式与图表（离屏容器，不闪显页面）。
      const tasks: Promise<void>[] = [];
      if (parsed.hasMath) {
        tasks.push(
          loadKatex()
            .then((katex) => {
              katexLoaded = katex;
              offscreen
                .querySelectorAll<HTMLElement>(".math-inline, .math-block")
                .forEach((el) => renderSingleKatexElement(katex, el));
            })
            .catch((err) => console.error("离屏导出加载 KaTeX 失败:", err))
        );
      }
      if (parsed.hasMermaid) {
        tasks.push(
          loadMermaid()
            .then(async (mermaid) => {
              const theme = currentMermaidTheme();
              const placeholders = Array.from(
                offscreen.querySelectorAll<HTMLElement>(".mermaid-placeholder")
              );
              for (const ph of placeholders) {
                await renderSingleMermaidElement(mermaid, ph, theme, () => true);
              }
            })
            .catch((err) => console.error("离屏导出加载 Mermaid 失败:", err))
        );
      }
      if (tasks.length > 0) {
        await Promise.all(tasks);
      }

      return offscreen.innerHTML;
    },
  };
}
