# input-hover-lifecycle

- 目标：悬停与按下状态在节点移除、文档替换、触摸与鼠标切换时，页面收到的事件与 Chrome 159 一致
- 验收：<待定，扩充 `input-boundary.conformance.test.ts`>
- 状态：未开始
- 负责会话：<未领取>
- 基准版本：<开工时填>
- 开始：<未开始>　最后更新：2026-12-01

由 input-pointer-leave 卡复审时发现（2026-12-01），都未实测，不在其范围内。`domains/input/input.ts`。

## 差异

### 悬停的元素被移除
- Chrome：未实测（推测把悬停移到仍在文档里的祖先）
- 我们：`hovered` 留着已移除的节点；下次移动时 `ancestry` 到不了 document，enter 从 document 起重发，out/leave 发给已移除的节点
- 推荐：先实测
- 处理：<待定>
- 决定：

### 按住时 iframe 被移除或导航
- Chrome：未实测
- 我们：input-pointer-leave 起不再捕获到已断开的文档（`pressed.isConnected`），改按命中处理；是否与 Chrome 一致未测
- 推荐：实测后定
- 处理：<待定>
- 决定：

### 触摸与鼠标共用 `pressed`
- Chrome：未实测
- 我们：触摸中途关掉触摸模拟，`pressed` 残留，下一次带按键的移动被捕获到触摸元素的文档；点按的 touchend 会清掉仍按着的鼠标按下；点按在视口外松开时 `hover([target])` 可能把 iframe 内元素放在顶层位置；触摸的 pointerenter/leave 只走被触元素自己的文档，不经过外层的 iframe 元素
- 推荐：先实测
- 处理：<待定>
- 决定：

## 进度

- 下一步：实测
- 卡住：无
- 已完成：无
