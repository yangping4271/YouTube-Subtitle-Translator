# YouTube 字幕翻译

将 YouTube 英文视频字幕实时翻译并在播放器内叠加显示双语字幕的 Chrome 扩展（Manifest V3）。

> [Chrome 应用商店安装](https://chromewebstore.google.com/detail/hjlgkegnhhaehngenmdiadehciihcghn) · [隐私政策](PRIVACY.md)

![YouTube 播放器内双语字幕效果](docs/assets/store-main-1280x800-v3.png)

## 功能一览

| 随看随翻 · 按需分段翻译 | 任意 OpenAI 兼容 API |
| :---: | :---: |
| ![随看随翻与分段进度](docs/assets/store-controls-1280x800-v3.png) | ![内置主流服务与 OpenAI 兼容配置](docs/assets/store-api-1280x800-v3.png) |

![双语样式定制与深浅双主题](docs/assets/store-style-1280x800-v3.png)

- **双语字幕与智能断句**：针对 YouTube 英文自动字幕与人工字幕优化断句、词级时间对齐与双语分屏展示。
- **随看随翻（按需分段翻译）**：支持打开英文视频自动触发或切换手动模式；优先翻译播放进度附近分段，拖进度条即时跟进，已译分段本地缓存。
- **内置主流服务 + OpenAI 兼容**：内置 OpenAI、OpenRouter、DeepSeek 官方端点，也可一键新增第三方中转站、自建网关或本地服务（如 Ollama / vLLM，支持免鉴权空 Key）。
- **多目标语言与样式定制**：支持简繁中文、日、韩、法、德、西等译文语言；支持独立调整原文/译文字号、颜色、字体与粗细，弹窗支持浅色/深色/跟随系统主题。
- **隐私优先**：零账号登录、无中转服务器，API Key、配置与字幕缓存仅保存在本地浏览器 `chrome.storage.local`。

## 本地构建与安装

```sh
bun install
bun run build:prod
```

打开 `chrome://extensions`，开启「开发者模式」，点击「加载已解压的扩展程序」并选择 `dist/extension` 目录。

## License

MIT
