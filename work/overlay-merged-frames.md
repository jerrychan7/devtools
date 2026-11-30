# overlay-merged-frames

- 目标：并入的沙箱 iframe 里也能显示常驻叠加层，连带 grid、flex 及其他常驻叠加层的转发
- 验收：扩充 `overlay-sandboxed.conformance.test.ts` 全绿
- 状态：进行中
- 负责会话：overlay-merged-frames（local 会话，worktree overlay-merged-frames-e1ffff）
- 基准版本：159.0.8154.13（前端 REVISION 3d48567）
- 开始：2026-11-30　最后更新：2026-11-30

由 overlay-others 拆出（用户 2026-11-30）。测试页、截图办法与协议字段对照见 overlay-others 卡（拆分时共用，开工时把本卡相关的抄过来）。绘制采用路线 B（用户 2026-11-30）：由 overlay-drawing 卡把 Chrome 的 inspector_overlay 包接进页面，本卡只算几何数据交给它画；绘制类改动等 overlay-drawing 完成再做。

路径缩写：`agent/` = `packages/devtools-anywhere/src/cdp-agent/`，`overlay/` = `agent/domains/overlay/`，`support/` = `packages/devtools-anywhere/test-support/`；`fe/` = `devtools-frontend.ignore/devtools-frontend/front_end/`，`io/` = `devtools-frontend.ignore/devtools-frontend/inspector_overlay/`（Chrome 叠加层页面的绘制 JS，随 Chrome 发布；路径和盒子由 Blink 的 C++ 算好传给它），`pdl/` = `devtools-frontend.ignore/devtools-frontend/third_party/blink/public/devtools_protocol/domains/`。后三者在本地前端 checkout 里，行号以 `REVISION` 3d48567555b6 为准。

## 差异

### 并入的沙箱 iframe 里的常驻叠加层
- Chrome：<待实测>。要测：画不画；画在 iframe 边界之外还是被 iframe 裁掉（现有注释说 Chrome 把这种 iframe 里节点的 highlightNode 画在页面上、可越出 iframe 边，`overlay/overlay.ts:460-463`）
- 我们：
  - `elements()` 跳过属于并入 iframe 的节点 id，命令照样成功，什么也不画（`overlay/tools.ts:385-395`）
  - Overlay 域只把 enable、disable、setInspectMode、hideHighlight 扇出给 iframe 的代理（`overlay/overlay.ts:287-295`），`setShow*` 不转
  - 就算转过去，iframe 代理自己的节点 id 从 ns×2^32 起（`agent/core/nodes/nodes.ts:128-133`），`ownerOfId` 只看数值（`agent/core/frames/merged-frames.ts:64-75`），它的 `elements()` 也会把自己的节点当成别人的跳过
  - grid、flex 同样如此；overlay-grid、overlay-flex 两卡已写明这一条归本卡
  - 悬停也一样：`Highlighter.remote()` 只画 iframe 代理报来的盒模型，清掉悬停的 grid 层（overlay-grid 卡，2026-11-30），并入 iframe 里 grid 容器的 highlightNode 不画网格；roadmap「Remaining gaps of the persistent overlays」已记
- 用户可感知：页面的 `data-frame-origins` 含 `sandboxed` 时，Elements 面板里沙箱 iframe 中元素的 grid、flex、container、scroll-snap 徽章照常出现（计算样式已转给 iframe 的代理，`agent/domains/css/css.ts:90-94`），点了没有叠加层，也不报错
- 能否做、成本：能（估计 100–150 行加测试）。两条路：
  - (a) 按命名空间拆开配置，经 `mergedFrames.forSession(session).ask(ns, …)`（`agent/core/frames/merged-frames.ts:261`）交给 iframe 的代理在 iframe 里画，会被 iframe 的视口裁掉；要记住每个 iframe 上次发的列表以便清空，`elements()` 改成只跳过别的命名空间，「一个 id 错就全不改」要先问 iframe 代理校验；iframe 重载后前端会按路径重发（`fe/core/sdk/OverlayPersistentHighlighter.ts:393-441`）
  - (b) 每帧向 iframe 代理要几何，在页面上画：异步，开销大
  - 都不进探针
- 做错的代价：低到中（转发出错会连带 iframe 的其他叠加层），可改回
- 推荐：实测后定，倾向 (a)，理由：沿用现有转发机制，开销小。五种常驻层（含 grid、flex）的转发一起做
- 处理：<待定>（若 Chrome 画到 iframe 外，(a) 只能部分一致，需拍板）
- 决定：


### 带 zoom 的并入 frame 里节点的 `DOM.getBoxModel`（待实测）
- Chrome：同进程 iframe 带 zoom 时，iframe 里节点的四边形先映射到屏幕位置，再除以 iframe 的 zoom 给子文档的缩放（`devicePixelRatio`）后报告（dom-box-model-zoom 卡实测，159.0.8154.13）；并入的沙箱或跨域 frame 是否一样未测。
- 我们：`domains/dom/merged.ts` 用 `ownerContentToTop` 映射并入 frame 报来的四边形，现在包含 owner 的 zoom 缩放（屏幕位置，叠加层用这个对）；`DOM.getBoxModel` 回复里没像同进程路径（`box-model.ts` 的 `reportedBoxModel`）那样再除以缩放。
- 用户可感知：只在 owner 带 zoom 时，按 `getBoxModel` 数值工作的工具（例如点击位置）偏；高亮不受影响。
- 能否做、成本：能，小：实测后在合并路径的 `getBoxModel` 回复里按 `frameScale` 处理。
- 做错的代价：低。
- 推荐：先实测再做。
- 处理：<待定>
- 决定：

## 进度

- 下一步：实测本卡各条，写成会失败的对照测试
- 卡住：无
- 绘制层已就绪（overlay-drawing 完成，2026-11-30）：并入 iframe 里的节点由其代理算出 Blink 格式的数据（`domains/overlay/highlights/` 的函数），坐标经 `ownerContentToTop` 换到顶层后交给顶层这个绘制层（实测 Chrome 的 `Overlay.getHighlightObjectForTest` 等取样），在 `tools.ts` 的 `draw()` 里作为 `DrawCall`（`['drawXxxHighlight', data]`，方法名见 `inspector_overlay/tool_persistent.ts`）交给 `OverlayDrawing`；grid、flex 是样例。迁过去后本工具就不再走 SVG 层；SVG 层的 `svg.innerHTML` 在要求 Trusted Types 的页面上被拦（实测），迁移顺带解决。
- 已完成：无
