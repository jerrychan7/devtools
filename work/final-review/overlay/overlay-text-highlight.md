# overlay-text-highlight

- 目标：节点高亮（`Overlay.highlightNode`、检查模式悬停、`highlightFrame`）与 `highlightRect`/`highlightQuad` 由 Chrome 的 inspector_overlay 代码绘制，与 Chrome 一致：盒的着色、元素信息标签、文本节点、变换下的四边形
- 验收：`domains/overlay/overlay-highlight.conformance.test.ts`：高亮数据对照 `Overlay.getHighlightObjectForTest`，截图对照 Chrome（DevTools 默认配色、无 padding/margin 的满屏元素、旋转祖先下的文本节点、详细标签、selector、highlightRect/Quad）
- 状态：待最终审查
- 负责会话：overlay-text-highlight
- 基准版本：Chrome 159.0.8154.13
- 开始：2026-12-21　最后更新：2026-12-21

## 复现与截图

截图不入库，只记生成步骤。

- 测试页：`<div style="width:60px;transform:rotate(20deg)"><span>text that wraps</span></div>`，对文本子节点发 `Overlay.highlightNode`
- Chrome 与我们：两边各截图比较高亮区域

## 差异

review-geometry-grid-flex 卡处理 G1 时发现（2026-12-01）。

### 悬停元素时高亮近乎不透明（用户报告）
- Chrome：inspector_overlay 的 drawHighlight 按 content→padding→border→margin 逐层填充，外层挖掉内层（destination-out），各区只显示自己的颜色。
- 我们：原 Highlighter 叠四个整矩形，DevTools 默认半透明色叠成近乎不透明。
- 处理：已修。悬停高亮改由 Chrome 的 inspector_overlay 代码绘制，数据按 inspector_highlight.cc 构建（`highlights/node.ts`）。
- 决定：走 Chrome 代码，与 grid/flex 同一条路。

### 悬停文本节点时高亮哪里
- Chrome（159 实测）：高亮文本的行盒四边形，标签为 `#text`，尺寸按 LayoutUnit。
- 我们：原来改高亮父元素；现与 Chrome 一致，旋转祖先下的文本也落在画出的位置。
- 处理：已修，截图测试覆盖。
- 决定：照 Chrome。

### 元素信息标签、可访问性、对比度
- 处理：已修，elementInfo 对照 `getHighlightObjectForTest` 逐字段一致。
- JS 做不到的：Shift 选事件目标、布局对象名只能推断、非 sRGB 颜色夹取，写入 limitations。

### 剩余差异
- `shape-outside` 的形状高亮：进 roadmap。
- 只有文本子节点的 `content-visibility:auto`、闭合 `<details>` 内容的锁定判断，注释节点带 selector、非活动文档报错、伪元素 elementInfo：影响小，未做，记此备查。

## 进度

- 下一步：最终审查
- 卡住：无
- 已完成：悬停/文本/rect/quad 高亮改走 Chrome 代码，截图与数据对照测试通过，多角度审核返工完成
