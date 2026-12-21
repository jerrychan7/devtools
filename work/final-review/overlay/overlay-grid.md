# overlay-grid

- 目标：grid 常驻叠加层（Overlay.setShowGridOverlays）与悬停高亮（highlightNode / setInspectMode 的 gridHighlightConfig）的绘制与 Chrome 一致
- 验收：`domains/overlay/overlay-grid.conformance.test.ts` 全绿（本卡建）：测试页全部 grid（现 41 个）的数据对 `Overlay.getGridHighlightObjectsForTest`（含标签、区域），标签与区域截图对 Chrome，config 回传规则，highlightNode 的 grid 截图对 Chrome；`overlay-drawing.conformance.test.ts` 仍管绘制层本身
- 状态：待最终审查
- 负责会话：overlay-grid（local 会话，worktree overlay-grid-ab6456）
- 基准版本：159.0.8154.13（前端 REVISION 3d48567）
- 开始：2026-11-30　最后更新：2026-11-30

## 复现与截图

截图不入库。测试页就是 `overlay-grid.conformance.test.ts` 的 `PAGE`（视口 1000×1800，上下两半各一组情形）；对照数据与截图都由该测试生成。手动看：`pnpm dev` 加 `pnpm playground`，在 Elements 面板点 grid 徽章，Layout 窗格开各项标签。

实测与读码基准：无头 Chrome for Testing 159.0.8154.13；Blink 源码 `refs/tags/159.0.8154.13` 的 `third_party/blink/renderer/core/inspector/inspector_highlight.cc`（`BuildGridInfoForGrid` 1778 起及其 helper 680–1250、1514–1605）、`inspector_overlay_agent.cc`（`ToGridHighlightConfig` 1955–2010）、`core/layout/grid/layout_grid.cc`（`GridGap` 含内容分布，`GridItemOffset` 恒 0，204–300）。

## 差异

全部已实测、已处理。实现：`highlights/grid.ts` 逐函数移植 `BuildGridInfoForGrid`（含 Blink 的怪行为），`highlights/grid-layout.ts` 从页面算出 Blink 布局给的输入；声明值经新的 `Context.declaredValue`（CSS 域的级联）。

### gridHighlightConfig 的读法与回传
- Chrome：实测加读码（`ToGridHighlightConfig`、`BuildGridHighlightConfigInfo`）：弃用的 `cellBorderColor`/`cellBorderDash` 只在行、列两项都没给时代替两者；透明黑（含未给）的颜色不回传；alpha 为 1 写 `rgb()`。线号、线名、区域、轨道尺寸的数据只在对应开关打开时给。
- 我们：同 Chrome（`configInfo()`）。
- 处理：已按推荐
- 决定：照 Chrome（可逆低成本）

### 线号标签（showPositiveLineNumbers、showNegativeLineNumbers）
- Chrome：实测：正线号从显式网格起点（跳过前导隐式轨道）到最后一条线，点在 gap（含内容分布）中点、首末两条在轨道边；负线号从第一条线到显式网格终点。RTL 列线号加 rtl_offset。
- 我们：同 Chrome；显式网格大小从计算值的模板（`repeat()` 展开、auto-fill/auto-fit 按规范计数，尺寸不定时按 min 尺寸）与 `grid-template-areas` 求，前导隐式轨道由项目的放置（负线号、命名线、向前 span）求。
- 处理：已拍板
- 决定：路线 B（用户 2026-11-30），已做

### 线名标签（showLineNames）
- Chrome：实测：显式线名之后接区域隐含的 `*-start`/`*-end`；下标按显式网格起点计却直接当第一条线用（有前导隐式轨道时错位）；auto repeat 里的名字不给，其后的名字按 repeat 只算一次定位；RTL 下不加 rtl_offset。同一条线的多个名字按 Blink 哈希表顺序。
- 我们：除同一线上多个名字的顺序外同 Chrome（怪行为照抄）。顺序要复刻 WTF HashMap 与字符串哈希，成本高且随 Chromium 变，记 roadmap「Remaining gaps of the persistent overlays」。
- 处理：随「线号标签」
- 决定：顺序推迟（roadmap）

### 轨道尺寸标签（showTrackSizes）
- Chrome：实测：`authoredSize` 取级联值（`2em` 不解析，`var()` 时没有），`repeat()` 展开，按轨道下标对齐（前导隐式轨道时错位，子网格只有第一条是 `subgrid`）；`computedSize` 为轨道宽，auto-fit 折叠的轨道为负。
- 我们：同 Chrome。声明值来自 CSS 域的级联；读不到规则的跨源样式表（无 CORS）只有计算值，已记 limitations「Layout overlays」。
- 处理：随「线号标签」
- 决定：照 Chrome；读不到的记 limitations

### 区域名（showAreaNames、areaBorderColor）
- Chrome：实测：每个命名区域一条路径，从起始线到终止线、减去终止侧的 gap（终止线是最后一条时不减）；只在 `showAreaNames` 时给。
- 我们：同 Chrome。
- 处理：随「线号标签」
- 决定：照 Chrome

### 间隙斜线、延长线、边框范围与像素对齐
- Chrome：实测：由包画；gap 为 0 时也给 gap 矩形；没有 gap 的轨道只画起始线（末条另画终止线）。
- 我们：同 Chrome（之前每条轨道两边都画，已改）。
- 处理：已按推荐
- 决定：照 Chrome

### 对齐后的轨道偏移（align/justify-content）
- Chrome：实测：`justify-content: center` 等的起点偏移进位置，`space-*` 的分配量并入 gutter（`GridGap`），线号落在加宽后的间隙中点。
- 我们：同 Chrome（`distribute()`，含 safe 与 space-* 的回退；`right` 在 LTR 为终点、RTL 仍在起点，实测）。
- 处理：已按推荐
- 决定：照 Chrome

### 从右到左布局（RTL）
- Chrome：实测：列按逻辑位置镜像，rtl_offset = 边框盒行内尺寸 − 末位置 − 行内终止侧的边框与内边距（非对称内边距、对齐偏移下的结果照此公式）。
- 我们：同 Chrome（直接移植公式）。
- 处理：已按推荐
- 决定：照 Chrome

### 竖排书写模式（vertical-rl、vertical-lr、sideways-*）
- Chrome：实测：Blink 把逻辑坐标（行内、块向）直接当 x、y 给，包按 `writingMode` 旋转；`vertical-lr` 另给 `writingModeRoot`（内容盒左上角）。
- 我们：同 Chrome（各逻辑边按书写模式与方向取边框、内边距）。
- 处理：已按推荐
- 决定：照 Chrome

### 变换与缩放
- Chrome：实测：坐标经元素变换映射到视口。
- 我们：同 Chrome（`borderBoxToTop`），旋转加缩放、`zoom: 1.5` 都在对照里。
- 处理：已按推荐
- 决定：照 Chrome

### subgrid
- Chrome：实测：只画子网格自己的线，轨道取父网格所跨的轨道；子网格自设 gap 时父 gutter 多出的部分平分给两侧轨道；边缘轨道减去子网格该侧的 margin、border、padding；嵌套子网格同理。
- 我们：同 Chrome（`subgridAxis()`）。正交书写模式的子网格未实测。
- 处理：已按推荐
- 决定：照 Chrome

### 自身滚动的 grid 容器
- Chrome：实测：线不随容器自己的滚动移动，也不裁到容器内。
- 我们：同 Chrome（原本如此）；滚动条从内容盒扣除，对齐按扣除后的尺寸算。
- 处理：已按推荐
- 决定：照 Chrome

### 读 computed style 的边角情形（百分比或 calc() 的 gap、没有盒子的 grid）
- Chrome：实测：百分比、`calc()` 的 gap 按内容盒尺寸解析。
- 我们：同 Chrome（Typed OM 算 `calc()`）；没有盒子的 grid 不画，同前。
- 处理：已按推荐
- 决定：照 Chrome

### 顶层元素里的 grid（模态 dialog、popover、全屏）
- 处理：已拍板（另开 overlay-top-layer）
- 决定：另开卡片 overlay-top-layer（用户 2026-11-30）；本卡不再处理。本卡新加的悬停 grid 绘制层已写进那张卡

### 悬停高亮里的 grid（Overlay.highlightNode 的 gridHighlightConfig）
- Chrome：实测加读码（`InspectorHighlight` 2429–2435、`tool_highlight.ts:189-195`）：节点是 grid 容器且配置有 `cssGridColor`（优先，作虚线行列线）或 `gridHighlightConfig` 时，在盒子之上画网格。
- 我们：同 Chrome：Highlighter 把元素和配置交给第二个绘制层（在顶层（top layer）里按层级排在高亮层之上：`RANK.highlightDrawing`，`core/top-layer.ts`）。并入的沙箱 iframe 里的节点不画网格，归 overlay-merged-frames 卡（已写进），roadmap 已记。悬停的 flex 归 overlay-flex 卡（已写进做法）。
- 处理：已拍板（并入本卡）
- 决定：并入本卡（用户 2026-11-30），已做

## 进度

- 审查返工（2026-12-01，review-geometry-grid-flex 卡，8dc7c705）：滚动/zoom/变换的父网格与经 `display: contents` 的子网格、左侧滚动槽、替换元素/SVG/progress/select 不算 grid（fieldset 只有常驻层算）、`var()` 简写的声明尺寸、声明值缓存每秒重读（Firefox 的模板也走缓存）、`cssGridColor` 缺 alpha。
- 遗留（原来就有，2026-12-01 实测）：`writing-mode: vertical-rl` 的显示滚动条的 grid 滚动容器，行内轴（列）位置比 Chrome 少 15px（一条滚动条宽）；未查明 Blink 在竖排下怎么扣横向滚动条。

- 下一步：用户最终审查；主会话 cherry-pick 合入 dev/0.6.0
- 卡住：无
- 已完成（2026-11-30）：多角度审查（正确性、生命周期与性能、文档与提交）两轮，返工后复审无问题；实测 33 种 grid 与 Blink 源码对照；`grid.ts` 移植、`grid-layout.ts` 布局输入、`Context.declaredValue`；悬停 grid；子网格边缘；性能收口；CHANGELOG、limitations、roadmap；overlay-flex、overlay-merged-frames、overlay-top-layer 卡已更新
