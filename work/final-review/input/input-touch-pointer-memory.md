# input-touch-pointer-memory

- 目标：触摸模拟中，连续几次触摸之间指针的边界事件与 Chrome 159 一致
- 验收：`packages/devtools-anywhere/src/cdp-agent/domains/input/input-boundary.conformance.test.ts` 加入连续点按（中间页面变化）的对照用例并全绿
- 状态：待最终审查
- 负责会话：input-touch-pointer-memory
- 基准版本：159.0.8154.13
- 开始：2026-12-21　最后更新：2026-12-21

由 review-input 卡实测时发现（2026-12-01），不在其范围内。

## 复现与截图

无截图。在 `input-boundary.conformance.test.ts` 里连续调用 `tap`（中间重建页面），对比 pointerover 的 relatedTarget 与 pointerenter 的个数。

测试注意：- Chrome 里中键按下会进入自动滚动，其后的触摸模拟失效；按住时 iframe 被放回后松开，之后的触摸也不再算点按。点按用例要放在这类用例之前。

## 协议字段对照

无新增字段，沿用 `work/final-review/input/input-pointer-leave.md` 的对照。

## 差异

### 触摸指针记得上一次触摸的位置
- Chrome：补测后不成立。每次触摸的 pointerover 都是 `< null`，pointerenter 从 document 起：连续点按、跨文档（顶层与同源 iframe 互换）、上次触到的元素被移除、滚动取消之后、触摸模拟开着连点或每次开关都一样（实测 159）。原先看到的「记得」来自前一个用例留下按住未抬起的触摸：Chrome 把下一次 touchStart 当成那次触摸的移动（见下「按住时关掉触摸模拟」）
- 我们：与 Chrome 一致
- 用户可感知：只有逐个比对触摸 pointer 事件的页面
- 能否做、成本：能，小：给触摸指针单独留一份悬停，按移除记录接替
- 做错的代价：低
- 推荐：做，先补实测（跨文档、跨 iframe、取消滚动后）
- 处理：已按推荐补实测，行为本就一致；补对照测试「each touch starts its pointer over」锁住。补测时发现滚动取消后的 pointercancel/pointerout/pointerleave 在 Chrome 里坐标为 0、buttons 为 0，已一并改
- 决定：不改行为，加对照测试；取消后的事件按实测改

### 触摸开始时鼠标悬停是否清空
- Chrome：条件查明：清空的不是触摸开始，而是 `Emulation.setTouchEmulationEnabled({enabled: true})`（已开着再开也清）；只清顶层文档的鼠标悬停（pointer 的悬停不动，iframe 文档各自保留），不发事件。触摸模拟一直开着时，连续点按的兼容事件从上一次的悬停出发（`mouseout inner < box`）。清空后点按的兼容事件不再让 iframe 文档离开；鼠标移动仍让「鼠标移进过」的 iframe 文档离开（实测 159）。`setEmitTouchEventsForMouse` 不清
- 我们：原来每次触摸开始都清空
- 用户可感知：只有比对点按前后鼠标边界事件的页面
- 能否做、成本：能，小（查明条件后改清空时机）
- 做错的代价：低
- 推荐：做，先补实测查明条件
- 处理：已按推荐
- 决定：改为打开触摸模拟时清空顶层鼠标悬停（`emulation/page-api/touch.ts` 通知 `input.ts`）；前端开关触摸时两条命令一起发，测试的我方一侧也改为两条一起发

### 视口外抬起的触摸
- Chrome：位移在点按阈值内、抬起点在视口外时，有时不算点按（实测 3 次里 1 次）；算点按时兼容事件落在视口内的点（3 抬到 -5 落在 2，8 抬到 -1 落在 4），具体由手势识别决定
- 我们：总算点按，落在离抬起点最近的视口内的点
- 用户可感知：几乎不可感知（视口边缘几像素内抬出）
- 能否做、成本：Chrome 本身不稳定，无法稳定对照
- 做错的代价：低
- 推荐：不做（时机相关，无法稳定对照），留作记录
- 处理：已按推荐；顺带修了我们一侧：兼容事件原来用抬起点（视口外）的坐标，现在用视口内最近点的坐标
- 决定：不跟 Chrome 的手势识别；记录留在 `input-boundary` 视口边缘用例与 `input-oopif` 跨边缘用例的注释里

### 点按的兼容事件落在跨源 iframe 上
- Chrome：推断不成立：兼容鼠标事件与 click 发给本页的 iframe 元素并记为鼠标悬停（之后鼠标移开时 `mouseout child`），与我们原来一致；但 mousedown 让 iframe 元素获得焦点，发两次 focus（实测 159）。反方向（iframe 里开始、抬到外面）兼容事件落在 iframe 页面视口内
- 我们：原来事件一致，焦点不给
- 用户可感知：极少：在 iframe 边缘从外拖入抬起的点按
- 能否做、成本：能，小：兼容事件经 `forward()` 送进 iframe 的代理
- 做错的代价：低
- 推荐：做，先实测
- 处理：已按推荐
- 决定：不转发；点按落在跨源 iframe 元素上时 focus 它，并按实测补第二个 focus 事件；`input-oopif` 加两个方向的对照测试

### 触摸的 pointerId
- Chrome：Blink 的 PointerEventFactory 给每次新触摸分配下一个 id（159 源码 `pointer_event_factory.cc`；已实测）
- 我们：触摸的 pointer 事件与点按的 click 固定 `pointerId: 2`
- 用户可感知：极少：按 pointerId 区分连续触摸的页面
- 能否做、成本：能，小
- 做错的代价：低
- 推荐：做，先实测
- 处理：已按推荐
- 决定：实测每次新触摸 id 加 1（同一页面的同源 iframe 共用计数，开关触摸模拟不重置），点按的 click 带该次触摸的 id；我们从 2 起每次 touchstart 加 1。对照测试比相对值（两侧累计的触摸数会因只跑我方的用例而不同）

### 按住时关掉触摸模拟
- Chrome：触摸按住（无 touchEnd）时关掉再打开触摸模拟，那次触摸仍在；下一次 touchStart 被当作它的移动（`pointermove` 原元素，随后 pointerout 在 0,0），不算点按（实测 159，补测时发现）
- 我们：开始一次新触摸
- 用户可感知：极少：投屏里按住时切换触摸开关
- 能否做、成本：能，小到中
- 做错的代价：低
- 推荐：推迟，记进 roadmap 的「触屏体验」
- 处理：已按推荐（roadmap）
- 决定：推迟

## 进度

- 下一步：用户最终审查
- 卡住：无
- 已完成：补实测（跨文档、同源与跨源 iframe、取消滚动、移除、触摸模拟开关），对照测试与实现（71064cf6）；复审两路（正确性与生命周期、测试与 Chrome 对照及文档），返工一处测试断言与注释后无问题；input*.conformance 全绿，lint、typecheck 通过
- 内容去处：CHANGELOG 一句；roadmap「触屏体验」记按住时关掉触摸模拟；各条决定与依据在本卡与提交正文；limitations 无（没有 JS 做不到的）
- 复审遗留（推测，未实测，低价值）：已获焦点的跨源 iframe 元素再被点按时 Chrome 发几次 focus
