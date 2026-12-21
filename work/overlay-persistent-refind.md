# overlay-persistent-refind

- 目标：容器查询叠加层标出的后代、scroll-snap 叠加层画的 snap area，在页面变化后与 Chrome 一样当帧跟上，而不是每秒重找一次
- 验收：`overlay-container-query.conformance.test.ts`、`overlay-scroll-snap.conformance.test.ts` 中新增的「改动后下一帧就画出」对照测试全绿；大容器不造成长任务的现有测试仍过
- 状态：未开始
- 负责会话：<未领取>
- 基准版本：<开工时填>
- 开始：<未开始>　最后更新：2026-12-22

## 复现与截图

截图不入库，只记生成步骤。

- 测试页：两个现有测试文件的页面
- 做法：显示叠加层后，用 JS 新增/删除一个查询容器的后代、改一个元素的 `scroll-snap-align`，等一两帧，比较 Chrome 与我们的绘制

## 差异

### 被标出的后代与 snap area 最多晚一秒才跟上
- Chrome：叠加层每帧按当前布局重新生成（`local_frame_view.cc` prepaint → `InspectorOverlayAgent::PaintOverlayPage` → 工具的 Draw，159 源码），容器查询的后代、snap area 随之当帧更新。<待实测确认>
- 我们：后代与 snap area 每秒重找一次，大容器的后代分块重找（每帧最多 4 ms），要再晚几帧；它们的框每帧都跟（roadmap「常驻叠加层的剩余差距」）
- 用户可感知：页面增删元素、改样式后，叠加层最多晚一秒才变
- 能否做、成本：能，中：在 DOM 或样式变化（MutationObserver、样式表变化、媒体查询变化、resize）时标脏，下一帧重找；保持分块重找不造成长任务
- 做错的代价：低
- 推荐：做
- 处理：已按推荐（用户 2026-12-22 定为 0.6.0 内做）
- 决定：做，排入 0.6.0；grid 多个线名的排序（Blink 哈希表顺序）不做

完成后改写 roadmap（中英）「常驻叠加层的剩余差距」一行，只留 grid 线名排序与 flex 之外仍不全的字段，写进 CHANGELOG。

## 进度

- 下一步：实测并写对照测试
- 卡住：无
- 已完成：无
