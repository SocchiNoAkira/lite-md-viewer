/**
 * large-file.ts — 大文档渲染与交互阈值常量。
 */

/** 单个代码块超过此字符数时跳过语法高亮（避免极端单块卡死）。 */
export const MAX_CODE_HIGHLIGHT_CHARS = 200_000;

/** 超过此字符数的文档在 Worker 解析后按顶层块分片，主线程渐进挂载。 */
export const CHUNK_THRESHOLD_CHARS = 150_000;

/** 超过此字节数的文档触发大文件级防抖（与 Rust watcher 保持一致）。 */
export const LARGE_FILE_BYTES = 300_000;

/** 编辑区删除/替换非空选区时触发防抖空白检测的阈值。 */
export const EDITOR_DEBOUNCE_CHARS = 50_000;
