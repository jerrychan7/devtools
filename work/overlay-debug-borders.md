# overlay-debug-borders

- 目标：`Overlay.setShowDebugBorders` 等 Rendering 面板用的 Overlay 命令与 Chrome 159 一致（至少不报「wasn't found」）
- 验收：<待定>
- 状态：进行中
- 负责会话：overlay-debug-borders（overlay-debug-borders-9e5565）
- 基准版本：159.0.8154.13（前端 REVISION 3d48567）
- 开始：2026-12-01　最后更新：2026-12-01

由 overlay-others 卡发现（2026-11-30），不在其范围内。

## 差异

### setShowDebugBorders 未注册
- Chrome：159.0.8154.13 实测返回成功
- 我们：报 -32601「wasn't found」
- 用户可感知：Rendering 面板勾选 Layer borders 时，前端控制台有错误
- 能否做、成本：能返回成功（页面画不出合成层边框，按「做不到、没做、部分能做」判断）；同类命令（setShowFPSCounter、setShowPaintRects、setShowLayoutShiftRegions、setShowScrollBottleneckRects、setShowWebVitals）一并核对
- 做错的代价：低
- 推荐：先列出 Rendering 面板发的全部命令，逐条实测
- 处理：<待定>
- 决定：
