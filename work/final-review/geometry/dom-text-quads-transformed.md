# dom-text-quads-transformed

- 目标：祖先带 transform（2D 或 3D）时，文本节点的 `DOM.getContentQuads` 与 Chrome 一样返回变换后的四边形
- 验收：`domains/dom/box-model-zoom.conformance.test.ts` 里「getContentQuads of a text node matches Chrome under zoom」去掉 todo 后通过；另在 `box-model.conformance.test.ts` 加不带 zoom 的 2D、3D 变换下文本节点的对照
- 状态：待最终审查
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
- 处理：做（按推荐）
- 决定：文本以扁平树上最近的非 inline、非 display:contents 祖先的边框盒为基准映射：2D 用 `unmapRects` 反推，3D 用 `untransformedBoxes` 临时关变换实测（0be4e4c5）。复审发现插槽、shadow 树、display:contents 下选错基准盒，改走扁平树（44af84e5），封闭 shadow 树经探针记录的 root 找 slot（e6452d33）；顺带 shadow 树里元素在宿主祖先变换下也得到变换后的盒模型。原因见各提交正文。

### 对照测试：Chrome 要先问
- 实测：同页对照时先问我们、再问 Chrome，Chrome 文本会返回未变换的结果。我们 3D 测量用临时动画关掉变换，Chrome 的 `getContentQuads` 不做生命周期更新（`inspector_dom_agent.cc:1860-1874`），下一帧前仍按动画状态算。页面看不到，只扰动同页对照。
- 处理：两个对照测试都先问 Chrome（见测试注释）。不进 limitations：只有同时用原生 CDP 连同一页的工具才会碰到，且下一帧即恢复。

## 进度

- 审查返工（2026-12-01，review-geometry-grid-flex 卡，49b0c0b1）：`untransformedBoxes` 遇到页面 `!important` 的 translate/rotate/scale 时改为用逆变换抵消（原来会变换两次）；CHANGELOG 删掉「悬停变换容器里的文本高亮在画出的位置」一句：悬停文本节点高亮的是父元素。

- 下一步：用户最终审查
- 卡住：无
- 已完成：认领（68a51e4c）；对照测试（8745f66d）；修复（0be4e4c5）；CHANGELOG 两语（c52bd066、50a5de7d）；多角度复审（正确性与边界、生命周期/性能/文档）后返工（44af84e5、e6452d33），复审无问题。`box-model.conformance.test.ts` 28 例、`box-model-zoom` 46 例全过（原 2 例 todo 已去掉）；dom、dom-iframe-shadow、frame-geometry、overlay 全部对照测试通过；lint、typecheck 通过；探针没改。limitations、roadmap 无新增（都做到了）。
- 范围外：`domains/overlay/highlights/scroll-snap.ts` 有自己一份 flatParent，不认封闭树的 slot（未实测是否与 Chrome 不同，属 overlay 卡范围，已告知主会话）。`work/final-review/geometry/dom-box-model-zoom.md` 第 52、58 行说 2 例 todo 归本卡，现已去掉 todo（该卡已认领，未直接改，已告知主会话）。
