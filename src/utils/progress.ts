/**
 * progress.ts — 顶栏下方的阅读进度条。
 *
 * 进度 = 已滚动距离 / 可滚动总距离，用 transform: scaleX 驱动（不触发布局），
 * 滚动事件经 requestAnimationFrame 节流。内容不足一屏时视为已读完（满格）。
 */

export interface ReadingProgressOptions {
  /** 进度条填充元素（#reading-progress-bar）。 */
  bar: HTMLElement;
  /** 可能产生滚动的容器（阅读区 / 原文编辑区）。 */
  scrollers: HTMLElement[];
  /** 返回当前生效的滚动容器；未打开文件时返回 null。 */
  getActive: () => HTMLElement | null;
  /** 尺寸变化后需要重算的元素（渲染内容、图片/公式异步加载完成）。 */
  observe?: HTMLElement[];
}

export interface ReadingProgress {
  /** 立即重算一次（渲染完成、切换视图后调用）。 */
  refresh: () => void;
}

/**
 * 绑定阅读进度条。
 *
 * @returns 控制器，refresh() 用于内容高度变化后手动重算。
 */
export function setupReadingProgress(
  options: ReadingProgressOptions
): ReadingProgress {
  const { bar, scrollers, getActive, observe = [] } = options;
  let ticking = false;
  let lastRatio = -1;

  const setRatio = (ratio: number): void => {
    const clamped = Math.min(1, Math.max(0, ratio));
    // 变化过小不写样式，省掉无意义的合成层更新。
    if (Math.abs(clamped - lastRatio) < 0.001) return;
    lastRatio = clamped;
    bar.style.transform = `scaleX(${clamped.toFixed(4)})`;
    bar.parentElement?.setAttribute(
      "aria-valuenow",
      String(Math.round(clamped * 100))
    );
  };

  const update = (): void => {
    ticking = false;
    const el = getActive();
    if (!el) {
      setRatio(0);
      return;
    }
    const max = el.scrollHeight - el.clientHeight;
    setRatio(max > 0 ? el.scrollTop / max : 1);
  };

  const schedule = (): void => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(update);
  };

  for (const el of scrollers) {
    el.addEventListener("scroll", schedule, { passive: true });
  }
  window.addEventListener("resize", schedule);

  if (typeof ResizeObserver !== "undefined" && observe.length > 0) {
    const ro = new ResizeObserver(schedule);
    for (const el of observe) ro.observe(el);
  }

  update();
  return { refresh: update };
}
