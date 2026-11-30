# overlay-container-query

- 目标：容器查询常驻叠加层（`setShowContainerQueryOverlays`，含标出被查询的后代、`DOM.getQueryingDescendantsForContainer`）以及悬停高亮（`highlightNode`）里的容器框与 Chrome 一致；绘制走路线 B，层级按 `core/top-layer.ts` 的 RANK
- 验收：新建 `overlay/overlay-container-query.conformance.test.ts` 全绿
- 状态：进行中
- 负责会话：overlay-container-query（local 会话，worktree overlay-container-query-3d4a7f）
- 基准版本：159.0.8154.13（前端 REVISION 3d48567）
- 开始：2026-11-30　最后更新：2026-11-30

由 overlay-others 拆出（用户 2026-11-30）。测试页、截图办法与协议字段对照由 overlay-others 卡抄来（见下）。绘制采用路线 B（用户 2026-11-30）：由 overlay-drawing 卡把 Chrome 的 inspector_overlay 包接进页面，本卡只算几何数据交给它画；绘制类改动等 overlay-drawing 完成再做。

路径缩写：`agent/` = `packages/devtools-anywhere/src/cdp-agent/`，`overlay/` = `agent/domains/overlay/`，`support/` = `packages/devtools-anywhere/test-support/`；`fe/` = `devtools-frontend.ignore/devtools-frontend/front_end/`，`io/` = `devtools-frontend.ignore/devtools-frontend/inspector_overlay/`（Chrome 叠加层页面的绘制 JS，随 Chrome 发布；路径和盒子由 Blink 的 C++ 算好传给它），`pdl/` = `devtools-frontend.ignore/devtools-frontend/third_party/blink/public/devtools_protocol/domains/`。后三者在本地前端 checkout 里，行号以 `REVISION` 3d48567555b6 为准。

## 复现与截图

截图不入库。测试页（抄自 overlay-others，待落到对照测试的 `PAGE`）：`container-type: inline-size` 的容器，里面有命中它的 @container 规则的后代、命中更内层具名容器的后代、不受查询的后代；再放一个旋转的容器。

- Chrome 一侧：对照框架（`support/conformance.ts` 的 `launch`、`openPage`）发前端实际会发的配置（颜色取自 `fe/core/sdk/OverlayPersistentHighlighter.ts:246-257` 与 `fe/core/sdk/OverlayModel.ts`），几何用 `Overlay.getHighlightObjectForTest` 取样，像素用全页截图（裁剪截图不含 Chrome 的叠加层）。
- 我们一侧：同一页面发同样命令，截图；两侧轮流开关；像素比较用 `support/png-pixels.ts`。

## 协议字段对照

| 命令 | 字段 | 我们（开工时） | 依据 |
|---|---|---|---|
| `setShowContainerQueryOverlays` | `containerQueryHighlightConfigs[].nodeId` | 支持：未知 id 报「Could not find node with given id」（有对照测试）；先解析全部 id，一个错就不改；非元素跳过；并入沙箱 iframe 的 id 跳过 | `overlay/tools.ts` |
| | `containerQueryContainerHighlightConfig.containerBorder`（`LineStyle`：`color`；`pattern` 为 dashed、dotted，缺省实线） | 支持：border box 外接矩形，1px，dotted 画成虚线（SVG 层） | `overlay/tools.ts` |
| | `containerQueryContainerHighlightConfig.descendantBorder` | 忽略 | `overlay/tools.ts` |
| `highlightNode`、`setInspectMode` | `highlightConfig.containerQueryContainerHighlightConfig` | 忽略（Styles 面板悬停容器链接时发） | `overlay/overlay.ts` |
| `DOM.getQueryingDescendantsForContainer`（`pdl/DOM.pdl:787-795`） | `nodeId` | 未注册（前端不调） | — |

## 差异

### 容器查询：标出被查询的后代
- Chrome：<待实测>。源码：`io/highlight_container_query.ts:20-36` 先描容器框（线宽 2），再给 `queryingDescendants` 里每个后代按 `descendantBorder` 描框（线宽 1）；哪些后代算「被查询」、框取哪个盒，由 C++ 决定，待对照源码。另要测：对非容器元素画不画
- 我们：只描容器自己，`descendantBorder` 整个忽略（`overlay/tools.ts:79-84`）。协议里含义相同的 `DOM.getQueryingDescendantsForContainer`（`pdl/DOM.pdl:787-795`）也没注册，前端不调它
- 用户可感知：入口是 Elements 面板的 container 徽章，前端两项都给（LayoutLine 色虚线，`fe/core/sdk/OverlayPersistentHighlighter.ts:246-257`）；我们只画出容器一个框。与 Chrome 的差别 <待实测>
- 能否做、成本：能（估计 100–200 行加测试）。`agent/core/style/container-query.ts` 已能为元素找容器（`findContainer`，101 行，未导出）、判断条件（`containerMatches`，318 行）：遍历样式表里的 @container 规则，取命中其选择器的后代，找各自的容器，等于本容器的就描。结果要缓存到样式表或 DOM 变化时再算，否则每帧都算（`overlay/tools.ts:376`）。不进探针
- 做错的代价：低，只影响绘制，可改回
- 推荐：做，理由：徽章入口常用，前端已给出后代的样式；同一套逻辑顺带实现 `DOM.getQueryingDescendantsForContainer`
- 处理：<待定>
- 决定：


## 进度

- 下一步：实测本卡各条，写成会失败的对照测试
- 卡住：无
- 绘制层已就绪（overlay-drawing 完成，2026-11-30）：在 `domains/overlay/highlights/` 下加本工具的数据文件，产出 Blink 格式的数据（实测 Chrome 的 `Overlay.getHighlightObjectForTest` 等取样），在 `tools.ts` 的 `draw()` 里作为 `DrawCall`（`['drawXxxHighlight', data]`，方法名见 `inspector_overlay/tool_persistent.ts`）交给 `OverlayDrawing`；grid、flex 是样例。迁过去后本工具就不再走 SVG 层；SVG 层的 `svg.innerHTML` 在要求 Trusted Types 的页面上被拦（实测），迁移顺带解决。
- 已完成：无
