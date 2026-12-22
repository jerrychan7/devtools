# input-hover-after-layout

- 目标：页面在鼠标下变化（无移动）后，悬停与边界事件的时机与 Chrome 159 一致
- 验收：`packages/devtools-anywhere/src/cdp-agent/domains/input/input-boundary.conformance.test.ts` 加入「变化后不移动、等一帧」的对照用例并全绿
- 状态：待最终审查
- 负责会话：input-hover-after-layout
- 基准版本：159.0.8154.13
- 开始：2026-12-21　最后更新：2026-12-21

由 review-input 卡实测时发现（2026-12-01），不在其范围内。

## 复现与截图

无截图。对照用例在 `input-boundary.conformance.test.ts`（「the hover follows …」几条、帧时机、影子树、顶层滚动）与 `input-oopif.conformance.test.ts`（最后一条）。

## 协议字段对照

无新增字段，沿用 `work/final-review/input/input-pointer-leave.md` 的对照。

## 差异

### 页面变化后 Chrome 不等移动就更新悬停
- Chrome（159 实测）：排版、移除、滚动后，按上一次鼠标指令的点（wheel、tap 不算）重新命中测试，只发边界事件，不带修饰键，按住的按键照旧，拖动按捕获处理；排版/移除在排版那一帧的下一帧开头（rAF 回调前，偶尔已在第一帧），滚动在 scroll 事件之前；只改样式（pointer-events、visibility）和合成线程上的 transform 动画不触发；两者之间来一条鼠标指令则不再补发；触摸模拟打开时照样按上一鼠标点进行
- 我们（之前）：只在下一次输入时按新位置处理
- 处理：做（推荐项直接按推荐）
- 决定：在引起排版的变化（DOM/属性/文本、加载、字体、过渡与动画、脚本动画）之后的下一帧之后重取悬停，滚动/视口尺寸变化立即取；动画进行时每帧取。JS 看不到排版与帧内步骤的差异写进 limitations（screencast 节）

## 进度

- 下一步：用户最终审查
- 卡住：无
- 已完成：2119b57d（limitations）、6ea28b48（实现与对照测试、CHANGELOG）、be0f3781 与 ba9b0e4d（复审返工）；内容转去：做了什么 → CHANGELOG；为什么 → 提交正文；JS 做不到的 → docs/limitations*.md；roadmap 无
