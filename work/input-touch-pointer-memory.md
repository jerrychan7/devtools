# input-touch-pointer-memory

- 目标：触摸模拟中，连续几次触摸之间指针的边界事件与 Chrome 159 一致
- 验收：`packages/devtools-anywhere/src/cdp-agent/domains/input/input-boundary.conformance.test.ts` 加入连续点按（中间页面变化）的对照用例并全绿
- 状态：未开始
- 负责会话：<未领取>
- 基准版本：<开工时填>
- 开始：<未开始>　最后更新：2026-12-01

由 review-input 卡实测时发现（2026-12-01），不在其范围内。

## 复现与截图

无截图。在 `input-boundary.conformance.test.ts` 里连续调用 `tap`（中间重建页面），对比 pointerover 的 relatedTarget 与 pointerenter 的个数。

测试注意：- Chrome 里中键按下会进入自动滚动，其后的触摸模拟失效；按住时 iframe 被放回后松开，之后的触摸也不再算点按。点按用例要放在这类用例之前。

## 协议字段对照

无新增字段，沿用 `work/final-review/input-pointer-leave.md` 的对照。

## 差异

### 触摸指针记得上一次触摸的位置
- Chrome：抬起后虽发了 pointerout/pointerleave，下一次触摸的 pointerover 的 relatedTarget 仍是上一次触到的元素（被移除时是它的接替者，如 body），pointerenter 只发到与它不共有的祖先（实测 159）
- 我们：每次触摸都从「无悬停」开始，relatedTarget 为 null，pointerenter 从 document 起
- 用户可感知：只有逐个比对触摸 pointer 事件的页面
- 能否做、成本：能，小：给触摸指针单独留一份悬停，按移除记录接替
- 做错的代价：低
- 推荐：做，先补实测（跨文档、跨 iframe、取消滚动后）
- 处理：待拍板
- 决定：

### 触摸开始时鼠标悬停是否清空
- Chrome：input-pointer-leave 实测「触摸一开始就清空鼠标悬停」；review-input 里视口边缘点按的一次运行中，点按的兼容事件却是 `mouseout box < frame`（未清空）。两者条件差别未查明
- 我们：总是清空
- 用户可感知：只有比对点按前后鼠标边界事件的页面
- 能否做、成本：能，小（查明条件后改清空时机）
- 做错的代价：低
- 推荐：做，先补实测查明条件
- 处理：待拍板
- 决定：

### 视口外抬起的触摸
- Chrome：位移在点按阈值内、抬起点在视口外时，有时不算点按（实测 3 次里 1 次）；算点按时兼容事件落在视口内的点（3 抬到 -5 落在 2，8 抬到 -1 落在 4），具体由手势识别决定
- 我们：总算点按，落在离抬起点最近的视口内的点
- 用户可感知：几乎不可感知（视口边缘几像素内抬出）
- 能否做、成本：Chrome 本身不稳定，无法稳定对照
- 做错的代价：低
- 推荐：不做（时机相关，无法稳定对照），留作记录
- 处理：待拍板
- 决定：

### 点按的兼容事件落在跨源 iframe 上
- Chrome：未实测；按进程路由推断应送进 iframe 的进程（需实测确认）
- 我们：触摸在本页开始、在跨源 iframe 上方抬起（或视口外抬起、最近的视口内点在其上）时，兼容鼠标事件与 click 发给本页的 iframe 元素，并把它记为鼠标悬停（review-input 复审发现，原就如此）
- 用户可感知：极少：在 iframe 边缘从外拖入抬起的点按
- 能否做、成本：能，小：兼容事件经 `forward()` 送进 iframe 的代理
- 做错的代价：低
- 推荐：做，先实测
- 处理：待拍板
- 决定：

### 触摸的 pointerId
- Chrome：Blink 的 PointerEventFactory 给每次新触摸分配下一个 id（159 源码 `pointer_event_factory.cc`；未实测）
- 我们：触摸的 pointer 事件与点按的 click 固定 `pointerId: 2`
- 用户可感知：极少：按 pointerId 区分连续触摸的页面
- 能否做、成本：能，小
- 做错的代价：低
- 推荐：做，先实测
- 处理：待拍板
- 决定：

## 进度

- 下一步：补实测
- 卡住：无
- 已完成：无
