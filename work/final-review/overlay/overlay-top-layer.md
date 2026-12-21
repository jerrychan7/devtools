# overlay-top-layer

- 目标：所有叠加层（常驻与悬停高亮）在模态 dialog、popover、全屏元素之上也可见，且保持在 `<devtools-anywhere>` 面板之下
- 验收：`domains/overlay/overlay-top-layer.conformance.test.ts` 全绿（本卡建；根元素 zoom 下悬停高亮一例原为 todo，dom-box-model-zoom 卡已解决并去掉 todo，14cf60cb）；`tests/e2e/overlay-panel.test.ts` 全绿（面板在叠加层之上）
- 状态：待最终审查
- 负责会话：overlay-top-layer（local 会话，worktree overlay-top-layer-f4bd40）
- 基准版本：159.0.8154.13（前端 REVISION 3d48567）
- 开始：2026-11-30　最后更新：2026-12-01

## 复现与截图

截图不入库。测试页就是 `overlay-top-layer.conformance.test.ts` 的 `PAGE`（视口 800×500）：一个 grid，盖住它的不透明 popover，带 grid 和隔离用元素的模态 dialog，全屏的 grid。对照截图由该测试生成：同一页先让 Chrome 画（`Overlay.setShowGridOverlays` / `Overlay.highlightNode`），再让我们画，逐像素比。

## 实测结果（无头 Chrome for Testing 159.0.8154.13）

- 常驻叠加层与悬停高亮都画在不透明 popover、模态 dialog（含 backdrop）、全屏元素之上。
- 根元素 `zoom: 1.5`、`transform: translate(…)`、`filter`，页面滚动 15px 时，叠加层画在元素的实际位置，不随根元素的变换再偏移或缩放。
- 模拟视觉缺陷（`Emulation.setEmulatedVisionDeficiency`）时叠加层不被滤色：achromatopsia 下 `rgba(0,160,0,.6)` 的高亮在白底上仍是 `rgb(102,198,102)`。
- 模态 dialog 打开时，隔离模式的手柄照样能拖动调整元素大小；Chrome 把尺寸写成 `width: …px !important`。
- 半透明高亮色与我们混色不同（无顶层元素时也一样），对照测试改用不透明色，只比位置与层级。

## 差异

由 overlay-grid 卡移来，适用于所有叠加层（用户 2026-11-30 决定另开）。

### 顶层元素遮挡叠加层
- Chrome：见「实测结果」：叠加层在 popover、模态 dialog、全屏元素之上。
- 我们（原）：各层是普通的 fixed 层加最大 z-index，顶层元素总在它之上。
- 用户可感知：在打开的模态对话框、popover、全屏元素里检查元素时看不到叠加层（对照测试改前这 6 例全失败，e2e `overlay-panel` 改前 2 例失败）。
- 能否做、成本：能，中。
- 做错的代价：中：会和页面自己的顶层元素互动，可改回。
- 推荐：做。
- 处理：已按推荐
- 决定：做了（385201be、7f4d27ca）。共用模块 `core/top-layer.ts`（由视觉缺陷遮罩的 `raise()` 抽出）：每层是 shadow host 里的 manual popover（toggle 事件不出 shadow root），页面开顶层元素（toggle、fullscreenchange、dialog 的 open 属性）或拿走、移动我们的层时，按层级依次重新 show，再把我们自己的 popover（面板）重新 show；每帧至多一次。层级从低到高（现 `core/top-layer.ts` 的 RANK）：视觉缺陷遮罩（vision）、隔离手柄（tools）、高亮层（highlight）、高亮的绘制 iframe（highlightDrawing）、常驻叠加层的绘制 iframe（drawing）、铰链与刘海（device）、视口尺寸标签（viewportSize）、布局偏移区域（layoutShifts）、帧率面板（fpsMeter），面板最上。页面拿走层的宿主后由 `raise()` 放回时调 `TopLayer.onBack`，绘制层当场重画（2026-12-01，review-frames-drawing 卡 D3）；`keepOnTop` 在页面没有根元素时不再抛错（D1）。

### 视觉缺陷模拟给叠加层滤色
- Chrome：叠加层不被滤色（见「实测结果」）。
- 我们（原）：遮罩在顶层里，叠加层在它之下，被一起滤色。
- 用户可感知：开着视觉缺陷模拟时，高亮、grid 颜色变了。
- 能否做、成本：能，随上一条：遮罩排在最低层级。
- 做错的代价：低。
- 推荐：做。
- 处理：已按推荐
- 决定：做了（7f4d27ca），e2e `overlay-panel` 与对照测试覆盖。

### 根元素的 zoom、transform、filter 让叠加层错位
- Chrome：叠加层不受影响（见「实测结果」）。
- 我们（原）：各层插在 `<html>` 下，`transform` 让 fixed 改为相对 `html` 定位，`zoom` 与层自身的相乘。`filter` 实测不影响（根元素的 filter 不改 fixed 的包含块），原卡的推断不成立。
- 用户可感知：对照测试改前 zoom 下常驻、transform 下常驻与悬停错位；filter 两例改前就通过。
- 能否做、成本：能：顶层元素不受 `html` 的变换影响；`zoom` 照继承，每次绘制把层的 zoom 设为根元素 `currentCSSZoom` 的倒数（`unzoom()`），宿主 `zoom: 1`。
- 做错的代价：低。
- 推荐：随「顶层元素遮挡叠加层」一起做。
- 处理：已按推荐
- 决定：做了（7f4d27ca）。根元素 zoom 下悬停高亮的 padding、content 盒仍偏，是 `DOM.getBoxModel` 没乘祖先 zoom，另开 dom-box-model-zoom 卡，对照测试那一例标 todo（e1fdbbd7）；该卡已修复（e69feb92、08e92c15），todo 已去掉、该例通过（14cf60cb），CHANGELOG 的偏差括注已删（cd60bde9）。

### 模态 dialog 打开时隔离模式手柄失效
- Chrome：手柄照样能拖（见「实测结果」）。
- 我们（原）：手柄是我们层里的 div，模态 dialog 打开时 dialog 之外一切 inert（HTML 规范），顶层里的我们的层也一样，收不到指针事件。
- 用户可感知：只有直接发 CDP 的脚本用得到隔离模式（前端无入口，见 overlay-others 卡）。
- 能否做、成本：部分能：拖拽改在 window 捕获阶段按坐标命中手柄，约 40 行；手柄的调整大小光标在 inert 时显示不出（命中测试跳过 inert 节点，实测 `elementFromPoint` 落在 dialog 上），页面 JS 做不到。
- 做错的代价：低。
- 推荐：做能做的，光标写进 limitations。
- 处理：已按推荐
- 决定：做了（589e0291）；光标写进 limitations（7be6c23c）。Chrome 写 `!important` 而我们不写，归 overlay-others 卡（已写进）。

### 页面看得到的我们的层
- Chrome：叠加层不在 DOM 里。
- 我们：根元素末尾有我们的元素，每层一个（`data-devtools-anywhere` 标名，open shadow root）；DOM 查询、MutationObserver 看得到；grid、flex 的 iframe 在 shadow root 里，不再计入 `window.length`、`frames`（实测为 0），toggle 事件不出 shadow root。
- 推荐：写进 limitations（原本就写了单个 iframe 的情形，改成现状）。
- 处理：已按推荐
- 决定：已写（7be6c23c）。

## 进度

- 下一步：用户最终审查；主会话 cherry-pick 合入 dev/0.6.0
- 卡住：无
- 已完成：多角度复审（正确性与生命周期、测试对照 Chrome、性能与页面干扰、文档与提交）一轮，返工（9c50f234、a367fe92、b251ac82）后复审无问题；其他未认领叠加层卡片行号已同步（5c255e55），overlay-flex、overlay-grid 已通知负责会话；改前基线：对照测试 12 例、e2e 2 例失败，改后全过（当时 1 例 todo，已由 dom-box-model-zoom 卡解决）；对照测试（5f3fa445，其正文「all but one fail」不准，实为 filter 两例改前就通过；修正 e1fdbbd7）；共用顶层模块与视觉遮罩迁入（385201be）；各叠加层入顶层（7f4d27ca）；模态下隔离手柄（589e0291）；limitations（7be6c23c）；新卡 dom-box-model-zoom
