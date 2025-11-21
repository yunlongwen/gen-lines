# 贡献指南

感谢你对 GenLines 的兴趣！我们欢迎任何形式的贡献，包括但不限于：使用反馈、问题报告、文档改进、代码提交与特性提案。

## 快速开始

- 运行与开发
  - Node.js ≥ 18
  - 安装依赖：`npm install`
  - 编译：`npm run build`
  - 调试（VS Code）：F5 启动 Extension Development Host
  - 生产安装（VSIX）：`npx vsce package` 生成 `.vsix` 后在 VS Code/Cursor 中“从 VSIX 安装”

- 目录结构
  - `src/` 扩展源码（TypeScript）
  - `out/` 编译产物（自动生成）
  - `.genlines/` 本地事件与报告（默认忽略）
  - `tools/` CI 辅助脚本（GitLab）
  - `media/` 图标与相关素材

## 代码风格

- TypeScript 严格模式，尽量使用明确的类型定义
- 保持小函数、可测试、可读性优先
- 命名：统一使用小驼峰（变量/函数），大驼峰（类型/类）
- 提交信息建议遵循 Conventional Commits（例如：feat:, fix:, docs:, refactor:, chore:, ci:）

## 分支与提交流程

- 建议从 `main` 切出特性分支：`feat/xxx`、`fix/yyy`
- 提交 PR 前：
  - 确保 `npm run build` 通过
  - 附带必要的文档更新（README/CHANGELOG）
  - 对复杂改动，请在 PR 描述中说明设计思路与权衡

## 功能与设计建议

在提交较大特性前，建议先开一个讨论/issue 简述需求与场景，我们将共同确认：
- 口径与隐私：行级口径、AI→手动转移阈值、是否包含上下文锚点
- 兼容性：VS Code API、私有 GitLab Runner 环境
- 配置与默认值：隐私策略与团队工作流的默认选择

## 测试建议

- 本地功能验证
  - 在测试仓库中进行“AI引入→小改→大改”的三步操作，验证行级索引与 MR 注释/指标
- GitLab CI 验证
  - 配置 `GITLAB_TOKEN`（api scope）
  - 创建 MR，检查注释与 `gl-metrics.json` 指标输出

## 发布流程（维护者）

- 更新版本号（package.json）与 CHANGELOG
- 打包 VSIX 并在 README 中更新安装说明
- 维护分支策略与标签（建议使用语义化版本）

## 行为准则

本项目遵循《贡献者公约》（Contributor Covenant）。详情参见 CODE_OF_CONDUCT.md。

## 安全

如发现安全相关问题，请参见 SECURITY.md 中的披露流程。

