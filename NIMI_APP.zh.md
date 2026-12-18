# Glance 个人仪表盘

Glance 是一款轻量、克制、免打扰的个人聚合仪表盘，内置纯 Go 单文件服务引擎。它可将世界时钟、日历、本地待办、RSS 订阅、Hacker News、Lobsters、天气、市场行情与常用书签汇聚在同一界面中。

## 核心功能

- **一页掌握每日信息**：在多页面标签之间切换，集中查看时钟、日历、待办清单、精选订阅源、天气预报、市场报价与常用书签。
- **使用 `glance.yml` 自由定制**：随时新增页面、调整分栏、切换主题预设或编排任意原生 Glance 小组件。
- **按需生成 AI 每日简报**：点击右下角 **Briefing** 按钮打开侧栏，基于当前仪表盘上可见的新闻、订阅、天气、行情与待办事项，按需提炼一份精炼的每日执行简报。
- **自然语言构建 YAML 小组件**：在侧栏切换至 **YAML Widget Builder**，用自然语言描述你想要的小组件（例如添加 AI 研究 RSS 源或东京/旧金山世界时钟），预览并通过 Glance 原生校验后一键写入 `glance.yml` 并即时热重载。

## 快速开始

1. 打开 Glance 后即可直接使用，无需登录墙；首次启动会在 Nimi 分配的宿主配置目录中自动生成开箱即用的 `glance.yml`。
2. 浏览 **Home** 与 **Startpage** 页面，使用待办清单记录今日事项，或点击右上角主题选择器切换明暗配色。
3. 需要每日简报或修改配置时，点击右下角 **Briefing** 按钮打开侧栏。
4. 使用 AI 简报或 AI 配置生成功能时，按需在模型胶囊中选择 `text.generate` 模型或在提示时连接 Nimi Runtime 即可。

## 配置与模型槽位

- **AI Daily Briefing & Config Architect（`briefing`）**：仅在你主动点击 **Generate Briefing** 或 **Generate YAML** 时调用已配置的 Nimi `text.generate` 模型，启动阶段不会自动发起任何 AI 请求。
- **直接编辑配置**：你既可以直接在 **YAML Widget Builder** 中手工编辑并保存 `glance.yml`，也可以在系统文件管理器中打开配置文件。每次应用前都会通过 Glance Go 引擎校验合法性，并将上一版本备份为 `glance.yml.bak`。

## 数据与隐私

- **应用自有本地存储**：`glance.yml`、备份文件 `glance.yml.bak`、待办清单与主题偏好均保存在本机由 Nimi 宿主分配的 Electron 配置目录中。
- **外部信息源请求**：在线小组件（如 RSS、Hacker News、Lobsters、天气与市场报价）会在联网时直接向对应公开数据源拉取信息；离线小组件（时钟、日历、待办、书签、搜索）在断网环境下依然可用。
- **零遥测**：不收集任何使用统计或遥测数据。

## 使用说明与限制

- 依赖本地 Docker 守护进程或特定系统传感器的监控小组件需要对应本机服务已启动。
- 点击文章、书签或搜索结果时，外部链接将在系统默认浏览器中打开。

## 帮助与上游项目

- Glance 官方配置与小组件文档：https://github.com/glanceapp/glance/blob/main/docs/configuration.md
- Nimi 适配仓库与问题反馈：https://github.com/nimiplatform/glance/issues
