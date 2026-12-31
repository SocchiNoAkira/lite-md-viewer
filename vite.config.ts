import { defineConfig, type Plugin } from "vite";

/**
 * 剔除 katex.min.css 中的 .woff 与 .ttf 回退字体声明，仅保留 .woff2。
 * WebView2 (Chromium) 与 macOS WKWebView (Safari 10+ / macOS 10.12+) 均原生支持 .woff2，
 * 可直接省去 40 个永远不会被加载的字体文件（~600 KB Brotli）。
 */
function katexWoff2OnlyPlugin(): Plugin {
  const katexCssRe = /katex(?:\.min)?\.css(?:$|\?)/;
  const legacyFontSrcRe = /,\s*url\([^)]+\.(?:woff|ttf)\)\s*format\([^)]+\)/g;

  return {
    name: "katex-woff2-only",
    enforce: "pre",
    transform(code, id) {
      if (!katexCssRe.test(id)) return null;
      const next = code.replace(legacyFontSrcRe, "");
      if (next === code) return null;
      return { code: next, map: null };
    },
  };
}

const isWindowsBuild =
  process.env.TAURI_ENV_PLATFORM === "windows" ||
  (!process.env.TAURI_ENV_PLATFORM && process.platform === "win32");

// Vite config tuned for Tauri 2.0.
// Ref: https://v2.tauri.app/start/frontend/vite/
export default defineConfig({
  plugins: [katexWoff2OnlyPlugin()],
  resolve: {
    // 统一直接依赖 katex@0.19.x 与 mermaid 内嵌的旧版 katex，避免打入两份 KaTeX。
    dedupe: ["katex"],
  },
  // Prevent Vite from clearing the terminal (Tauri prints its own logs).
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      // Don't watch the Rust backend directory.
      ignored: ["**/src-tauri/**"],
    },
  },
  envPrefix: ["VITE_", "TAURI_"],
  worker: {
    format: "es",
  },
  build: {
    target: isWindowsBuild ? "chrome105" : "safari13",
    minify: !process.env.TAURI_ENV_DEBUG ? "esbuild" : false,
    sourcemap: !!process.env.TAURI_ENV_DEBUG,
  },
});
