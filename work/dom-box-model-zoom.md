# dom-box-model-zoom

- 目标：祖先（含根元素）带 CSS `zoom` 时，`DOM.getBoxModel` 的 padding、content 四边形与 Chrome 一致，悬停高亮的盒子随之一致
- 验收：`domains/overlay/overlay-top-layer.conformance.test.ts` 里「the highlight is where Chrome draws it when the root is zoomed and the page scrolled」去掉 todo 后通过；另在 DOM 的对照测试里加根元素与中间祖先 zoom 下 `DOM.getBoxModel` 的对照
- 状态：进行中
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
- Chrome：border 四边形 30–203 × 30–86；padding 内缩 4.5（3px 边框 × 1.5），content 再内缩 7.5（5px × 1.5）：padding 34–199，content 41.5–191.5。
- 我们：border 相同；padding 32.67–200.33，content 37.67–195.33，内缩量都小于 Chrome 的（`domains/dom/dom.ts` 的 `boxModel`；原因待查）。
- 用户可感知：根元素或祖先 zoom 的页面上，悬停高亮的 padding、content 色块偏大偏小几像素，Layout 面板的盒模型数也不对。
- 能否做、成本：能，小：内层四边形按元素的 `currentCSSZoom` 缩放计算样式的边框与内边距。
- 做错的代价：低。
- 推荐：做。
- 处理：<待定>
- 决定：

## 进度

- 下一步：实测并写 DOM 的对照测试
- 卡住：无
- 已完成：无
