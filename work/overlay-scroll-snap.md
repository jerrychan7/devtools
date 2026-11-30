# overlay-scroll-snap

- 目标：scroll-snap 常驻叠加层（`setShowScrollSnapOverlays`）与 Chrome 一致
- 验收：新建 `overlay-scroll-snap.conformance.test.ts` 全绿
- 负责会话：<未领取>
- 基准版本：<开工时填>
- 开始：<未开始>　最后更新：2026-11-30

由 overlay-others 拆出（用户 2026-11-30）。测试页、截图办法与协议字段对照见 overlay-others 卡（拆分时共用，开工时把本卡相关的抄过来）。绘制采用路线 B（用户 2026-11-30）：由 overlay-drawing 卡把 Chrome 的 inspector_overlay 包接进页面，本卡只算几何数据交给它画；绘制类改动等 overlay-drawing 完成再做。

路径缩写：`agent/` = `packages/devtools-anywhere/src/cdp-agent/`，`overlay/` = `agent/domains/overlay/`，`support/` = `packages/devtools-anywhere/test-support/`；`fe/` = `devtools-frontend.ignore/devtools-frontend/front_end/`，`io/` = `devtools-frontend.ignore/devtools-frontend/inspector_overlay/`（Chrome 叠加层页面的绘制 JS，随 Chrome 发布；路径和盒子由 Blink 的 C++ 算好传给它），`pdl/` = `devtools-frontend.ignore/devtools-frontend/third_party/blink/public/devtools_protocol/domains/`。后三者在本地前端 checkout 里，行号以 `REVISION` 3d48567555b6 为准。

## 差异

### scroll-snap：margin 填充、snap area 描边与 snapport 线型
- Chrome：<待实测>。源码 `io/highlight_scroll_snap.ts`：先用 `scrollPaddingColor` 填 padding box，再以 destination-out 擦掉 snapport（104-115 行）；每个 snap area 用 `scrollMarginColor` 填 `path`、按 `snapAreaBorder` 描 `path`，再擦掉 `borderBox`（117-135 行），所以 margin 色只剩 border box 外的一圈；snapport 描边不传线型，总是实线（152-157 行）；这几处描边线宽 2（`io/highlight_common.ts:276-298`）。destination-out 会连同先画在同一画布上的其他叠加层一起擦掉。`io/debug/tool_persistent_scroll_snap.html:32` 的样例数据里 `path` 比 `borderBox` 四边各大 25px（即 border box 加 scroll-margin）；三条路径实际怎么算由 C++ 决定，待对照源码
- 我们：margin 色铺满整个「border box + scroll-margin」，不挖空（`overlay/tools.ts:170-176`）；`snapAreaBorder` 描在 border box 上（177 行）；snapport 照 `pattern` 画虚线（165 行）；scroll-padding 用两段反向子路径挖空（158-164 行），只挖自己
- 用户可感知：入口是 Elements 面板的 scroll-snap 徽章，前端给 Margin 色的 `scrollMarginColor`、虚线的 `snapAreaBorder`（`fe/core/sdk/OverlayPersistentHighlighter.ts:125-136`）；我们每个 snap 子项整块盖着 margin 色，虚线贴着子项。与 Chrome 的差别 <待实测>
- 能否做、成本：能，小（估计 10–20 行）：margin 区挖掉 border box，描边移到外框，snapport 固定实线
- 做错的代价：低
- 推荐：做，理由：徽章入口常用，改动小
- 处理：<待定>
- 决定：

### scroll-snap：对齐点
- Chrome：<待实测>。源码：`io/highlight_scroll_snap.ts:25-102, 137-150`：每个 snap area 按 `alignInline`、`alignBlock`（start、center、end）在边的中点或中心画一个蓝点（外圈半径 6、描 5px 白边，内圈半径 4、填 #4585f6；落在边上的画半圆）；对齐值由 C++ 传来
- 我们：不画（`overlay/tools.ts:145-179` 没有这部分）
- 用户可感知：<待实测>
- 能否做、成本：能，小（估计 30–50 行）：读 `scroll-snap-align` 的计算值（一值，或 block、inline 两值）
- 做错的代价：低
- 推荐：做
- 处理：<待定>
- 决定：

### scroll-snap：snapport 与 snap area 的取法
- Chrome：<待实测>。snapport 扣不扣滚动条、哪些后代算 snap area、百分比的 scroll-padding 怎么算，由 C++ 决定，待对照源码；`io/debug/tool_persistent_scroll_snap.html:32` 的样例里有 snap area 画在 snapport 之外（滚出可视区的子项也画）。另要测：对非 snap 容器画不画
- 我们：
  - snapport = padding box 减 scroll-padding（`overlay/tools.ts:151-157`）；padding box 是 border box 减边框（`agent/domains/dom/dom.ts:157-178`），滚动条占的地方算在里面
  - scroll-padding 只用 `parseFloat` 读（`overlay/tools.ts:27`），百分比当成 px
  - snap area 取 `el.querySelectorAll('*')` 中 `scroll-snap-align` 不为 none 的（166-168 行）：嵌套滚动容器自己的子项也算进来，shadow root 里的不算，`display: none` 的也画（盒为 0，带 scroll-margin 时在左上角画一小块）
  - 常驻层每帧重画（355 行），即每帧对容器的所有后代取一次计算样式，大容器上开销明显
- 用户可感知：<待实测>
- 能否做、成本：能（估计 30–60 行）：只收最近滚动容器是本元素的后代，穿透 shadow root，百分比按容器尺寸换算，扣掉滚动条；后代列表缓存起来
- 做错的代价：低
- 推荐：做
- 处理：<待定>
- 决定：


## 进度

- 下一步：实测本卡各条，写成会失败的对照测试
- 卡住：无
- 绘制层已就绪（overlay-drawing 完成，2026-11-30）：在 `domains/overlay/highlights/` 下加本工具的数据文件，产出 Blink 格式的数据（实测 Chrome 的 `Overlay.getHighlightObjectForTest` 等取样），在 `tools.ts` 的 `draw()` 里作为 `DrawCall`（`['drawXxxHighlight', data]`，方法名见 `inspector_overlay/tool_persistent.ts`）交给 `OverlayDrawing`；grid、flex 是样例。迁过去后本工具就不再走 SVG 层；SVG 层的 `svg.innerHTML` 在要求 Trusted Types 的页面上被拦（实测），迁移顺带解决。
- 已完成：无
