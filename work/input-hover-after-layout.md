# input-hover-after-layout

- 目标：页面在鼠标下变化（无移动）后，悬停与边界事件的时机与 Chrome 159 一致
- 验收：`packages/devtools-anywhere/src/cdp-agent/domains/input/input-boundary.conformance.test.ts` 加入「变化后不移动、等一帧」的对照用例并全绿
- 状态：未开始
- 负责会话：<未领取>
- 基准版本：<开工时填>
- 开始：<未开始>　最后更新：2026-12-01

由 review-input 卡实测时发现（2026-12-01），不在其范围内。

## 复现与截图

无截图。对照测试里把 inPage 改动后的下一次移动放到与上一次不同的点：Chrome 有时在移动到达前已按上一点发出边界事件（坐标是上一点），我们要等下一次移动。

## 协议字段对照

无新增字段，沿用 `work/final-review/input/input-pointer-leave.md` 的对照。

## 差异

### 页面变化后 Chrome 不等移动就更新悬停
- Chrome：悬停元素或其祖先被移除/移动、或鼠标下的布局变了之后，Chrome 会在之后的某一帧按上一次鼠标位置派发边界事件（坐标为上一点）；是否赶在下一次 `Input.dispatchMouseEvent` 之前取决于时机（实测 159：`a hovered element's ancestor moved elsewhere` 与 review-input 的几个用例在部分运行里出现）。另见：页面重建后紧接的一次移动，其边界事件可能晚于命令返回才到页面
- 我们：只在下一次输入时按新位置处理
- 用户可感知：页面变了而鼠标不动时，悬停样式/mouseenter 晚到下一次移动
- 能否做、成本：能，中：观察到悬停链上的变化或布局变化后，在下一帧按上一点重做命中测试与边界事件
- 做错的代价：低
- 推荐：做，先实测 Chrome 的触发条件（移除、移动、仅布局变化）与帧时机
- 处理：待拍板
- 决定：

## 进度

- 下一步：实测触发条件与时机
- 卡住：无
- 已完成：无
