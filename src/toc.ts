/**
 * toc.ts — 大纲导航（TOC）数据结构与零逐项监听渲染。
 *
 * 标题元数据由 Worker 在 Markdown 解析阶段直接产出（无需遍历 DOM），
 * 渲染时使用 DocumentFragment 一次挂载，并返回 id -> <li> 索引表供统一滚动调度器 O(1) 更新。
 */

export interface TocItem {
  /** 标题文本。 */
  text: string;
  /** 标题级别（1~3）。 */
  level: number;
  /** 对应标题元素的 id。 */
  id: string;
}

/**
 * 从已渲染的 DOM 中提取标题（兜底/测试辅助）。
 */
export function extractToc(container: HTMLElement): TocItem[] {
  const items: TocItem[] = [];
  container.querySelectorAll<HTMLElement>("h1, h2, h3").forEach((el) => {
    if (!el.id) return;
    const level = Number(el.tagName[1]);
    items.push({
      text: el.textContent?.trim() ?? "",
      level,
      id: el.id,
    });
  });
  return items;
}

/**
 * 将大纲列表一次性渲染到侧栏容器，并返回 `id -> <li>` 映射表。
 * 点击事件由外层容器委托统一处理，避免为每个标题创建独立闭包监听器。
 */
export function renderToc(
  container: HTMLElement,
  items: ReadonlyArray<TocItem>
): Map<string, HTMLLIElement> {
  const liById = new Map<string, HTMLLIElement>();
  container.textContent = "";

  if (items.length === 0) {
    const empty = document.createElement("span");
    empty.className = "toc-empty";
    empty.textContent = "无标题";
    container.appendChild(empty);
    return liById;
  }

  const ul = document.createElement("ul");
  ul.className = "toc-list";

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const li = document.createElement("li");
    li.className = `toc-item toc-level-${item.level}`;
    li.dataset.tocId = item.id;

    const a = document.createElement("a");
    a.href = `#${item.id}`;
    a.dataset.tocId = item.id;
    a.textContent = item.text;

    li.appendChild(a);
    ul.appendChild(li);
    liById.set(item.id, li);
  }

  container.appendChild(ul);
  return liById;
}
