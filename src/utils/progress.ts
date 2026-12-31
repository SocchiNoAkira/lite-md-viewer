/**
 * progress.ts — 统一滚动调度器（阅读进度条 + 大纲 scroll-spy + 侧栏同步 + TOC 点击委托）。
 *
 * 将原先分散在 toc.ts 与 progress.ts 中的双 scroll 监听、双 rAF、逐帧 O(N) getBoundingClientRect
 * 与强同步回流合并为单次 scroll + 单次 rAF，严格遵循 Read -> Compute -> Write：
 *   - 标题坐标与容器可滚高度仅在渲染完成 / ResizeObserver / 字号缩放时一次性预计算缓存；
 *   - 滚动帧内仅读一次 scrollTop，用 O(log N) 二分查找定位当前标题；
 *   - 仅在章节变化时切换 2 个 <li> 的 active class，仅在整百分比变化时更新 aria-valuenow；
 *   - 清理函数完整调用 cancelAnimationFrame、移除事件监听并断开 ResizeObserver。
 */

import { renderToc, type TocItem } from "../toc";

export interface ScrollControllerOptions {
  /** 进度条填充元素（#reading-progress-bar）。 */
  bar: HTMLElement;
  /** 阅读区滚动容器（#reader）。 */
  reader: HTMLElement;
  /** 渲染内容容器（#content）。 */
  content: HTMLElement;
  /** 原文编辑区（#raw-view）。 */
  rawView: HTMLTextAreaElement;
  /** 大纲侧栏容器（#toc-sidebar）。 */
  tocSidebar: HTMLElement;
  /** 大纲列表容器（#toc-nav）。 */
  tocNav: HTMLElement;
  /** 返回当前生效的滚动容器；初始化前返回 null。 */
  getActive: () => HTMLElement | null;
  /** 点击某条大纲跳转前触发（供大文档渐进挂载场景按需同步补齐未挂载分片）。 */
  onBeforeTocNavigate?: (id: string) => void;
}

export interface ScrollController {
  /** 更新大纲列表并在当前为阅读模式时显示侧栏。 */
  setToc: (items: ReadonlyArray<TocItem>) => void;
  /** 清空大纲并隐藏侧栏（用于空白草稿/清空文档）。 */
  clearToc: () => void;
  /** 暂时隐藏大纲侧栏但保留 DOM 与索引（用于进入编辑态，支持 0ms 切回预览）。 */
  hideToc: () => void;
  /** 切回预览态时恢复大纲侧栏并重测坐标（无标题则保持隐藏）。 */
  restoreToc: (opts?: { skipRefresh?: boolean }) => void;
  /** 标记标题坐标与容器尺寸过期并重算（渲染完成、分片挂载完毕、字号缩放后调用）。 */
  refreshGeometry: () => void;
  /** 立即同步一次进度条与大纲状态。 */
  refresh: () => void;
  /** 销毁全部监听、ResizeObserver 与挂起的 rAF。 */
  dispose: () => void;
}

/**
 * 在有序偏移数组 offsets 中二分查找满足 `offsets[i] <= threshold` 的最后一个下标。
 */
export function findActiveHeadingIndex(
  offsets: ReadonlyArray<number>,
  threshold: number
): number {
  let lo = 0;
  let hi = offsets.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid] <= threshold) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

export function createScrollController(
  options: ScrollControllerOptions
): ScrollController {
  const {
    bar,
    reader,
    content,
    rawView,
    tocSidebar,
    tocNav,
    getActive,
    onBeforeTocNavigate,
  } = options;

  const progressTrack = bar.parentElement;

  let rafId: number | null = null;
  let geometryDirty = true;

  let tocItems: TocItem[] = [];
  let tocLiById = new Map<string, HTMLLIElement>();
  let headingElById = new Map<string, HTMLElement>();
  let mountedIds: string[] = [];
  let headingOffsets: number[] = [];

  let readerMax = 0;
  let tocMax = 0;

  let activeTocId: string | null = null;
  let lastRatio = -1;
  let lastAriaPct = -1;
  let lastSidebarTop = -1;

  const applyProgressWrite = (ratio: number): void => {
    const clamped = Math.min(1, Math.max(0, ratio));
    if (Math.abs(clamped - lastRatio) >= 0.001) {
      lastRatio = clamped;
      bar.style.transform = `scaleX(${clamped.toFixed(4)})`;
    }
    const pct = Math.round(clamped * 100);
    if (pct !== lastAriaPct) {
      lastAriaPct = pct;
      progressTrack?.setAttribute("aria-valuenow", String(pct));
    }
  };

  const applyActiveTocWrite = (nextId: string | null): void => {
    if (!nextId || nextId === activeTocId) return;
    if (activeTocId) {
      tocLiById.get(activeTocId)?.classList.remove("active");
    }
    tocLiById.get(nextId)?.classList.add("active");
    activeTocId = nextId;
  };

  /**
   * 仅在 Read 阶段调用：一次性计算 #reader / #toc-sidebar 可滚距离及所有已挂载标题偏移。
   * 使用 `baseTop = reader.getBoundingClientRect().top - reader.scrollTop` 修正
   * `position: static` 下 offsetTop 坐标系偏差。
   */
  const measureGeometry = (): void => {
    readerMax = Math.max(0, reader.scrollHeight - reader.clientHeight);
    tocMax = !tocSidebar.hidden
      ? Math.max(0, tocSidebar.scrollHeight - tocSidebar.clientHeight)
      : 0;

    headingElById = new Map();
    mountedIds = [];
    headingOffsets = [];

    if (!content.hidden && tocItems.length > 0) {
      // 仅在 #content 内部按 DOM 顺序扫描 h1~h3，避免正文出现 `# App`/`# Content`/`# Toolbar`
      // 等标题时 document.getElementById() 误命中外层壳元素导致滚动定位与二分查找崩溃。
      const baseTop = reader.getBoundingClientRect().top - reader.scrollTop;
      const headings = content.querySelectorAll<HTMLElement>(
        "h1[id], h2[id], h3[id]"
      );
      for (let i = 0; i < headings.length; i++) {
        const el = headings[i];
        const id = el.id;
        if (!id || !tocLiById.has(id)) continue;
        headingElById.set(id, el);
        mountedIds.push(id);
        headingOffsets.push(el.getBoundingClientRect().top - baseTop);
      }
    }

    geometryDirty = false;
  };

  /** 单帧更新：严格 Read -> Compute -> Write，零强同步回流。 */
  const runUpdate = (): void => {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }

    // ---- 1. READ ----
    const active = getActive();
    if (!active) {
      applyProgressWrite(0);
      return;
    }

    if (active === reader) {
      if (geometryDirty) {
        measureGeometry();
      }
      const scrollTop = reader.scrollTop;

      // ---- 2. COMPUTE ----
      const ratio = readerMax > 0 ? Math.min(1, Math.max(0, scrollTop / readerMax)) : 1;
      let nextTocId: string | null = null;
      if (headingOffsets.length > 0) {
        const idx = findActiveHeadingIndex(headingOffsets, scrollTop + 40);
        if (idx >= 0) {
          nextTocId = mountedIds[idx];
        }
      }
      const targetSidebarTop = tocMax > 0 ? ratio * tocMax : -1;

      // ---- 3. WRITE ----
      applyProgressWrite(ratio);
      applyActiveTocWrite(nextTocId);
      if (
        targetSidebarTop >= 0 &&
        Math.abs(targetSidebarTop - lastSidebarTop) >= 0.5
      ) {
        tocSidebar.scrollTop = targetSidebarTop;
        lastSidebarTop = targetSidebarTop;
      }
      return;
    }

    // 编辑视图（#raw-view）：文本增删会改变 scrollHeight，在 Read 阶段一次读取即可。
    const rawMax = rawView.scrollHeight - rawView.clientHeight;
    const rawRatio = rawMax > 0 ? rawView.scrollTop / rawMax : 1;
    applyProgressWrite(rawRatio);
  };

  const scheduleFrame = (): void => {
    if (rafId !== null) return;
    rafId = requestAnimationFrame(() => {
      rafId = null;
      runUpdate();
    });
  };

  const onResizeOrMutate = (): void => {
    geometryDirty = true;
    scheduleFrame();
  };

  // 容器级事件委托处理全部大纲点击跳转。
  const onTocClick = (e: MouseEvent): void => {
    const link = (e.target as HTMLElement | null)?.closest<HTMLAnchorElement>(
      "a[data-toc-id]"
    );
    if (!link || !tocNav.contains(link)) return;
    e.preventDefault();
    const id = link.dataset.tocId;
    if (!id) return;

    if (geometryDirty) {
      measureGeometry();
    }
    let target = headingElById.get(id);
    if (!target || !content.contains(target)) {
      onBeforeTocNavigate?.(id);
      measureGeometry();
      target = headingElById.get(id);
    }
    if (target && content.contains(target)) {
      target.scrollIntoView({ behavior: "smooth", block: "start" });
      applyActiveTocWrite(id);
    }
  };

  reader.addEventListener("scroll", scheduleFrame, { passive: true });
  rawView.addEventListener("scroll", scheduleFrame, { passive: true });
  window.addEventListener("resize", onResizeOrMutate);
  tocNav.addEventListener("click", onTocClick);

  let ro: ResizeObserver | null = null;
  if (typeof ResizeObserver !== "undefined") {
    ro = new ResizeObserver(onResizeOrMutate);
    ro.observe(content);
    ro.observe(reader);
    ro.observe(tocSidebar);
  }

  runUpdate();

  return {
    setToc(items) {
      tocItems = Array.from(items);
      activeTocId = null;
      lastSidebarTop = -1;
      if (tocItems.length === 0) {
        tocLiById = new Map();
        tocNav.textContent = "";
        tocSidebar.hidden = true;
      } else {
        tocLiById = renderToc(tocNav, tocItems);
        tocSidebar.hidden = !rawView.hidden;
      }
      geometryDirty = true;
      runUpdate();
    },

    clearToc() {
      tocItems = [];
      tocLiById = new Map();
      headingElById = new Map();
      mountedIds = [];
      headingOffsets = [];
      activeTocId = null;
      lastSidebarTop = -1;
      tocNav.textContent = "";
      tocSidebar.hidden = true;
      geometryDirty = true;
    },

    hideToc() {
      tocSidebar.hidden = true;
    },

    restoreToc(opts) {
      tocSidebar.hidden = tocItems.length === 0;
      geometryDirty = true;
      lastSidebarTop = -1;
      if (!opts?.skipRefresh) {
        runUpdate();
      }
    },

    refreshGeometry() {
      geometryDirty = true;
      runUpdate();
    },

    refresh() {
      runUpdate();
    },

    dispose() {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      reader.removeEventListener("scroll", scheduleFrame);
      rawView.removeEventListener("scroll", scheduleFrame);
      window.removeEventListener("resize", onResizeOrMutate);
      tocNav.removeEventListener("click", onTocClick);
      ro?.disconnect();
      ro = null;
    },
  };
}
