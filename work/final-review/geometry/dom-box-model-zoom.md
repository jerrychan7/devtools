# dom-box-model-zoom

- 目标：祖先（含根元素）带 CSS `zoom` 时，`DOM.getBoxModel` 的 padding、content 四边形与 Chrome 一致，悬停高亮的盒子随之一致
- 验收：`domains/overlay/overlay-top-layer.conformance.test.ts` 里「the highlight is where Chrome draws it when the root is zoomed and the page scrolled」去掉 todo 后通过；另在 DOM 的对照测试里加根元素与中间祖先 zoom 下 `DOM.getBoxModel` 的对照
- 状态：待最终审查
- 负责会话：dom-box-model-zoom（local_569a10ac 派出的子会话）
- 基准版本：159.0.8154.13
- 开始：2026-11-30　最后更新：2026-11-30

## 复现与截图

截图不入库。

- 测试页：`<div id=g style="position:absolute;left:20px;top:20px;width:100px;padding:5px;border:3px solid">`，`<html>` 设 `zoom: 1.5`
- Chrome 与我们：两边各调 `DOM.getBoxModel`，比 `content`、`padding`、`border`

## 差异

overlay-top-layer 卡实测时发现（2026-11-30，159.0.8154.13）。

### 祖先 zoom 下 padding、content 四边形没乘 zoom
- Chrome：border 四边形 30–203 × 30–86；padding 内缩 4.5（3px 边框 × 1.5），content 再内缩 7.5（5px × 1.5）：padding 34–199，content 41.5–191.5。规律（实测）：元素的 CSSOM 长度（offset*、client*、scroll*、计算样式长度、transform 平移与 origin）都是它自身未缩放的像素，布局用的是它们乘 `currentCSSZoom`；width、height 报的是布局尺寸除以 zoom 再取整。
- 我们（原）：padding、content、margin 用未缩放的计算值内缩；width、height 是缩放后的尺寸；变换元素、SVG 根按未缩放的偏移放置。
- 用户可感知：根元素或祖先 zoom 的页面上，悬停高亮的 padding、content 色块偏几像素，变换元素的框整个错位。
- 能否做、成本：能，小。
- 做错的代价：低。
- 推荐：做。
- 处理：已按推荐
- 决定：做了（e69feb92，返工 08e92c15）：`geometry.ts` 加 `zoomOf()`，各 CSSOM 量乘元素自身 zoom；未缩放页面（zoom 1）保持原来的测法。offset 是未缩放整数像素，zoom 下误差可到半个缩放像素，所以变换元素的尺寸取计算值、位置按包围盒校正（2D 直接平移，3D 在自身平面牛顿迭代）。

### iframe 元素的 zoom
- Chrome：iframe 元素的 zoom 成为子文档的缩放（子窗口 `devicePixelRatio` 等于它的 `currentCSSZoom`）；`DOM.getBoxModel`、`getContentQuads` 报 iframe 里的节点时，先映射到屏幕位置，再除以这个缩放（实测：zoom 1.2 的 iframe 里 74.9 宽的节点报在 30.38 而不是屏幕上的 54.7）。`DOM.getNodeForLocation` 取屏幕位置（文档坐标）。
- 我们（原）：子文档按 1:1 放在 iframe 内容盒里，没缩放。
- 用户可感知：带 zoom 的 iframe 里高亮和命中测试错位。
- 能否做、成本：能，小。
- 做错的代价：低。
- 推荐：做。
- 处理：已按推荐
- 决定：做了（e69feb92、08e92c15）：`frameContentToViewport` 按 owner 的 zoom 缩放（叠加层、命中测试用屏幕位置）；只有 `DOM.getBoxModel`、`getContentQuads` 的回复按 `frameScale()` 除（`reportedBoxModel`）。并入的跨域 frame 是否一样未测，写进 overlay-merged-frames 卡。

### 自身带 zoom 的 fixed 元素的 offsetParent
- Chrome：fixed 元素自身带 zoom 时，`offsetParent` 返回定位祖先，即使它不是 fixed 的包含块；`offsetLeft` 仍从视口算（不带 zoom 时 `offsetParent` 是 null）。`container-type: size`、`inline-size` 不是 fixed 的包含块；`will-change: contain`、`content-visibility: auto` 是（均实测）。
- 我们（原）：按 `offsetParent` 当容器，变换下的 fixed 元素退回包围盒。
- 用户可感知：带 zoom 又旋转的 fixed 元素，高亮成正矩形。
- 能否做、成本：能，小。
- 做错的代价：低。
- 推荐：做。
- 处理：已按推荐
- 决定：做了（08e92c15、1a4560c6、7b3c5f39）：`localToViewport` 里，fixed 元素的 `offsetParent` 不包含 fixed 时按视口算（`containsFixed`）。

### 范围外：变换祖先下文本节点的四边形
- 与 zoom 无关（zoom 1 也一样），新卡 dom-text-quads-transformed；对照测试一例标 todo（47ae8bbf）。

## 进度

- 审查返工（2026-12-01，review-geometry-grid-flex 卡，49b0c0b1）：无盒子节点报错、扁平树上的滚动偏移、`preserve-3d`/`offset-path` 作 fixed 包含块、带 zoom 的 fixed/absolute 按真包含块算、中间元素压平透视；`offset-path` 移动的盒子记 roadmap。3D zoom 取整校正、iframe 映射、近 45° 的 unmapRects 实测在半像素内，不改。

- 下一步：用户最终审查
- 卡住：无
- 已完成：认领（df68240f）；修复（e69feb92）；盒模型几何拆到 `domains/dom/box-model.ts`（47877325，dom.ts 过 1100 行）；overlay-top-layer 那例去掉 todo 并通过（14cf60cb）；CHANGELOG 两语（cd60bde9）；多角度复审（正确性、测试对照 Chrome、文档与提交）后返工（08e92c15、53823e10、1a4560c6、47ae8bbf、7b3c5f39、c619babb），复审无问题；对照测试 `box-model-zoom.conformance.test.ts` 现 46 例全过（原 2 例 todo 已由 dom-text-quads-transformed 卡去掉）；相关测试（dom 几何、overlay、input）全过；lint、typecheck 通过；探针没改。limitations 无新增（都做到了）。范围外：新卡 dom-text-quads-transformed；overlay-merged-frames 卡加一条待实测差异。顺带看到 `domains/css/css.ts` 已超 1100 行（原来就有，不是本卡）。
