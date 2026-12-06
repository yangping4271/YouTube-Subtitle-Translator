# 项目开发约定

这是一个 Manifest V3 Chrome 扩展，用于获取 YouTube 字幕、翻译并显示双语字幕，以及复制或下载字幕。

## 项目入口与文档

- `src/core/`：不依赖浏览器的字幕、断句和翻译逻辑。
- `src/extension/`：Chrome API、YouTube 页面交互和后台任务。
- `public/extension/`：manifest、popup、样式和图标等静态文件。
- `tests/`：Vitest 单元测试与离线集成测试。
- `dist/extension/`：可重建的扩展产物，也是 Chrome MCP 加载的目录。
- `PRIVACY.md`：Chrome Web Store 隐私政策源文件，不要作为普通冗余文档删除。
- `docs/assets/`：Chrome Web Store 商店素材。
- `.mcp.json`：本项目的 Chrome DevTools MCP server 配置。

## 开发原则

- 默认以最少代码完成需求；优先删除死代码、重复状态和薄封装，不为未来假设添加抽象。
- 保持 `core` 与浏览器逻辑分离，不要把 Chrome API 或 DOM 依赖引入 `src/core/`。
- popup 通过 `config.js` 使用统一配置，不要复制配置规范化、API URL 或并发限制逻辑。
- 不要重新引入无效的全局 bundle 名、重复 content script 或仅供控制台调用的调试接口。
- 静态页面不要依赖远程字体或其他非必要远程资源。
- 配置使用 `chrome.storage.local`，不依赖 `.env`；使用命名导出、`import type` 和 `unknown`，错误处理复用 `utils/error-handler.ts`。
- GitHub 操作优先使用 `gh`。
- 修改已有文件时保留用户未提交的无关改动。

## 不能破坏的行为

- 只翻译英文源字幕。字幕轨只接受 `en` 或 `en-*`，没有英文轨时必须给出明确提示，不能回退到其他语言。
- 字幕获取按 transcript API、transcript panel 的既有策略工作（core 层同时保持对 SRV3 词级字幕的一等兼容）；失败诊断不能阻塞成功结果。
- 保留字幕原文中的真实重复、顺序和时间；只能清理明确的重复记录、空白及非语音标注。
- SRV3 词级字幕必须保持原词序和时间，不能信任会改写原文的模型输出。
- 翻译会话必须保持有序最终结果、并发上限、取消传播、partial publication 和跨 Service Worker 恢复语义。
- API 配置继续支持 OpenAI、OpenRouter、DeepSeek 和通用 OpenAI-compatible 第三方 endpoint；空 API Key 可用于不需要鉴权的兼容服务。
- OpenAI、OpenRouter 和 DeepSeek 内置供应商使用固定 host permission；自定义 API 使用运行时 optional host permission。修改权限后同时检查 manifest、popup 授权流程和打包结果。

## 测试

默认使用 Bun：

```sh
bun run typecheck
bun run test
bun run test:subtitle-fixture
```

- 单元测试验证可观察行为和关键边界，不要添加只检查旧函数名、旧字符串或旧 DOM 不存在的 cleanup 测试。
- 竞态、取消、恢复、并发和字幕时间对齐 case 属于高价值回归测试，精简时不要仅因文件较长而删除。
- 测试 fixture 必须提交到 `tests/fixtures/`，或者通过显式参数传入；测试不能隐式依赖 `tmp/`、`log/`、`.env` 或开发者本机密钥。
- 真实浏览器端到端验证使用 Chrome DevTools MCP，不保留依赖本地密钥的手工 E2E 脚本或测试页面。
- 可选信息缺失、兼容性降级、重试中间态和成功兜底不得输出 `warn`/`error`；只有导致当前操作或翻译任务最终失败的错误才使用错误日志和用户提示。

## 临时文件与清理

- `dist/`、`coverage/`、`tmp/`、`log/`、`.env*` 和 `youtube-subtitle-v*.zip` 都不是源码。
- 临时 fixture 和日志放在已忽略目录，功能与测试不能依赖其长期存在。
- 历史发布 zip 不在项目根目录长期保留；需要发布时从当前源码重新构建。
- `node_modules/` 可通过 lockfile 恢复，但日常开发保留以运行构建和测试。

## 版本发布与商店提审

每次发版和提交 Chrome 应用商店均按以下统一流程执行，保证操作一致：

### 1. 版本号规则

- 提交 Chrome 应用商店审核时，**至少升级一个修订号**（Patch，`x.y.Z`）。
- **Patch（`x.y.Z`）** 与 **Minor（`x.Y.0`）** 可根据改动性质自行决定（缺陷修复/小改用 Patch，新增功能/较大体验改进用 Minor）。
- **Major（`X.0.0`）** 必须先取得用户明确审批后才能升级。
- 升版必须同步修改 `package.json` 和 `public/extension/manifest.json` 的 `version` 字段；若涉及对外功能、权限或隐私变更，同步更新 `README.md` 与 `PRIVACY.md`。

### 2. 发版前验证

- 执行并通过全部必选检查：

```sh
bun run typecheck
bun run test
bun run test:subtitle-fixture
```

### 3. 生产构建与发布包硬检查

- 商店发布只能使用 `bun run build:prod`，不能使用会生成 sourcemap 的 `bun run build`。
- 构建前清空 `dist/extension/`（避免残留旧开发构建的 `*.map`）并删除已有目标 zip，从 `dist/extension/` 内直接压缩到 `tmp/youtube-subtitle-v<version>.zip`（zip 根目录必须直接包含 `manifest.json`，不能多包一层目录）：

```sh
rm -rf dist/extension tmp/youtube-subtitle-v<version>.zip
bun run build:prod
(cd dist/extension && zip -r ../../tmp/youtube-subtitle-v<version>.zip .)
```

- 上传与交付前必须检查最终 zip，而不只是检查 `dist/extension/`：

```sh
unzip -l tmp/youtube-subtitle-v<version>.zip
unzip -p tmp/youtube-subtitle-v<version>.zip manifest.json
```

- 确认 zip 中没有 `*.map`，`manifest.json` 版本正确，权限符合预期且没有无效权限字符串。
- 过去曾因使用开发构建而把 sourcemap 打入发布包，也曾出现无效权限字符串 `"permissions"`；这两项必须作为硬检查。

### 4. Chrome 应用商店上传与提审

- 扩展 ID：`hjlgkegnhhaehngenmdiadehciihcghn`；开发者后台：`https://chrome.google.com/webstore/devconsole`。
- 使用 `ego-browser` 操作开发者后台；若触发 Google 身份验证/通行密钥，交由用户在浏览器中完成登录验证后再继续接管。
- 操作步骤：进入「YouTube 字幕翻译」→「文件包」→「上传新的软件包」上传 `tmp/youtube-subtitle-v<version>.zip` → 等待处理完成后核对「草稿」表格中的版本号与权限 → 返回「商品详情」点击「提请审核」并确认「提交审核」→ 确认顶部状态变为「待审核」。
- 提审完成后关闭 `ego-browser` TaskSpace（`task.finish({ keep: [] })`）并删除临时发布 zip（不在项目根目录长期保留历史发布 zip）。

### 5. Git 提交、打标与推送

- **每次完整发版都默认执行 Git 提交、打 tag 并推送到 `origin`**（无需等待用户额外提醒）。
- 只暂存本次发布相关的文件，保留工作区中用户未提交的无关改动。
- 提交信息沿用既有约定（如 `fix(<scope>): <summary> and release v<version>` / `feat(<scope>): <summary> and release v<version>`）。
- 为发版提交打 tag 并推送分支与标签到 `origin`：

```sh
git tag v<version>
git push origin main v<version>
```
