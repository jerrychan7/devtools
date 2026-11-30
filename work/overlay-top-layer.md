# overlay-top-layer

- 目标：所有叠加层（常驻与悬停高亮）在模态 dialog、popover、全屏元素之上也可见，且保持在 `<devtools-anywhere>` 面板之下
- 验收：待实测后定具体对照测试文件
- 状态：进行中
- 负责会话：overlay-top-layer（local 会话，worktree overlay-top-layer-f4bd40）
- 基准版本：159.0.8154.13（前端 REVISION 3d48567）
- 开始：2026-11-30　最后更新：2026-11-30

## 复现与截图

截图不入库，只记生成步骤；随时可在无头 Chrome for Testing（基准版本）下重新生成。

- 测试页：<实测时补>
- Chrome 截图：<实测时补>
- 我们的截图：<实测时补>

## 差异

由 overlay-grid 卡移来，适用于所有叠加层（用户 2026-11-30 决定另开）。

### 顶层元素遮挡叠加层
- Chrome：<待实测>。
- 我们：叠加层是普通的 fixed 层加最大 z-index（SVG 层 `tools.ts`；grid、flex 的绘制层 iframe `drawing.ts`，2026-11-30 起；高亮层 `overlay.ts`；悬停 grid 的第二个绘制层 iframe `overlay-highlight-drawing`，overlay-grid 卡加，插在高亮层之后），顶层元素总在它之上：模态 `<dialog>`、popover、全屏元素里的 grid，或被它们盖住的 grid，叠加层被遮住。所有叠加层都有这个问题，不止 grid。
- 用户可感知：<待实测>。在打开的模态对话框里检查 grid 时看不到叠加层。
- 能否做、成本（估计）：能，中：把叠加层放进顶层（`popover="manual"`），页面再开顶层元素时重新置顶，并保持在 `<devtools-anywhere>` 面板之下；视觉缺陷遮罩已有同样的做法（`domains/emulation/paint/vision.ts:97-103` 的 `raise()`）；所有叠加层共用。
- 做错的代价：中：会和页面自己的顶层元素互动，可改回。
- 推荐：做。
- 处理：已按推荐
- 决定：


### 根元素的 zoom、transform、filter 让叠加层错位
- Chrome：<待实测>。叠加层不在页面里，不受页面样式影响（推断）。
- 我们：各层都插在 `<html>` 下，是 `position: fixed`：`html` 带 `transform`、`filter` 时 fixed 改为相对 `html` 定位，随滚动偏移；`html` 的 `zoom` 与层自身的 `zoom` 相乘（绘制层 iframe 写的 `zoom:1!important` 抵消不了祖先的 zoom）。几何是按顶层视口算的，两者对不上。overlay-drawing 复审时发现，旧 SVG 层原本就有。
- 用户可感知：<待实测>。
- 能否做、成本（估计）：部分能：`zoom` 可按根元素的 `currentCSSZoom` 反向缩放层；`transform`/`filter` 下可改放进顶层（与上一条同一做法，顶层元素不受 `html` 的变换影响），约 20–40 行，随上一条一起做。
- 做错的代价：低。
- 推荐：随「顶层元素遮挡叠加层」一起做。
- 处理：<待定>
- 决定：

## 进度

- 下一步：实测 Chrome 在模态 dialog、popover、全屏下的叠加层表现
- 卡住：无
- 已完成：无
