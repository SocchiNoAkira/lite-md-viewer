/**
 * copy-code.ts — 代码块一键复制（容器级事件委托 + 零回流 textContent）。
 */

/** 将文本写入剪贴板（优先用现代 Clipboard API，失败降级 execCommand）。 */
export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // 降级方案：textarea + execCommand
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

const resetTimers = new WeakMap<HTMLButtonElement, number>();

/**
 * 在容器上绑定单次事件委托处理所有代码块复制按钮：
 * - O(1) 绑定，不再遍历每个 <pre> 挂载监听器；
 * - 读取 code.textContent 避免触发同步回流，同时完整保留原始换行；
 * - 连点复制按钮时重置定时器，避免文案被覆盖成「已复制 ✓」。
 */
export function setupCopyDelegation(container: HTMLElement): () => void {
  const onClick = (e: MouseEvent): void => {
    const target = e.target as HTMLElement | null;
    const btn = target?.closest<HTMLButtonElement>(".copy-btn");
    if (!btn || !container.contains(btn)) return;

    const pre = btn.closest<HTMLElement>("pre");
    const code = pre?.querySelector<HTMLElement>("code");
    if (!code) return;

    const text = code.textContent ?? "";
    void copyToClipboard(text).then((ok) => {
      if (!ok) return;
      const prevTimer = resetTimers.get(btn);
      if (prevTimer !== undefined) {
        window.clearTimeout(prevTimer);
      }
      btn.textContent = "已复制 ✓";
      const timer = window.setTimeout(() => {
        btn.textContent = "复制";
        resetTimers.delete(btn);
      }, 1500);
      resetTimers.set(btn, timer);
    });
  };

  container.addEventListener("click", onClick);
  return () => {
    container.removeEventListener("click", onClick);
  };
}
