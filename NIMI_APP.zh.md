# Glance

在 **Home** 页的 **Today's Focus** 里记一件今天要做的事。约电话前，可以对照日历查看旧金山、伦敦和东京的时间。切换到 **Startpage** 即可搜索、打开书签，或在独立的 **Quick Tasks** 清单里记下临时事项。

## 调整仪表盘

首次打开时，Glance 会在本机创建一个仪表盘，无需另注册 Glance 账号。在线小组件会直接向各自的数据源请求订阅内容、天气和行情。如果数据源响应过慢或无法访问，相应小组件可能暂时没有最新内容。点击链接会打开系统默认浏览器。

打开 **Briefing**，选择 **YAML Widget Builder** 编辑 `glance.yml`，可以更换城市、订阅源和书签，也可以添加页面。检查修改后选择 **Apply to glance.yml**。Glance 会校验配置，并把上一版备份为 `glance.yml.bak`。

## 可选的 AI 功能与数据

使用 AI 时，按提示在 Nimi 中心选择文字模型。**Generate Briefing** 会将当前仪表盘的内容发给该模型，其中可能包括可见的待办。**Generate YAML** 会发送你的要求和当前配置。使用云端模型前，请先检查配置里是否有私人链接或密钥。

配置、备份和待办保存在这台电脑的 Glance 数据目录。监测本地服务器或 Docker 的小组件需要能访问对应服务。

可以查阅[小组件指南](https://github.com/glanceapp/glance/blob/main/docs/configuration.md)，或在[项目反馈页](https://github.com/nimiplatform/glance/issues)报告问题。
