/**
 * export.ts — 导出自包含单文件 HTML。
 *
 * - 修复原非 100% 字号导出为无效 CSS `font-size: 1.2;` 的缺陷（现改为 `${fontSize}%`）；
 * - 导出样式表改为 Promise.all 并行拉取，并按当前 <link> 集合缓存（动态加载 KaTeX CSS 后自动更新）；
 * - 导出 HTML 中显式将 content-visibility 设为 visible，确保离线浏览器打开与打印完整呈现。
 */

let cachedLinkKey = "";
let cachedLinkCss = "";

/** 收集应用样式（<style> 内联 + 并行拉取 <link rel="stylesheet"> 并按链接集合缓存）。 */
async function collectStyles(): Promise<string> {
  const inlineChunks: string[] = [];

  document.querySelectorAll("style").forEach((s) => {
    if (s.textContent) inlineChunks.push(s.textContent);
  });

  const links = Array.from(
    document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')
  );
  const hrefs = links.map((l) => l.href);
  const linkKey = hrefs.join("\0");

  if (hrefs.length > 0) {
    if (linkKey !== cachedLinkKey) {
      const fetched = await Promise.all(
        hrefs.map(async (href) => {
          try {
            const resp = await fetch(href);
            return resp.ok ? await resp.text() : "";
          } catch (err) {
            console.warn("无法获取样式表:", href, err);
            return "";
          }
        })
      );
      cachedLinkCss = fetched.filter(Boolean).join("\n\n");
      cachedLinkKey = linkKey;
    }
    if (cachedLinkCss) {
      inlineChunks.push(cachedLinkCss);
    }
  }

  return inlineChunks.join("\n\n");
}

/** 当前主题（导出时保留）。 */
function currentTheme(): string {
  return document.documentElement.dataset.theme ?? "light";
}

/**
 * 生成自包含 HTML 字符串。
 *
 * @param title    页面标题
 * @param fontSize 当前字号百分比（80~160，默认 100）
 * @param bodyHtml 已完成全部异步渲染的纯净正文 HTML（缺省读取 #content）
 */
export async function buildExportHtml(
  title: string,
  fontSize = 100,
  bodyHtml?: string
): Promise<string> {
  const css = await collectStyles();
  const body =
    bodyHtml !== undefined
      ? bodyHtml
      : (document.getElementById("content")?.innerHTML ?? "");
  const theme = currentTheme();
  const safeFontSize =
    Number.isFinite(fontSize) && fontSize >= 80 && fontSize <= 160
      ? Math.round(fontSize)
      : 100;

  return `<!doctype html>
<html lang="zh-CN" data-theme="${theme}">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escapeHtml(title)}</title>
<style>
${css}
/* 导出时固定字号并关闭离屏跳过，保证任意浏览器与打印完整显示 */
.markdown-body { font-size: ${safeFontSize}%; }
.markdown-body pre.code-block,
.markdown-body .table-wrap,
.markdown-body .math-block,
.markdown-body pre.mermaid-rendered { content-visibility: visible; }
</style>
</head>
<body>
<div id="app">
  <main id="reader" style="padding: 32px 24px 64px;">
    <article id="content" class="markdown-body" style="max-width: 82ch; margin: 0 auto;">${body}</article>
  </main>
</div>
</body>
</html>`;
}

/** 触发浏览器下载文件。 */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
