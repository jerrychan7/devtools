# overlay-container-query

- 目标：容器查询常驻叠加层（`setShowContainerQueryOverlays`，含标出被查询的后代、`DOM.getQueryingDescendantsForContainer`）以及悬停高亮（`highlightNode`）里的容器框与 Chrome 一致；绘制走路线 B，层级按 `core/top-layer.ts` 的 RANK
- 验收：新建 `overlay/overlay-container-query.conformance.test.ts` 全绿
- 状态：待最终审查
- 负责会话：overlay-container-query（local 会话，worktree overlay-container-query-3d4a7f）
- 基准版本：159.0.8154.13（前端 REVISION 3d48567）
- 开始：2026-11-30　最后更新：2026-11-30

由 overlay-others 拆出（用户 2026-11-30）。测试页、截图办法与协议字段对照由 overlay-others 卡抄来（见下）。绘制采用路线 B（用户 2026-11-30）：由 overlay-drawing 卡把 Chrome 的 inspector_overlay 包接进页面，本卡只算几何数据交给它画；绘制类改动等 overlay-drawing 完成再做。

路径缩写：`agent/` = `packages/devtools-anywhere/src/cdp-agent/`，`overlay/` = `agent/domains/overlay/`，`support/` = `packages/devtools-anywhere/test-support/`；`fe/` = `devtools-frontend.ignore/devtools-frontend/front_end/`，`io/` = `devtools-frontend.ignore/devtools-frontend/inspector_overlay/`（Chrome 叠加层页面的绘制 JS，随 Chrome 发布；路径和盒子由 Blink 的 C++ 算好传给它），`pdl/` = `devtools-frontend.ignore/devtools-frontend/third_party/blink/public/devtools_protocol/domains/`。后三者在本地前端 checkout 里，行号以 `REVISION` 3d48567555b6 为准。

## 复现与截图

截图不入库。测试页是对照测试的 `PAGE`（由 overlay-others 的设计扩充）：`container-type: inline-size` 的容器，里面有命中它的 @container 规则的后代、命中更内层具名容器的后代、不受查询的后代；再放一个旋转的容器。

- Chrome 一侧：对照框架（`support/conformance.ts` 的 `launch`、`openPage`）发前端实际会发的配置（颜色取自 `fe/core/sdk/OverlayPersistentHighlighter.ts:246-257` 与 `fe/core/sdk/OverlayModel.ts`），几何拿 Chrome `DOM.getBoxModel` 的内容盒比（Chrome 没有给出本叠加层数据的测试方法），像素用全页截图（裁剪截图不含 Chrome 的叠加层）。
- 我们一侧：同一页面发同样命令，截图；两侧轮流开关；像素比较用 `support/png-pixels.ts`。

## 协议字段对照

| 命令 | 字段 | 我们（开工时） | 依据 |
|---|---|---|---|
| `setShowContainerQueryOverlays` | `containerQueryHighlightConfigs[].nodeId` | 支持：未知 id 报「Could not find node with given id」（有对照测试）；先解析全部 id，一个错就不改；非元素跳过；并入沙箱 iframe 的 id 跳过 | `overlay/tools.ts` |
| | `containerQueryContainerHighlightConfig.containerBorder`（`LineStyle`：`color`；`pattern` 为 dashed、dotted，缺省实线） | 支持：border box 外接矩形，1px，dotted 画成虚线（SVG 层） | `overlay/tools.ts` |
| | `containerQueryContainerHighlightConfig.descendantBorder` | 忽略 | `overlay/tools.ts` |
| `highlightNode`、`setInspectMode` | `highlightConfig.containerQueryContainerHighlightConfig` | 忽略（Styles 面板悬停容器链接时发） | `overlay/overlay.ts` |
| `DOM.getQueryingDescendantsForContainer`（`pdl/DOM.pdl:787-795`） | `nodeId` | 未注册（前端不调） | — |

## 实测结果（无头 Chrome for Testing 159.0.8154.13，对照 Chromium `refs/tags/159.0.8154.13`）

- 源码：`third_party/blink/renderer/core/inspector/inspector_highlight.cc` 的 `BuildContainerQueryContainerInfo`（2823 行起）：容器框取元素的**内容盒**（`PhysicalContentBoxRect` 经 `LocalRectToAbsoluteQuad`），不看元素是不是容器，没有 LayoutBox 就不画；`descendantBorder` 给了且不全透明时才算后代（`queryingDescendants`，可为空数组），各取内容盒，没有 LayoutBox 的跳过（`GetContainerQueryingDescendantQuads`，2808 行）。配置回写时线型缺省或全透明就省掉，`pattern` 缺省 `solid`（`AppendLineStyleConfig` 448 行，`ToLineStyle` 在 `inspector_overlay_agent.cc:2174`）。
- 哪些后代算「查询」：`inspector_dom_agent.cc` 的 `GetContainerQueryingDescendants`、`ContainerQueriedByElement`（2410–2450 行）：light tree 的后代，命中的规则（`CssRulesForElement`）外层任一 `@container` 由本容器回答。实测（`DOM.getQueryingDescendantsForContainer`）：条件不成立的规则不算；只有伪元素命中的不算；`display: none` 自身或祖先的不算；`display: contents`、`visibility: hidden` 的算；`@media` 里、嵌套在另一 `@container` 里（只要外层也由本容器回答）、CSS 嵌套里的都算；具名内层容器回答的归内层；`style()` 的容器是父元素；shadow tree 里的不算；非容器元素、叶子元素得空列表。
- 哪些元素画（逐类实测，对照测试「the overlay is drawn for the same kinds of element as in Chrome」）：`display: inline` 的 img、video、audio、canvas、iframe、object、input、select、textarea、button、progress、meter 都画；inline-block、`<svg>` 根、`<foreignObject>`、`<math>` 画；行内 span、SVG 的 `<rect>`、没有 src 的 `<embed>`、`display: contents` 不画。
- 错误：未知 id 与 nodeId 0「Could not find node with given id」，非元素「Node is not an Element」。
- 悬停高亮（`highlightNode` 的 `containerQueryContainerHighlightConfig`）与常驻层画法相同（同一个 `BuildContainerQueryContainerInfo`，包里 `drawContainerQueryHighlight`）。
- Chrome 没有给出本叠加层数据的测试方法（`getHighlightObjectForTest` 的缺省配置不含容器查询），所以对照测试比像素，并拿 Chrome `DOM.getBoxModel` 的内容盒逐点比我们交给包的数据；旋转容器的虚线只有抗锯齿级差异（几何相差 1e-5 px）。

## 差异

### 容器查询：标出被查询的后代，容器框取内容盒
- Chrome：见「实测结果」。
- 我们（原）：只描容器的 border box（SVG 层），非容器不画，`descendantBorder` 忽略；`DOM.getQueryingDescendantsForContainer` 未注册。
- 用户可感知：Elements 面板的 container 徽章只画出容器一个框，位置是 border box。
- 能否做、成本：能；被查询的后代由 CSS 域的规则匹配得出（含条件判断）。
- 做错的代价：低，只影响绘制，可改回。
- 推荐：做，绘制走路线 B。
- 处理：已按推荐
- 决定：做了（595c19dc 对照测试，4cbb6c6f 实现）。读不到的跨源样式表里的 `@container` 规则查不到后代，写进 limitations（bf3b10ba）。

### 悬停高亮里的容器框
- Chrome：Styles 面板悬停容器链接时（`fe/core/sdk/OverlayModel.ts:799-806`，mode `container-outline`）按 `containerQueryContainerHighlightConfig` 画容器内容盒的虚线框。
- 我们（原）：忽略该字段，只画几个盒。
- 推荐：做，与常驻层同一份数据，交给悬停高亮的绘制层。
- 处理：已按推荐
- 决定：做了（4cbb6c6f），roadmap「Window controls overlay and container outline」去掉容器部分。

### 每帧重找被查询的后代太慢
- Chrome：C++ 每帧重算。
- 我们：每个后代单独匹配规则、每次都重新收集样式表的规则，2000 个元素的容器约 250 ms，每帧一次。
- 推荐：同一批元素在一次 cascade 请求里匹配（约 65 ms），叠加层把后代列表留 1 秒，框每帧取。
- 处理：已按推荐（可逆低成本）
- 决定：做了（f0afbf66）。哪些后代在查询有变化时最多晚一秒才画出来（大容器分块重找后再晚几帧，06422ddd、38f83e44），记进 roadmap「Remaining gaps of the persistent overlays」。

## 进度

- 下一步：用户最终审查；主会话 cherry-pick 合入 dev/0.6.0
- 卡住：无
- 已完成：review-overlays 卡返工：线型按 Blink 省略（0c6478fb）、无样式元素不列（d5dc9ccf，limitations d2e77d57）、分块重找（06422ddd）、隐藏后再显示重找（b4952987）；Chrome 实测与源码对照；对照测试（595c19dc，改前全失败，改后 7 例全过）；实现（4cbb6c6f）；limitations（bf3b10ba）；性能（f0afbf66）；CHANGELOG、roadmap、overlay-others 协议对照（652ce734）；两路复审（Chrome 正确性、测试/文档/提交）后返工（d6212006），复审无问题；按用户要求把「哪些元素画」逐类实测并写成对照测试，`<foreignObject>` 原先推测为不画，实测要画，已改。相关测试（overlay 各对照测试、container-for-node、css-conditions）、lint、typecheck 通过。overlay-flex 卡「线型与线条位置」里「Shapes 由容器查询共用」已过时：该卡在别的会话，已写进共享笔记，未直接改。
- 范围外：`domains/css/css.ts` 原已超 1100 行（lint 警告），本卡加了几行，未拆分。
