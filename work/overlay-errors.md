# overlay-errors

- 目标：修掉叠加层里现在就会报错或停摆的几处：WCO 命令未注册、`DOM.getContainerForNode` 未注册、铰链缺 `rect` 时重画抛错与宽高为 0 时画不出
- 验收：各条对应的对照测试全绿（`overlay-tools.conformance.test.ts` 扩充，或实测时另定）；前端操作这些入口时控制台不再报错
- 状态：待最终审查（已合入 dev/0.6.0，2026-11-30）
- 负责会话：overlay-errors（分支 claude/overlay-errors-a3f198）
- 基准版本：159.0.8154.13
- 开始：2026-11-30　最后更新：2026-11-30

## 复现与截图

截图不入库，只记生成步骤；随时可在无头 Chrome for Testing（基准版本）下重新生成。

- 测试页：<实测时补>
- Chrome 截图：<实测时补>
- 我们的截图：<实测时补>

## 差异

以下三条由 overlay-others 卡移来（用户 2026-11-30 决定单独先修，不等绘制路线拍板）。

### 容器查询：Styles 面板的容器框
- Chrome：<待实测>。源码：Styles 面板 @container 规则头的容器链接靠 `DOM.getContainerForNode` 找容器（`fe/panels/elements/StylePropertiesSection.ts:1117, 1231`）；悬停链接时以 `container-outline` 模式发 `highlightNode`，不给四个盒的颜色，开 `showInfo`，另给 `containerQueryContainerHighlightConfig.containerBorder`（虚线）（`fe/panels/elements/components/QueryContainer.ts:131`，`fe/core/sdk/OverlayModel.ts:578, 799-806`）；叠加层把它画在节点高亮里（`io/tool_highlight.ts:203-207`）
- 我们：两头都缺。`DOM.getContainerForNode` 没注册，回 -32601（`agent/core/session.ts:177`），前端对 -32601 记一条 console.error（`fe/core/protocol_client/InspectorBackend.ts:661-666, 710-711`），链接不出现；即使有，`highlightNode` 也不看 `containerQueryContainerHighlightConfig`，只画四个盒和标签（`overlay/overlay.ts:150-174`）
- 用户可感知：选中受 @container 规则影响的元素：Styles 面板里该规则头没有容器链接，每条这样的规则在前端控制台留两条错误（读代码得出）。Chrome 一侧 <待实测>
- 能否做、成本：能（估计 60–120 行）。`getContainerForNode` 的 `containerName`、`physicalAxes`、`logicalAxes` 对得上 `findContainer` 的名字和轴（我们报给前端的 `CSSContainerQuery` 就是用 `queriedAxes` 算的，`agent/domains/css/matching/rule-view.ts:116-125`）；`queriesScrollState`、`queriesAnchored` 要另看。容器框复用 `drawContainer`。这是 DOM 域的命令，不在叠加层里
- 做错的代价：低到中：找错容器，链接指向错的元素；可改回
- 推荐：做，理由：前端遇到 @container 规则就调用，现在每次都留错误。可拆出去（见进度）
- 处理：<待定>
- 决定：


### 铰链
- Chrome：<待实测>。协议：`contentColor` 缺省为「a dark color」，`outlineColor` 缺省透明（`pdl/Overlay.pdl:225-233`）。绘制在 C++，待对照源码
- 我们：画一个 SVG rect（`overlay/tools.ts:330-338`）：
  - 不给 `contentColor` 就不填（`css()` 返回空串，13-14 行），与协议的缺省不同
  - 宽或高为 0 时 SVG 的 rect 不渲染，填充、描边都没有
  - 描边是 SVG 默认的 1px
  - `hingeConfig` 缺 `rect`（协议必填）也照收，下一帧 `draw()` 解构 `hinge.rect` 抛错，常驻层的重画循环就此停掉，错误作为未捕获异常落到页面里（330-331、355 行）
- 用户可感知：shell 模式的设备模式：默认列出的 Pixel 9 Pro Fold、Galaxy Z Fold 6 的展开姿态（spanned）正是宽或高为 0、只靠 `outlineColor` 显示的铰链（`fe/models/emulation/EmulatedDevices.ts:1776-1804, 1831-1859`），我们看不到折痕；Surface Duo（默认不列出）34px 宽的铰链能画出。与 Chrome 的差别 <待实测>
- 能否做、成本：能，小（估计 10–20 行）
- 做错的代价：低
- 推荐：做，理由：默认设备列表里就有，改动小
- 处理：<待定>
- 决定：


### 窗口控件叠加层（Window Controls Overlay）
- Chrome：<待实测>。源码：叠加层按平台在视口顶部画假的标题栏按钮（`io/tool_window_controls.ts:48-65`，`io/tool_window_controls.css:7-105`）：Windows 238×33、Linux 196×34，靠右，图标为 chevron、ellipsis、最小化、最大化、关闭；Mac 左边 74×40 的红黄绿三个圆点、右边 100×40；底色取 `themeColor`，图标色按对比度选。后端在绘制之外还做不做别的，待对照源码
- 我们：`Overlay.setShowWindowControlsOverlay` 没注册（`agent/domains/stubs.ts` 也没有），回 -32601「'Overlay.setShowWindowControlsOverlay' wasn't found」（`agent/core/session.ts:177`），前端记 console.error
- 用户可感知：Application > Manifest：manifest 的 `display_override` 含 `window-controls-overlay` 时出现「Emulate `Window Controls Overlay`」勾选框和平台下拉（`fe/panels/application/AppManifestView.ts:863-910, 1011-1042, 1538-1551, 1708-1723`）；勾上后，页面有同源样式表时前端改写其中 `env(titlebar-area-*)` 的回退值（`fe/core/sdk/OverlayModel.ts:562-571, 954-1006`），用到这些值的布局会变，但页面上没有按钮条
- 能否做、成本：能（估计 80–120 行）：照 `io/tool_window_controls.*` 的 DOM 和 CSS 在叠加层里画（图标是 data: PNG 做的 mask，几 KB）；不进探针
- 做错的代价：低
- 推荐：做，理由：前端有入口，现在是未注册的错误
- 处理：<待定>
- 决定：


## 进度

- 下一步：实测三条的 Chrome 行为，写成会失败的对照测试
- 卡住：无
- 已完成：无
