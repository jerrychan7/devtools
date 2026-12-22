# overlay-merged-frames

- 目标：并入的沙箱 iframe 里也能显示常驻叠加层，连带 grid、flex 及其他常驻叠加层的转发
- 验收：扩充 `overlay-sandboxed.conformance.test.ts` 全绿（11 例）；`dom-sandboxed.conformance.test.ts` 的 zoom 一例
- 状态：待最终审查
- 负责会话：overlay-merged-frames（local 会话，worktree overlay-merged-frames-e1ffff）
- 基准版本：159.0.8154.13（前端 REVISION 3d48567）
- 开始：2026-11-30　最后更新：2026-12-01

由 overlay-others 拆出（用户 2026-11-30）。测试页、截图办法与协议字段对照见 overlay-others 卡（拆分时共用，开工时把本卡相关的抄过来）。绘制采用路线 B（用户 2026-11-30）：由 overlay-drawing 卡把 Chrome 的 inspector_overlay 包接进页面，本卡只算几何数据交给它画；绘制类改动等 overlay-drawing 完成再做。

路径缩写：`agent/` = `packages/devtools-anywhere/src/cdp-agent/`，`overlay/` = `agent/domains/overlay/`，`support/` = `packages/devtools-anywhere/test-support/`；`fe/` = `devtools-frontend.ignore/devtools-frontend/front_end/`，`io/` = `devtools-frontend.ignore/devtools-frontend/inspector_overlay/`（Chrome 叠加层页面的绘制 JS，随 Chrome 发布；路径和盒子由 Blink 的 C++ 算好传给它），`pdl/` = `devtools-frontend.ignore/devtools-frontend/third_party/blink/public/devtools_protocol/domains/`。后三者在本地前端 checkout 里，行号以 `REVISION` 3d48567555b6 为准。

## 复现与截图

截图不入库。测试页 `support/frames/sandboxed-overlays.html`：每种常驻叠加层一个容器（grid、flex、容器查询、scroll-snap、隔离），另有一个越出 iframe 右边的 grid（`#wide`）。它放在 `support/frames/frame-link-parent.html` 里（iframe 400×300，`sandbox="allow-scripts"`，无 allow-same-origin，同源），两侧用 `support/oopif/merged-sides.ts` 的 `chromeSide`、`oursSide`（`{ child, viewport, zoom }`，另有 `screenshot()`、`mouse()`）。Chrome 一侧先 `Overlay.enable`（不 enable 什么也不画），发 `setShow*`，`Page.captureScreenshot`；我们一侧同样的命令，puppeteer 截图，`support/png-pixels.ts` 比像素。步骤都在 `overlay-sandboxed.conformance.test.ts` 里。

## 协议字段对照

由 overlay-others 卡抄来本卡相关的行（其余见该卡）。

| 命令 | 字段 | 我们 | 依据 |
|---|---|---|---|
| `setShowGridOverlays`、`setShowFlexOverlays`、`setShowContainerQueryOverlays`、`setShowScrollSnapOverlays`、`setShowIsolatedElements` | `…[].nodeId`（并入沙箱 iframe 的节点） | 支持：交给 iframe 的代理校验（一个错整条失败、什么都不改），每帧向它要数据，换算到页面视口后在页面上画，越出 iframe 边界不裁 | `overlay/tools.ts` 的 `set`、`syncRemotes`，`overlay/merged.ts` |
| `highlightNode` | `highlightConfig.gridHighlightConfig`、`flexContainerHighlightConfig`、`flexItemHighlightConfig`、`containerQueryContainerHighlightConfig`（并入 iframe 的节点） | 支持：同上向 iframe 代理要数据 | `overlay/overlay.ts` 的 `highlightMerged` |
| `DOM.getBoxModel`、`DOM.getContentQuads` | 并入 iframe 的节点，iframe 带 zoom | 支持：同 Chrome，除以 iframe 的缩放 | `domains/dom/merged.ts` 的 `quadsIn` |

## 差异

### 并入的沙箱 iframe 里的常驻叠加层
- Chrome（实测，无头 Chrome for Testing 159.0.8154.13）：画，画在页面上（页面视口坐标，`getGridHighlightObjectsForTest` 给的就是页面坐标），越出 iframe 边界不被裁剪（iframe 的内容被裁，叠加层不裁）；grid、flex、容器查询、scroll-snap、隔离都如此；隔离的遮罩盖满整页，手柄能拖；`getHighlightObjectForTest` 对 iframe 里的 grid、flex 容器给出页面坐标的 `gridInfo`、`flexInfo`；一条命令里混一个坏 id：报「Could not find node with given id」，已显示的不变；iframe 重载后这些叠加层全部消失
- 我们（原）：`elements()` 跳过并入 iframe 的 id，命令成功、什么也不画；悬停只画盒模型；iframe 代理自己的 id 从 ns×2^32 起，也被它自己当成别人的跳过
- 用户可感知：Elements 面板里沙箱 iframe 中元素的 grid、flex、container、scroll-snap 徽章点了没有叠加层，悬停 grid、flex 容器不画网格、flex 部分
- 能否做、成本：能。(a) 转给 iframe 的代理在 iframe 里画：会被 iframe 裁剪，与 Chrome 不一致；(b) 在页面上画，数据由 iframe 代理每帧算好传来：与 Chrome 一致
- 做错的代价：低到中，可改回
- 推荐：(b)，理由：Chrome 不裁，(a) 只能部分一致
- 处理：已按推荐（(b) 能完全一致，不属需拍板的「部分一致」）
- 决定：做了（923fb96e）。页面代理把并入节点按命令顺序留在列表里，每帧经 `DevtoolsAnywhere.mergedHighlights`（`overlay/merged.ts`，只有并入的 iframe 代理作答）要数据，按 iframe 内容盒换算后和自己的一起画；`setShow*` 先让 iframe 代理校验 id，后续命令排队，期间 disable 为准；link 换了（重载）就丢掉；隔离的遮罩和手柄在页面上画，拖动经 iframe 代理改尺寸。只跳过本代理连着的并入 frame 的 id，iframe 代理能解析自己的。limitations 写了晚一帧左右（9e701af0）

### 带 zoom 的并入 frame 里节点的 `DOM.getBoxModel`
- Chrome（实测，iframe `zoom: 2`）：并入的沙箱 iframe 也一样，四边形先映射到屏幕位置，再除以 iframe 的缩放
- 我们（原）：`domains/dom/merged.ts` 只映射到屏幕位置，大一倍
- 用户可感知：只在 owner 带 zoom 时，按 `getBoxModel`、`getContentQuads` 数值工作的工具偏
- 能否做、成本：能，小
- 做错的代价：低
- 推荐：做
- 处理：已按推荐
- 决定：做了（9bfe895c），`dom-sandboxed.conformance.test.ts` 有对照

### 子页面自己加载 `inspector-overlay.js`
- 实测：不透明源（`origin=null`）的页面 `import()` 页面同源的 `inspector-overlay.js` 失败（测试服务器不发 CORS 头）
- 影响：只在 iframe 代理给自己的客户端（它自己的面板）画 grid、flex、scroll-snap、容器查询时；并入后由父页画，不受影响
- 推荐：写进 limitations（服务器配置问题，页面做不到）
- 处理：已按推荐
- 决定：已写（9e701af0）

## 范围外发现（已写进 overlay-others 卡）

- Chrome 的隔离手柄宽 20px（我们 16px）；Chrome 的遮罩盖在其他常驻叠加层之上，我们的盖不住
- 我们的 Input 域命中测试跳过自己的层：`Input.dispatchMouseEvent` 按在并入 iframe 上方的隔离手柄上会进 iframe

- 更新（2026-12-01，review-frames-drawing 卡 E3–E6）：连续两次高亮并入节点后一次被丢（generation 改为命令到达时占号）、发给并入 iframe 的请求没超时（改用 FAN_OUT_TIMEOUT：校验超时 set* 报错，取数据超时复位 pending 下一帧重取）、每次 set* 后常驻层闪一帧（用校验答复预填）、zoom 下 flex 子项 baseSize 没缩放（实测 Chrome：baseSize、baseline 随 zoom 缩放，mainGap/crossGap 不缩放）已修，提交见该卡。

## 进度

- 下一步：用户最终审查；主会话 cherry-pick 合入 dev/0.6.0
- 卡住：无
- 待通知：overlay-grid、overlay-flex、overlay-container-query、overlay-scroll-snap 卡（已被认领）的协议表里「并入沙箱 iframe 的 id 跳过」已过时，现为「交给其代理校验、在页面上画」（本卡），已在共享笔记里交给主会话转达
- 已完成：认领（a7a7f652）；实测；对照测试（3e326a24，改前 8 例失败）；实现（923fb96e）；limitations（9e701af0）；CHANGELOG、roadmap（f20eb230）；zoom 的 getBoxModel（9bfe895c，改前失败）；卡片（fe2f7302）；多角度复审（正确性与生命周期、测试对照 Chrome、文档与提交）一轮，返工（02398561、ccb733eb、b4bbff52、4d5e6a67、90a46c86）后复审无问题；叠加层全部对照测试、input/dom 的 sandboxed、merged-frames 单测共 133 例通过；lint、typecheck 通过；探针没改；rebase 到 dev/0.6.0（overlay-device 合入后）重新整合 `tools.ts`、`overlay.ts`，保留铰链、刘海、窗口控件的绘制与校验，`thenEnd` 改为等并入 iframe 的 id 校验通过再结束标题栏；rebase 后叠加层等相关测试 138 例通过，整合部分复审无问题
