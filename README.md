# MD Viewer

轻量级跨平台 Markdown 预览器，基于 [Tauri 2](https://tauri.app/) + Vanilla TypeScript + Vite。

## 功能

- **打开**：文件关联双击 / 打开对话框 / 拖入窗口 / 命令行参数
- **渲染**：GFM、代码高亮 + 一键复制、KaTeX 公式、Mermaid 图表、DOMPurify XSS 消毒
- **阅读**：TOC 大纲导航、暗/亮主题、字号缩放、全屏
- **编辑**：启动即进入空白草稿编辑页，可直接输入 Markdown，点「预览」渲染，可保存为新 `.md` 文件或按渲染结果导出 HTML；已打开文件切到原文视图即变成编辑器，改完切回预览即时查看渲染效果，`Ctrl/Cmd+S` 存回原文件
- **实用**：文件监听（外部修改自动刷新）、最近文件、导出 HTML
- **液态玻璃界面**：中性悬浮玻璃工具栏、TOC 面板与文档纸卡片，带单色高光边、内辉光与模糊；原生背景层 macOS 用 NSGlassEffectView（macOS 26+，旧系统降级 vibrancy），Windows 用 Acrylic（Win11 DWM 原生 / Win10 SWCA，失败降级 Mica）；macOS 另支持 Overlay 无边框标题栏（红绿灯与工具栏垂直对齐、拖动工具栏空白处可移动窗口）

**明确不做**：文件树、云同步、插件系统、多标签页、实时双栏预览。

## 技术栈

| 层 | 选型 |
|---|---|
| 应用框架 | Tauri 2（Rust 后端 + 系统 WebView） |
| 前端 | Vanilla TypeScript + Vite 6（无 UI 框架） |
| Markdown | markdown-it 14 + markdown-it-emoji + 内置 O(T)/O(N) 锚点与任务列表插件（Web Worker 解析） |
| 安全 | DOMPurify 3（按需加载，DocumentFragment 直挂） |
| 代码高亮 | highlight.js 11（Worker 内 29 门语言按需动态加载） |
| 图表 / 公式 | Mermaid + KaTeX（懒加载，不进首屏；KaTeX 仅保留 woff2 并去重） |
| macOS / Windows 玻璃效果 | window-vibrancy 0.8（NSGlassEffectView / vibrancy / Acrylic / Mica） |

## 环境要求

- **Node.js** ≥ 20（建议 22+）
- **Rust** stable（[rustup.rs](https://rustup.rs/)）
- **macOS**：Xcode Command Line Tools（`xcode-select --install`）
- **Windows**：Visual Studio 2022「使用 C++ 的桌面开发」工作负载 + WebView2（Win11 自带，Win10 需装）

## 构建与部署

```bash
npm install           # 安装前端依赖
npm run tauri dev     # 开发模式（前端热更新，Rust 自动重编译）
npm run tauri build   # 打包发布版
```

产物在 `src-tauri/target/release/bundle/`：

| 平台 | 分发文件 | 说明 |
|---|---|---|
| macOS | `dmg/MD Viewer_0.1.0_*.dmg` | 镜像内含 `macos/MD Viewer.app`；Apple Silicon 出 aarch64，Intel 出 x64 |
| Windows | `nsis/MD Viewer_0.1.0_x64-setup.exe` | NSIS 安装包，免管理员，自动注册 `.md` 文件关联 |

注意事项：

- macOS 产物必须在 macOS 上构建，Windows 构建不出 mac 产物；平台专属代码与依赖已按目标平台条件隔离，互不影响
- macOS 未签名：首次打开需右键 →「打开」绕过 Gatekeeper；正式对外分发需 Apple Developer 证书签名 + 公证
- macOS 液态玻璃使用了 `macOSPrivateApi`，**不能上架 Mac App Store**，只能独立分发

CI：`.github/workflows/build.yml` 在推送 `v*` tag 或手动触发时自动构建 Windows 安装包并创建 draft Release。

## 使用

1. 启动后默认是一张空白草稿，可直接输入 Markdown：点「预览」查看渲染结果，点「保存」存为新 `.md` 文件（默认名 `未命名.md`，保存后转为已打开文件并加入最近文件），点「导出 HTML」导出渲染后的自包含 HTML（默认名 `未命名.html`）
2. 双击 `.md` 文件（安装包已注册关联），或用「打开文件」对话框、拖入窗口；命令行传入文件路径可直接打开（`md-viewer.exe path/to/file.md`）
3. 编辑：点击「编辑」进入可编辑的原文视图，改完点「预览」查看渲染结果；`Ctrl/Cmd+S` 保存到原文件，`Ctrl/Cmd+Shift+S` 另存为；编辑区 `Tab` 插入两空格缩进
4. 未保存时窗口标题带 `●` 标记；此时若文件被外部程序改动，编辑内容不会被覆盖（工具栏路径后提示「外部已修改」），保存会覆盖外部版本；草稿有未保存内容时打开其他文件会先确认
5. 快捷键：`Ctrl/Cmd+O` 打开、`Ctrl/Cmd+S` 保存、`Ctrl/Cmd+=` / `Ctrl/Cmd+-` 字号缩放、`Ctrl/Cmd+0` 重置字号、`F11` 全屏
6. macOS 额外交互：拖动顶部工具栏空白处移动窗口，双击最大化

## 项目结构

```
md-viewer/
├── src/                        # 前端（TypeScript）
│   ├── main.ts                 # 入口（工具栏 / 打开 / 零拷贝编辑 / 监听 / 导出）
│   ├── document-state.ts       # 文档状态推导纯函数（标题 / 按钮 / 默认文件名）
│   ├── renderer.ts             # 主线程渲染协调器（Worker 调度 / 渐进挂载 / 视口渲染 / 降级）
│   ├── render-worker.ts        # 独立 ES Module Worker（Markdown 解析 / 分片 / 异步高亮）
│   ├── markdown-plugins.ts     # 内置 O(T) 标题锚点与 O(N) 任务列表插件
│   ├── highlight.ts            # 代码高亮（29 门语言动态拆包 + subLanguage 依赖表）
│   ├── theme.ts                # 暗/亮主题
│   ├── toc.ts                  # TOC 大纲渲染（容器委托，无逐项监听）
│   ├── export.ts               # 自包含 HTML 导出（按需加载）
│   ├── tauri.ts                # Tauri 后端封装（二进制 IPC / 竞态安全监听 / 拖放）
│   ├── styles/                 # 样式（按平台保留 macOS 玻璃模糊 / 离屏跳过排版）
│   └── utils/                  # 复制委托 / 统一滚动调度 / 懒加载 / LRU 缓存 / 大文件阈值
├── src-tauri/                  # Rust 后端
│   ├── src/                    # lib / commands / watcher / open_file / macos / windows
│   ├── tauri.conf.json         # 主配置（跨平台）
│   ├── tauri.macos.conf.json   # macOS 专属（液态玻璃 / Overlay 标题栏 / 红绿灯定位）
│   ├── capabilities/           # 权限配置（核心 + 对话框 + 窗口拖动）
│   └── icons/                  # 图标（macOS icns / Windows ico + logos）
└── .github/workflows/          # CI（Windows 自动构建 + Release）
```

## 已知限制

- 文件内全文搜索尚未实现（其余计划功能均已完成）
- `window-vibrancy` 在 macOS 27 打包版存在已知崩溃风险（官方 issue #229），分发前需真机充分测试；若遇崩溃可禁用液态玻璃、降级为 vibrancy

## 许可证

[MIT](LICENSE)
