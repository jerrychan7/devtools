# overlay-persistent-refind

- 目标：容器查询叠加层标出的后代、scroll-snap 叠加层画的 snap area，在页面变化后与 Chrome 一样当帧跟上，而不是每秒重找一次
- 验收：`overlay-container-query.conformance.test.ts`、`overlay-scroll-snap.conformance.test.ts` 中新增的「改动后下一帧就画出」对照测试全绿；大容器不造成长任务的现有测试仍过
- 状态：待最终审查
- 负责会话：overlay-persistent-refind
- 基准版本：159.0.8154.13
- 开始：2026-12-22　最后更新：2026-12-22

## 复现与截图

截图不入库，只记生成步骤。

- 测试页与做法：已写成两个对照测试（`overlay-container-query.conformance.test.ts`、`overlay-scroll-snap.conformance.test.ts` 末尾的「next frame」测试），对每种改动比较改动后下一帧 Chrome 与我们的截图

## 差异

### 被标出的后代与 snap area 最多晚一秒才跟上
- Chrome：叠加层每帧按当前布局重新生成（`local_frame_view.cc` prepaint → `InspectorOverlayAgent::PaintOverlayPage` → 工具的 Draw，159 源码），容器查询的后代、snap area 随之当帧更新。已实测（159）：新增、改 class、经 CSSOM 插入规则、删除后，下一帧即变
- 我们：后代与 snap area 每秒重找一次，大容器的后代分块重找（每帧最多 4 ms），要再晚几帧；它们的框每帧都跟（roadmap「常驻叠加层的剩余差距」）
- 用户可感知：页面增删元素、改样式后，叠加层最多晚一秒才变
- 能否做、成本：能，中：在 DOM 或样式变化（MutationObserver、样式表变化、媒体查询变化、resize）时标脏，下一帧重找；保持分块重找不造成长任务
- 做错的代价：低
- 推荐：做
- 处理：已做。`highlights/page-changes.ts` 计页面变化（MutationObserver、CSSOM 变化计数、resize），两种叠加层在计数变化时重找；容器查询仍分块（每帧 ≤4 ms），且一次查找后至少隔其耗时四倍才因变化再查；scroll-snap 查找超过 8 ms 的大容器只按每秒重找。无事件可感知的变化（`:hover`、动画）仍每秒兜底，写进 limitations
- 决定：做，排入 0.6.0；grid 多个线名的排序（Blink 哈希表顺序）不做

完成后改写 roadmap（中英）「常驻叠加层的剩余差距」一行，只留 grid 线名排序与 flex 之外仍不全的字段，写进 CHANGELOG。

### Chrome 159 的滚动容器失去 snap area 后整个叠加层不画
- Chrome：#s6（vertical-rl、x mandatory、两个 area）删掉一个 area 或把其 `scroll-snap-align` 改成 none 后，整个容器的叠加层不再画，重新显示也不画，直到其子元素被替换（159 实测）；#s1 同样的改动正常
- 我们：照常画剩下的 area
- 用户可感知：极少；Chrome 这边像是失效问题
- 能否做、成本：不值得模仿
- 推荐：不做
- 处理：不做；对照测试避开该情形并在注释里写明

## 进度

- 下一步：用户最终审查
- 卡住：无
- 已完成：实测、对照测试、实现、多角度复审与返工；roadmap、limitations、CHANGELOG 已改（limitations 顺带修了一处缺句号的拼接错误）
