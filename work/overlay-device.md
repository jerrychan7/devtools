# overlay-device

- 目标：刘海叠加层（`setShowDisplayCutout`）与 Chrome 一致（铰链、窗口控件在 overlay-errors）；前端无入口，排在有入口的卡之后
- 验收：新建 `overlay-device.conformance.test.ts` 全绿
- 负责会话：<未领取>
- 基准版本：<开工时填>
- 开始：<未开始>　最后更新：2026-11-30

由 overlay-others 拆出（用户 2026-11-30）。测试页、截图办法与协议字段对照见 overlay-others 卡（拆分时共用，开工时把本卡相关的抄过来）。绘制采用路线 B（用户 2026-11-30）：由 overlay-drawing 卡把 Chrome 的 inspector_overlay 包接进页面，本卡只算几何数据交给它画；绘制类改动等 overlay-drawing 完成再做。

路径缩写：`agent/` = `packages/devtools-anywhere/src/cdp-agent/`，`overlay/` = `agent/domains/overlay/`，`support/` = `packages/devtools-anywhere/test-support/`；`fe/` = `devtools-frontend.ignore/devtools-frontend/front_end/`，`io/` = `devtools-frontend.ignore/devtools-frontend/inspector_overlay/`（Chrome 叠加层页面的绘制 JS，随 Chrome 发布；路径和盒子由 Blink 的 C++ 算好传给它），`pdl/` = `devtools-frontend.ignore/devtools-frontend/third_party/blink/public/devtools_protocol/domains/`。后三者在本地前端 checkout 里，行号以 `REVISION` 3d48567555b6 为准。

## 差异

### 刘海（display cutout）
- Chrome：<待实测>。绘制在 C++，待对照源码。参数校验已有对照测试（`overlay/overlay-tools.conformance.test.ts:117-131`）
- 我们：四种形状自己画（`overlay/tools.ts:181-209`）：`circle` 只用 cx、cy、radius，不看 `rect`，cx、cy 当视口坐标；`notch` 的路径（上肩外弯、下角圆）是自拟的；缺省黑色，同协议（`pdl/Overlay.pdl:262`）
- 用户可感知：前端用不到。设备模式只在 `hostConfig.devToolsMobileSafeAreaEmulation.enabled` 时发带配置的命令（`fe/models/emulation/DeviceModeModel.ts:1012-1022, 1024-1027`），托管模式的 host config 没有这一项（`fe/core/host/InspectorFrontendHostStub.ts:386-398`），我们的入口也不改它（`packages/devtools-frontend/src/anywhere_app/anywhere_app.ts`），所以前端只发 `setShowDisplayCutout({})`。只有直接发 CDP 的脚本看得到
- 能否做、成本：能，小（估计 20–40 行，几何照实测改）
- 做错的代价：低
- 推荐：推迟到 roadmap，理由：前端无入口；实测若差别明显再顺手改
- 处理：<待定>
- 决定：


## 进度

- 下一步：等 overlay-drawing 接好绘制层；之后实测本卡各条，写成会失败的对照测试
- 卡住：等 overlay-drawing
- 已完成：无
