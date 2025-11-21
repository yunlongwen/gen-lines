# GenLines

> 面向团队的“行级AI代码占比”统计工具链（VS Code 插件 + GitLab CI）。本地隐私优先，支持私有 GitLab。

<p align="left">
  <img alt="GenLines" src="media/icon.svg" width="96" />
</p>

- 特性概览
  - 实时记录编辑器中的插入事件，行级归因（AI/手动/粘贴/片段/未知）
  - 生成“提交报告”与“行级索引快照”（per-commit），支持“AI→手动”转移统计
  - GitLab CI 集成：在 MR 上发布注释和 Metrics 报告（当前AI行数、转移数、占比）
  - 隐私优先：默认 strict，仅存行级哈希与统计，不上传源码
  - 支持私有 GitLab：Runner、变量、证书可控

- 适用场景
  - 团队希望度量“当前代码中有多少行是AI生成、多少行是人工完成”

## 安装

- VSIX 安装（VS Code 或 Cursor）
  - 在“扩展”面板选择“从 VSIX 安装”，选择打包好的 `.vsix`
  - 或在 VS Code 中按 F5（Extension Development Host），用于本地调试

> 提示：Cursor 一般不支持扩展宿主调试（F5），建议使用 VSIX 安装来体验。

## 快速上手（本地）

1) 开始编辑任意项目
- 状态栏显示：`GenLines AI x% (aiLines/addedLines)`
- 事件日志写入：`.genlines/db/events-YYYYMMDD.jsonl`

2) 命令面板（Ctrl/Cmd + Shift + P）
- GenLines: 显示当前会话统计（genlines.showSummary）
- GenLines: 导出今日统计（genlines.exportToday） -> `.genlines/reports/session-YYYYMMDD.json`
- GenLines: 生成当前提交报告（genlines.generateCommitReport） -> `.genlines/reports/<HEAD_SHA>.json`
- GenLines: 导出行级索引（当前提交）（genlines.exportLineIndex） -> `.genlines/reports/lineIndex-<HEAD_SHA>.json`
- GenLines: 推送提交报告到 git notes（genlines.pushNotes） -> 将 {report,lineIndex} 写入 `refs/notes/genlines` 并 push

3) 查看报告
- 提交报告：AI行/新增行的占比与按文件Top N
- 行级索引快照：逐行的当前状态（AI/手动）、编辑度与转移（详见下文）

## 配置项

- genlines.privacyLevel：strict | standard（默认 strict）
  - strict：报告与索引仅存行级哈希；路径也可哈希化
  - standard：报告包含相对路径，便于排查
- genlines.acceptWindowMs：命令触发到文本插入的归因时间窗（默认 400ms）
- genlines.storePath：事件存储目录（默认 `.genlines/db`）
- genlines.reportPath：报告输出目录（默认 `.genlines/reports`）
- genlines.aiEditThreshold：AI行被“充分人工修改”的阈值（默认 0.5）

## 行级索引与转移口径（核心）

- 每个提交生成“行级索引快照”（per-commit，仅本次变更涉及的行），每一行包含：
  - prev_hash：上一版本行哈希（若为新增则为 null）
  - curr_hash：当前版本行哈希
  - original_origin：该行最初来源（ai_inline/ai_completion/ai_tool/paste/snippet/manual/unknown）
  - status_prev：上一版本时该行的状态（AI/手动/null）
  - edit_ratio：本次相对上一版本的编辑比例（0~1，Levenshtein 距离归一化）
  - status_current：当前时刻该行的状态（AI/手动）

- 状态转移规则（默认阈值 T=0.5，可配置）：
  - 新增行：status_current=AI 当且仅当该行由 AI 插入；否则为手动
  - 修改行：
    - 若 status_prev=AI 且 edit_ratio > T，则转为手动（记为 ai→manual 转移）
    - 若 status_prev=AI 且 edit_ratio ≤ T，保持 AI
    - 若 status_prev=手动，保持手动

- 指标区分：
  - ai_introduced_lines：历史上由AI引入的行（背景指标，不随编辑减少）
  - ai_current_lines：当前时刻仍被认定为AI的行（核心口径）
  - ai_to_manual_count：本次变更中“AI→手动”的转移数

## 数据格式

- 事件日志（JSONL，逐事件一行）
```
{"ts":"2025-11-21T06:49:49Z","file":"<relOrHash>","origin":"ai_inline","lines":3,"lineHashes":["ab12...","cd34...","..."]}
```

- 提交报告（.genlines/reports/<HEAD_SHA>.json）
```
{
  "commit": "abc123...",
  "parent": "def456...",
  "generated_at": "2025-11-21T07:00:00Z",
  "totals": { "lines_added": 80, "lines_ai": 42, "ratio": 0.525 },
  "by_file": [ { "path": "src/b.ts" , "added": 14, "ai": 10, "ratio": 0.71 } ]
}
```

- 行级索引快照（.genlines/reports/lineIndex-<HEAD_SHA>.json）
```
{
  "version": 1,
  "commit": "abc123...",
  "parent": "def456...",
  "generated_at": "...",
  "threshold": 0.5,
  "files": [
    {
      "path": "src/a.ts",
      "hunks": [
        {
          "start": 120, "count": 3,
          "lines": [
            { "prev_hash": "h0", "curr_hash": "h1", "original_origin": "ai_inline", "status_prev": "AI", "edit_ratio": 0.2, "status_current": "AI" },
            { "prev_hash": "h2", "curr_hash": "h3", "original_origin": "ai_inline", "status_prev": "AI", "edit_ratio": 0.8, "status_current": "manual" },
            { "prev_hash": null,  "curr_hash": "h4", "original_origin": "manual",    "status_prev": null,  "edit_ratio": 0.0, "status_current": "manual" }
          ]
        }
      ]
    }
  ]
}
```

## GitLab 端到端集成（私有 GitLab 适用）

1) 先在本地完成 per-commit 数据生成与 notes 推送
- 提交代码后，执行：
  - GenLines: 生成当前提交报告
  - GenLines: 导出行级索引（可选，pushNotes 会自动生成）
  - GenLines: 推送提交报告到 git notes（写入 `refs/notes/genlines` 并 push）

2) GitLab 项目一次性配置
- 确保有可用 Runner（项目或共享）
- Settings > CI/CD > Variables：添加 `GITLAB_TOKEN`（至少 api scope）
- （如自签证书）在 Runner 主机安装受信任根证书

3) MR 侧效果
- Pipeline 会运行 `.gitlab-ci.yml` 中的 `genlines` 作业：
  - fetch notes -> 读取 `{report,lineIndex}` -> 计算指标 -> 发表评论与生成 Metrics `gl-metrics.json`
- MR 上显示：
  - 注释：当前AI行/总变更行、AI→手动转移、Top文件
  - Metrics：`genlines_lines_ai_current`、`genlines_ai_to_manual`、`genlines_ratio_current` 等

> 若你的流程需要 push 触发，也可在 `.gitlab-ci.yml` 的 rules 中增加 push 规则。

## 安全与隐私

- strict 模式仅保存：文件标识（哈希/相对路径受配置影响）、行级哈希、来源与统计
- 不会上传源码内容；CI 侧只消费 notes 或仓库内报告（由你控制是否提交）
- 如需审计，可将行级索引作为 CI 工件（当前脚本会在生成 Metrics 的同时输出）

## 开发与调试

- 编译：`npm install && npm run build`
- 调试：VS Code F5（Extension Development Host）。Cursor 建议用 VSIX 安装体验。
- 重要目录：
  - 源码：`src/`
  - 输出：`out/`
  - 报告：`.genlines/reports/`
  - 事件：`.genlines/db/`

## 发布

- 本地打包 VSIX：
  - `npm i -g @vscode/vsce` 或 `npx vsce package`
  - 生成 `genlines-<version>.vsix`
- VS Code Marketplace：
  - 注意 `package.json` 的 publisher、icon（建议 128×128 PNG）

## 路线图

- 指纹与重定位增强：上下文锚点/rolling-hash/段级跟踪
- 供应商命令映射的更新与配置化
- GitHub PR 检查与小部件
- 团队聚合服务与仪表盘

## FAQ

- Q: 为什么 MR 注释没有出现？
  - A: 检查 Runner、`GITLAB_TOKEN` 权限与 CI 日志；如为自签证书，确保 Runner 主机已安装受信任根证书。
- Q: Cursor 中统计不到内联AI接受？
  - A: Cursor 默认不支持扩展宿主调试；请确保在 Cursor 中启用了你的 AI 插件，或先用“粘贴/片段”验证链路。
- Q: 是否需要将 `.genlines/` 纳入版本控制？
  - A: 建议忽略（本仓库已在 `.gitignore` 中添加）。我们通过 git notes 分发报告/索引。

## 贡献

- 欢迎提交 PR/Issue，完善供应商命令映射、行级识别与 CI 集成
- 参阅 CONTRIBUTING.md、CODE_OF_CONDUCT.md、SECURITY.md

## 许可证

- MIT（见 LICENSE）
