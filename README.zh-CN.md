<div align="center">
  <img src="public/icons/logo.svg" alt="YouCanRead logo" width="84" height="84" />
  <h1>YouCanRead</h1>
  <p><strong>基于 GitHub Copilot 的上下文感知网页翻译插件（Chrome / Edge MV3）—— 不破坏排版、零系统通知打扰。</strong></p>

  <p>
    <a href="https://github.com/Sneezry/YouCanRead/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Sneezry/YouCanRead/ci.yml?branch=main&label=CI" alt="CI Status" /></a>
    <a href="https://github.com/Sneezry/YouCanRead/actions/workflows/release.yml"><img src="https://img.shields.io/github/actions/workflow/status/Sneezry/YouCanRead/release.yml?label=Release" alt="Release Status" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/manifest-v3-8b5cf6.svg" alt="Manifest V3" />
  </p>

  <p><a href="README.md">English</a> · <strong>简体中文</strong></p>
</div>

## 简介

多数网页翻译插件容易破坏现代前端页面布局、错译专有名词，或通过悬浮球和系统通知频繁打断阅读。

**YouCanRead** 会先通读整页结构与上下文，通过 Wikidata、Wikipedia 和网页检索核实专有名词译名，再使用你的 GitHub Copilot（或 GitHub Models）账号**原地更新文本节点**，完整保留 React / Vue 虚拟 DOM 与 Flexbox / Grid 排版。

## 核心特性

| 能力 | 说明 |
| --- | --- |
| **三阶段上下文翻译** | 提取可见页面结构 → 联网核实专有名词与领域术语（知识库与网页检索服务）→ 按视口优先分批翻译。 |
| **不破坏网页排版** | 仅原地修改 `Text.nodeValue`、`placeholder` 与 `document.title`；通过 `<tN>` 槽位保留 `<a>`、`<strong>`、`<em>`，自动跳过代码块、`<kbd>`、数学公式、可编辑区域与图标字体。 |
| **无感进度与统一动效** | 统一蓝紫渐变：视口顶部 2px 进度条、标签页 Favicon 环形进度、按标签页隔离的角标与 Popup、灯带式雷达扫描与专有名词高亮——全部隔离在闭源 Shadow DOM 中，零 `chrome.notifications`。 |
| **原生 GitHub 登录** | 采用 OAuth Device Flow（`read:user`），直连 GitHub Copilot（兼容 `/chat/completions` 与 `/responses`）或 GitHub Models，无需本地代理或手填 API Key。 |
| **成本控制与智能缓存** | 长页面视口懒翻译、服务端 KV Cache 优化、适配 SPA 悬浮菜单的三层 DOM 身份缓存，以及按容量保留的持久化 LRU 缓存（默认 50 MB，容量充足时绝不主动清理）。 |
| **Token 消耗统计** | 按模型和页面阶段记录真实输入、输出、缓存命中与推理 Token，并在独立 Usage 页面支持筛选与 JSON 导出。 |
| **跟随系统语言** | 界面自动跟随浏览器系统语言（`en`、`zh_CN`、`zh_TW`），支持 12 种目标翻译语言。 |

## 快速开始

### 方式一：从 GitHub Releases 安装

1. 前往 [GitHub Releases](https://github.com/Sneezry/YouCanRead/releases) 下载最新的 `youcanread-v*.zip` 并解压。
2. 打开 `chrome://extensions/`（或 `edge://extensions/`），开启右上角 **开发者模式**。
3. 点击 **加载已解压的扩展程序**，选择解压后的目录。

### 方式二：从源码构建

需要 [Bun](https://bun.sh/)（零运行时依赖）或 Node.js 22+：

```bash
git clone https://github.com/Sneezry/YouCanRead.git
cd YouCanRead
bun run build
```

> 使用 Node.js 可运行 `npm install && npm run build:node`。

随后在 `chrome://extensions/` 中加载生成的 `dist/` 目录即可。

## 使用方法

1. **首次配置**：打开扩展设置页（点击工具栏图标 → 设置，或首次右键触发翻译自动跳转）：
   - 点击 **登录 GitHub**，复制一次性授权码并完成设备授权。
   - 从账号可用列表中选择偏好的 **大语言模型**。
   - 选择 **目标语言**（默认自动匹配浏览器系统语言）。
2. **开始翻译**：在任意网页右键选择 **`YouCanRead：翻译为 <语言>`**，或点击工具栏扩展图标。
3. **取消与还原**：再次点击右键菜单项，或通过工具栏 Popup 随时取消翻译 / 无损还原原文。

## 工作原理

```mermaid
flowchart LR
  A["1. DOM 提取与切块\n原地文本与 <tN> 槽位\n+ 灯带式雷达扫描"] --> B["2. 上下文与术语核查\n页面摘要 + 知识库与网页检索\n+ 页内专有名词高亮"]
  B --> C["3. 分批翻译与复用\n首屏优先 + KV Cache 优化\n+ 三层身份与容量 LRU 缓存"]
```

完整的架构设计、MV3 Service Worker 保活、三层 DOM 身份缓存与 SPA 路由机制见 [`docs/architecture.md`](docs/architecture.md)。

## AI-Native 工程规范

本项目按 **AI-native** 模式组织文档与上下文，确保人类开发者与 AI Coding Agent（GitHub Copilot、Claude Code、Codex 等）遵循同一套工程约束：

| 文件 | 用途 |
| --- | --- |
| [`AGENTS.md`](AGENTS.md) | 跨 Agent 通用架构地图、标准命令与不可破坏的工程不变量 |
| [`.github/copilot-instructions.md`](.github/copilot-instructions.md) | GitHub Copilot 仓库级自定义指令 |
| [`.github/instructions/`](.github/instructions/) | 面向 `src/content/`、`public/_locales/` 与 UI/图标资产的目录级规范 |
| [`.github/workflows/copilot-setup-steps.yml`](.github/workflows/copilot-setup-steps.yml) | GitHub Copilot Cloud Agent 环境预装配置（Bun + Node 22 + 依赖校验） |

## 开发命令

```bash
bun install         # 安装开发依赖（TypeScript、esbuild、Chrome 类型）
bun run typecheck   # 严格 TypeScript 类型检查（tsc --noEmit）
bun test            # 运行全部单元测试
bun run build       # 构建生产产物到 dist/
bun run icons       # 从 public/icons/logo.svg 重新生成各尺寸 PNG 图标
bun run package     # 校验 MV3 manifest 并打包确定性 release/*.zip 与 .sha256
```

## CI 与自动发布

- **日常 CI（[`.github/workflows/ci.yml`](.github/workflows/ci.yml)）**：推送到 `main` 或发起 PR 时自动运行类型检查、单元测试、Bun + esbuild 双构建与 MV3 打包校验，并上传预览 `.zip` 产物。
- **自动发布（[`.github/workflows/release.yml`](.github/workflows/release.yml)）**：支持推送版本 Tag（如 `v0.2.0`）自动触发，或在 Actions 页面通过 **Run workflow** 手动触发（可选 `publish` / `staged` / `draft_only`）：
  1. 同步更新 `package.json` 与 `public/manifest.json` 中的 `version`。
  2. 执行 `git tag v0.2.0 && git push origin v0.2.0`，流水线会自动校验版本号、打包创建 GitHub Release（附带 `.zip` 与 `.sha256`）并通过 **Chrome Web Store API v2** 发布。
  3. 商店凭据可在仓库 Secrets / Variables 或 `chrome-web-store` Environment 中配置（未配置时安全跳过，不阻塞 GitHub Release）：
     - 必填标识：`CHROME_PUBLISHER_ID`、`CHROME_EXTENSION_ID`
     - 鉴权方式二选一：`CHROME_SERVICE_ACCOUNT_JSON`（推荐），或 `CHROME_CLIENT_ID` + `CHROME_CLIENT_SECRET` + `CHROME_REFRESH_TOKEN`

## 隐私与安全

- **无自建后端与遥测**：你主动触发翻译时，页面文本会从浏览器直接发送至你选择的 GitHub Copilot 或 GitHub Models 服务。
- **术语查询**：YouCanRead 可能向 Firecrawl、Parallel、Exa、DuckDuckGo、Wikidata 或 Wikipedia 发送从网页提取的搜索词，以及用于区分词义的简短上下文。
- 权限与数据流完整说明：[`PRIVACY.md`](PRIVACY.md)
- 安全边界与漏洞反馈：[`SECURITY.md`](SECURITY.md)

## 参与贡献

欢迎人类开发者与 AI Agent 共同贡献！提交 PR 前请阅读 [`CONTRIBUTING.md`](CONTRIBUTING.md) 与 [`AGENTS.md`](AGENTS.md)。

## 许可证

本项目基于 [MIT License](LICENSE) 开源。
