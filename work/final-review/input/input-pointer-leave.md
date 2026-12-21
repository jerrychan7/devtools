# input-pointer-leave

- 目标：`Input.dispatchMouseEvent` 把指针移出视口（及相关的边界事件、视口外输入、拖动捕获、页面变化时的悬停与按下）时，页面收到的事件与 Chrome 159 一致
- 验收：`packages/devtools-anywhere/src/cdp-agent/domains/input/input-boundary.conformance.test.ts` 全绿；`input*.conformance.test.ts`、`overlay/overlay-isolation.conformance.test.ts` 不回归（出窗口用例改为连事件一起比）
- 状态：待最终审查
- 负责会话：input-pointer-leave
- 基准版本：159.0.8154.13
- 开始：2026-12-01　最后更新：2026-12-01

由 overlay-others 卡的隔离模式实现时发现（2026-11-30），不在其范围内。

## 复现与截图

无截图。事件序列由对照测试直接比对：`node --test packages/devtools-anywhere/src/cdp-agent/domains/input/input-boundary.conformance.test.ts`（需先 `pnpm build`）。

## 协议字段对照

| 字段 | 前端何时发 | 我们 |
|---|---|---|
| `Input.dispatchMouseEvent` `type` | 投屏的鼠标操作 | 支持（mouseMoved / mousePressed / mouseReleased / mouseWheel） |
| `x`、`y` | 同上 | 支持；视口外按下文各条处理 |
| `button` | 同上 | 支持；决定拖动是否被捕获（见「拖动捕获」） |
| `buttons` | 同上 | 支持；缺省时取 `button` 对应的位（`input.ts` mouseMoved） |
| `clickCount`、`modifiers`、`deltaX`、`deltaY` | 同上 | 支持（本卡未改） |
| `pointerType`、`force`、`tilt*`、`twist`、`tangentialPressure` | 前端不发 | 忽略（本卡未改） |

## 差异

### 指针移出视口
- Chrome：只发 out 和 leave（pointer 先、mouse 后；leave 从元素一路到 document，relatedTarget 为 null），没有 over、move；之后在视口外再移动什么都不发。与是否带 buttons 无关。同源 iframe 里移出时，iframe 文档先收到它的 out/leave，再到顶层文档（实测 159）
- 我们：原来发 over（目标 document）加 move
- 用户可感知：只有直接发 CDP 拖到视口外的脚本
- 能否做、成本：能，小
- 做错的代价：低
- 推荐：做
- 处理：已按推荐（5a104d5f）
- 决定：按实测实现

### 视口外的事件目标
- Chrome：视口外的按下、松开发给顶层 html；视口外的滚轮不到页面（实测 159）
- 我们：原来发给 document，滚轮也发
- 推荐：做
- 处理：已按推荐（5a104d5f）
- 决定：按实测实现

### enter / leave 事件
- Chrome：边界变化时按 pointerout、pointerleave（由内向外到共同祖先，离开文档时含 document）、pointerover、pointerenter（由外向内），再同样一组 mouse 事件；同源 iframe 文档同样。祖先沿扁平树（slot、shadow 树里的外层元素也收到，review-input 实测）。只在节点上加过 enter/leave 监听器的文档里派发，window 上的不算（实测 159）
- 我们：原来完全不发 enter/leave
- 用户可感知：页面用 mouseenter/mouseleave 做悬停效果的，投屏操作时不生效
- 能否做、成本：能；但页面看不到 `addEventListener` 加的监听器，无法照 Chrome 只在有监听器时派发
- 做错的代价：低
- 推荐：做，监听器条件写进 limitations
- 处理：已按推荐（5a104d5f；limitations 59b59807）
- 决定：总是派发；只在 window 上监听的页面会比 Chrome 多收到，已写进 limitations

### 拖动捕获
- Chrome：带 `button` 的移动（按下之后）被捕获到按下所在的文档：在该文档内命中、不进入其子 iframe（同源），离开该文档或视口时发给其根元素，外层文档不变；按下在同源 iframe 里时松开也被捕获（点击落在 iframe 的 html），按下在顶层时松开照常命中；跨源 iframe 仍收到拖到其上的移动（实测 159）。移动不带 `button` 时不捕获，移出视口即离开页面
- 我们：原来不捕获，视口外发给顶层 document
- 推荐：做
- 处理：已按推荐（5a104d5f）
- 决定：按实测实现

### 移动的 buttons 缺省值
- Chrome：移动不带 `buttons` 时取 `button` 对应的位，与是否有按下无关（实测 159）
- 我们：原来有按下就当左键按住
- 推荐：做
- 处理：已按推荐（5a104d5f）
- 决定：按实测实现

### 触摸模拟的边界事件
- Chrome：触摸的指针在 pointerover 后有 pointerenter（由 document 向内），pointerout 后（抬起或滚动取消）有 pointerleave；点按的兼容鼠标事件从「无悬停」开始（之前的鼠标悬停不发离开事件），点在视口外时进入 html 后又离开页面（实测 159，`input.conformance.test.ts` 的触摸用例）
- 我们：原来没有 pointerenter/leave，兼容鼠标事件从之前的悬停开始
- 推荐：做
- 处理：已按推荐（5a104d5f）
- 决定：按实测实现

### 悬停的元素被移除
- Chrome：悬停元素或它的任一祖先被移除（移到别处、放回原父节点也算）时，悬停元素不收 out，由最外层被移除节点当时的父节点接替；leave 从它起，下一个 over 的 relatedTarget 是它，即使鼠标又回到它本身（`over box < box`），仍在鼠标下的元素随后重新收到 over 与 enter。同源 iframe 里也一样；被移除的 iframe 里的文档不再收到任何事件（实测 159）
- 我们：原来留着已移除的节点，下次移动时向它发 out，再从 document 起重发 enter。现在用一个 MutationObserver（浏览器原生构造）观察正在悬停的文档与悬停目标所在的 shadow 根（封闭的也算），按记录顺序在各悬停当时的祖先链上重放移除；边界事件监听器中途的移除也算（review-input）
- 推荐：做
- 处理：已按推荐（20a52579、ff363521、9fa30733；shadow 树 4af5ff56、5851d352；顺序与监听器中途的移除 d88c36b7）
- 决定：按实测实现

### 按住时页面变了
- Chrome：拖动捕获的是按下所在的 frame，与节点无关：按下的元素被移除后照常捕获；iframe 导航后捕获到新文档；iframe 被移除后解除，之后按命中处理（实测 159）
- 我们：原来按节点所在文档捕获，复审时又加的 window 和 isConnected 判断在前两种情形下会解除捕获
- 推荐：做
- 处理：已按推荐（20a52579）
- 决定：按实测实现

### 触摸与鼠标的状态
- Chrome：pointer 和 mouse 的悬停各自记录，点按的兼容鼠标事件只动鼠标的；触摸一开始就把鼠标的悬停清空（不发事件）；兼容事件在 mousedown 前有 mousemove（视口外的点按在离开页面前）；触摸的按下不算鼠标按下，触摸模拟中途关掉后鼠标松开不产生 click；触摸的 pointerenter/leave 只在被触元素自己的文档里，外层的 iframe 元素没有（实测 159）
- 我们：原来两者共用一份悬停和按下，没有兼容 mousemove
- 推荐：做
- 处理：已按推荐（20a52579）
- 决定：按实测实现

### shadow 树里的输入
- Chrome：鼠标输入发给 shadow 树（开放或封闭）里鼠标下的元素，页面的 window 看到的是宿主；那里被移除的悬停元素由宿主接替（实测 159）
- 我们：原来命中测试不进 shadow 树，输入一律发给宿主，shadow 树里的监听器收不到；移除也观察不到
- 推荐：做
- 处理：已按推荐（4af5ff56、5851d352）
- 决定：按实测实现；`hitPath` 加 `intoShadows`，只有 Input 用。slot 进 shadow 树的 light 元素照旧命中它本身；按下 shadow 树里不可聚焦的元素时聚焦可聚焦的宿主；宿主被移除时悬停交给宿主的父节点（都实测）

### shadow 树里的同源 `<embed>`
- Chrome：鼠标输入送进 embed 的文档（实测 159）
- 我们：页面拿不到 shadow 树里 embed 的窗口（不在 `window[i]`，没有 `contentWindow`，`getSVGDocument()` 为 null，实测），输入只能发给 embed 元素
- 能否做：做不到
- 推荐：写进 limitations
- 处理：已按推荐（limitations 的「`<embed>` in a shadow tree」一条）
- 决定：写进 limitations

### 触摸转发进跨源 iframe
- Chrome：在跨源 iframe 里的触摸也让父页面的鼠标悬停重新开始，之后父页面的移动收到 `mouseover parent < null`（实测 159）
- 我们：原来不清空父页面的鼠标悬停
- 推荐：做
- 处理：已按推荐（b48050be）
- 决定：按实测实现

## 进度

- 下一步：用户最终审查；主会话合入 dev/0.6.0
- 卡住：无
- 已完成：第一轮（35cde948–798104b0）；并回 input-hover-lifecycle（78e01432–13dfed6d）；按用户要求把推迟的三条实测处理（7dba00cf–5851d352）：shadow 树里的输入已实现，触摸转发进跨源 iframe 已实现，shadow 树里的 embed 写进 limitations；三轮复审到无问题
- 审查返工：2026-12-01 审查的 12 条由 review-input 卡处理（7f27d9fa、d88c36b7），见该卡；本卡的提交号均已在 dev/0.6.0 上（核对过）
- 内容去处：limitations（enter/leave 不看监听器；shadow 树里 embed 的输入）；CHANGELOG 一条；roadmap 无；各差异的决定在 5a104d5f、20a52579、9fa30733、4af5ff56、5851d352 等提交正文
