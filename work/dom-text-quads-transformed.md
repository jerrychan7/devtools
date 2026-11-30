# dom-text-quads-transformed

- 目标：祖先带 transform（2D 或 3D）时，文本节点的 `DOM.getContentQuads` 与 Chrome 一样返回变换后的四边形
- 验收：`domains/dom/box-model-zoom.conformance.test.ts` 里「getContentQuads of a text node matches Chrome under zoom」去掉 todo 后通过；另在 `box-model.conformance.test.ts` 加不带 zoom 的 2D、3D 变换下文本节点的对照
- 状态：进行中
- 负责会话：dom-text-quads（worktree dom-text-quads-5cd387）
- 基准版本：159.0.8154.13
- 开始：2026-11-30　最后更新：2026-11-30

## 复现与截图

截图不入库。

- 测试页：`<div style="perspective:200px;width:150px;height:80px;margin:20px"><div style="width:60px;height:40px;margin:10px;transform:rotate(20deg)"><span id=h>text</span></div></div>`
- Chrome 与我们：两边各对 `#h` 的文本子节点调 `DOM.getContentQuads`

## 差异

dom-box-model-zoom 卡实测时发现（2026-11-30，159.0.8154.13），与 zoom 无关（zoom 1 也一样）。

### 变换祖先下文本节点的四边形是轴对齐包围盒
- Chrome：返回变换后的四边形，如 `rotate(20deg)` 下 46.6,10.9 73.3,20.7 65.8,41.3 39.1,31.6；`rotateY(35deg)` 下左右两边高度不同。
- 我们：`domains/dom/box-model.ts` 的 `contentQuads` 对文本节点直接用 `Range.getClientRects()`，得到的是包围盒，如 39.1,10.9 73.3,10.9 73.3,41.3 39.1,41.3。元素走 `elementQuads` 已会还原变换，文本节点没有。
- 用户可感知：悬停或 Elements 里选中变换容器里的文本节点时，高亮是斜框外的正矩形；用 `getContentQuads` 的工具点击位置偏。
- 能否做、成本：能，中：仿元素的做法，用父元素的 `transformedLayout` 映射，把未变换下的行盒（`untransformedBoxes` 的思路）映射回去。
- 做错的代价：低。
- 推荐：做。
- 处理：<待定>
- 决定：

## 进度

- 下一步：实测并写对照测试
- 卡住：无
- 已完成：无
