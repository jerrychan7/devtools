# overlay-text-highlight

- 目标：在 Elements 面板悬停文本节点（`Overlay.highlightNode` 给文本节点的 id）时，高亮与 Chrome 一致
- 验收：`domains/overlay/overlay.conformance.test.ts`（或新文件）里文本节点的 highlightNode 截图对照 Chrome，含变换祖先下的文本
- 状态：未开始
- 负责会话：<未领取>
- 基准版本：<开工时填>
- 开始：<未开始>　最后更新：2026-12-01

## 复现与截图

截图不入库，只记生成步骤。

- 测试页：`<div style="width:60px;transform:rotate(20deg)"><span>text that wraps</span></div>`，对文本子节点发 `Overlay.highlightNode`
- Chrome 与我们：两边各截图比较高亮区域

## 差异

review-geometry-grid-flex 卡处理 G1 时发现（2026-12-01）。

### 悬停文本节点时高亮哪里
- Chrome：未实测。`DOM.getBoxModel`、`DOM.getContentQuads` 对可见文本节点给行盒（已实测，见 `box-model-edges.conformance.test.ts`），高亮是否用它们待实测。
- 我们：`domains/overlay/overlay.ts` 的 Highlighter 遇到文本节点改高亮父元素。CHANGELOG 原有一句「悬停变换容器里的文本，高亮落在画出的位置」与此不符，已删（87d45d03）。
- 用户可感知：悬停文本节点时高亮的是整个父元素。
- 能否做、成本：能，小（四边形已能算）。
- 做错的代价：低。
- 推荐：先实测，再做。
- 处理：<未开始>
- 决定：

## 进度

- 下一步：实测 Chrome 的文本节点高亮
- 卡住：无
- 已完成：无
