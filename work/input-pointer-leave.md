# input-pointer-leave

- 目标：`Input.dispatchMouseEvent` 把指针移出视口时，页面收到的事件与 Chrome 159 一致
- 验收：<待定，建议扩充 input 域的对照测试>
- 状态：进行中
- 负责会话：input-pointer-leave
- 基准版本：159.0.8154.13
- 开始：2026-12-01　最后更新：2026-12-01

由 overlay-others 卡的隔离模式实现时发现（2026-11-30），不在其范围内。

## 差异

### 指针移出视口
- Chrome：只给页面发 out（mouseout/pointerout 等），没有 move
- 我们：`domains/input/input.ts` 发 over 加 move，顺序也不同（`overlay/overlay-isolation.conformance.test.ts` 的出窗口用例因此只比尺寸）
- 用户可感知：只有直接发 CDP 拖到视口外的脚本
- 能否做、成本：能，估计小
- 做错的代价：低
- 推荐：先实测完整的事件序列再改
- 处理：<待定>
- 决定：

### 视口外的事件目标
- Chrome：视口外的鼠标事件发给 html
- 我们：发给 document（overlay-others 隔离测试发现，2026-11-30）
- 推荐：随本卡一起实测修
- 处理：<待定>
- 决定：
