# chrome-160

- 目标：把 devtools-frontend 与测试用的 Chrome for Testing 从 Chrome 159 升到 160 稳定版，行为与 Chrome 160 一致
- 验收：`pnpm test` 全绿（基准换成 160 的 Chrome for Testing）；对照测试里与 159 结论不同的差异都已重新实测并处理
- 状态：未开始
- 负责会话：<未领取>
- 基准版本：160（开工时取 Chromium Dash 稳定版，写进 `packages/devtools-frontend/package.json` 的 `chrome` 字段）
- 开始：<未开始>　最后更新：2026-12-22

## 背景

2026-12-22 查 Chromium Dash：稳定渠道已有 160.0.8195.45（devtools `bdaddeea1247`），Beta 为 161.0.8219.4；0.6.0 基于 159.0.8154.13（devtools `3d48567555b6`）。用户决定 0.6.0 按 159 发布，升 160 作为下一版（0.7.0）的起点。

## 步骤

按 DEV.md「Updating the frontend」：

1. 从 0.6.0 发布后的 `main` 切出 `dev/0.7.0`，在其上做。
2. `pnpm --filter @devtools-anywhere/devtools-frontend update`（取 Chromium Dash 稳定版的 devtools 提交，固定 `REVISION` 与各包 `chrome` 字段）；补丁不再适用时按 DEV.md 重做补丁。
3. `node scripts/sync-user-agent-css.ts` 同步 160 的 `html.css`，更新其 README 链接。
4. 测试用的 Chrome for Testing 换成 160（`~/.cache/chrome-for-testing` 与 CI 同版本）。
5. `pnpm test`：浏览器控制台里找「wasn't found」（新前端调了我们还没应答的 CDP 方法）；失败的对照测试逐条对照 Chrome 160 重新实测，行为变了的更新实现或测试，并在提交正文写依据。
6. 叠加层：inspector_overlay 包随前端更新，核对 `scripts/inspector-overlay.ts` 的构建与 `highlights/` 里按 Blink 构建的数据字段（`inspector_highlight.cc` 160 版）是否有变。
7. CHANGELOG 中英「Based on Chrome」一行改为 160；README、docs 里写死 159 的地方一并改。

## 差异

开工后按模板逐条记录与 159 不同的地方。

## 进度

- 下一步：等 0.6.0 发布后开工
- 卡住：无
- 已完成：无
