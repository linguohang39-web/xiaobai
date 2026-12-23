# 小白 · 记忆陪伴 · Xiaobai

**简体中文** | [English](README.en.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-B08968.svg)](./LICENSE)

![小白 · 记忆陪伴](assets/cover.png)

**AI 情感陪伴与数字记忆。** 一只叼着爱心信封的白色小狗「小白」，住在你的微信和网页里：记得你说过的事，有自己的生活作息和情绪，会主动找你聊天。

---

## 功能

- **多伙伴**：默认伙伴是白色小狗「小白」；每个用户可添加多个伙伴，宠物（狗/猫/兔子/仓鼠/鸟/自定义动物）和人类（朋友/家人/恋人/其他角色）都可以。名字、性别、年龄、种类、星座、性格均可自定义，宠物按动物的生活过日子，人按人的生活，不串戏。
- **长期记忆**：对话中自动提取事实、偏好与事件，带遗忘曲线（重要的记很久，琐事慢慢淡忘），聊天时按相关性召回。
- **导入聊天记录生成记忆**：把已有的聊天记录（txt / json / csv，支持 QQ、微信导出格式）导入，先预览提取出的记忆条目，确认后才保存；原文不落库、不落盘。
- **微信 + 网页双入口**：通过微信 iLink / ClawBot 通道扫码绑定，在微信里直接聊（发送「伙伴列表」「切换 名字」可切换当前伙伴）；网页端有完整的控制台、记忆查看、导入与设置页面。
- **主动消息**：伙伴按自己的作息主动分享生活（有每日上限、深夜不打扰、刚聊过不打扰）。
- **情绪与关系阶段**：OCC 情绪引擎 + 关系阶段（初识 / 熟悉 / 亲近 / 信赖 / 家人），好感随真实互动生长。
- **多模型接入**：DeepSeek / OpenAI / Claude / 智谱 / 豆包 / 千问 / Kimi / 文心 / Ollama 等，以及任意 OpenAI 兼容端点；首选模型超时自动切备用模型，带健康度路由与熔断退避。
- **管理员后台**：账号管理、逐用户专属 API 配置（加密存储）、联网搜索（Tavily 等）管理、记忆 Embedding 管理、备用渠道、用户反馈处理。
- **反馈系统**：首页「联系我们 / 反馈」支持匿名或登录提交反馈建议、账号问题、隐私与数据删除请求；管理员后台集中查看并标记处理状态。
- **联网搜索**：伙伴可查实时信息（如金价、天气），搜索服务在后台可视化配置。
- **苹果风奶白 UI**：奶白 / 奶油 / 拿铁 / 可可配色，大面积留白、圆角卡片、柔和阴影与液态玻璃质感，桌面与移动端一致的 Apple 风视觉体验。

## 路线图

- **纪念卡片**：把重要对话、纪念日和共同记忆做成可收藏、可分享的卡片。
- **网页语音条**：网页端语音消息录制与播放，向微信语音体验看齐。
- **角色卡导入导出**：把伙伴的人设、偏好与记忆打包为可移植角色卡，方便备份与迁移。
- **伙伴朋友圈**：伙伴按自己的生活和社交圈发布动态。
- **共同日记**：用户与伙伴一起记录日常，形成双向的共同记忆。

## 技术栈

- Node.js ≥ 20 + Express，单进程
- SQLite（better-sqlite3，WAL 模式），单文件数据库
- 原生前端（无构建步骤），奶白色系 + Apple 风视觉层

## 本地运行

```bash
git clone <本仓库地址> xiaobai
cd xiaobai
npm install
cp .env.example .env   # 编辑 .env，至少填一个大模型 API Key
npm start              # 默认 http://localhost:3000
```

`.env` 关键配置（完整说明见 [.env.example](./.env.example)）：

| 变量 | 说明 |
|---|---|
| `CHAT_PROVIDER` | 模型提供商，如 `deepseek` / `openai` / `zhipu` / `openai-compatible` |
| `*_API_KEY` | 对应提供商的 Key（只放 `.env`，不要提交到 git） |
| `OPENAI_COMPATIBLE_BASE_URL` / `OPENAI_COMPATIBLE_MODEL` | 用任意 OpenAI 兼容端点时填写 |
| `FALLBACK_MODEL` | 可选，首选模型超时/失败时切换的备用模型名 |
| `APP_NAME` | 站点名称，默认「小白 · 记忆陪伴」 |
| `XIAOBAI_DATA_DIR` / `XIAOBAI_SETUP_TOKEN` | 可选：数据目录与远程首次初始化令牌 |
| `EMAIL_MODE` | 注册验证码邮件：`smtp`（自备邮箱 SMTP）/ `dev_stdout`（验证码打日志，仅本地调试） |

首次启动后打开 `http://localhost:3000/app/setup.html` 创建管理员账号，再注册普通账号、创建伙伴即可聊天。

绑定微信（可选）：登录后在控制台扫码绑定 iLink / ClawBot，绑定后即可在微信里与伙伴对话。注意同一绑定凭据只能由一个进程轮询，不要同时在本地和服务器各跑一份。

也可以用 Docker：`docker compose up -d`（见 [docker-compose.yml](./docker-compose.yml)）。云服务器部署参考 [deploy/DEPLOY_ALIYUN.md](./deploy/DEPLOY_ALIYUN.md)。

### 自托管占位说明

`public/robots.txt`、`public/sitemap.xml` 与 `public/index.html` 中的 `xiaobai.example.com` 是自托管占位域名，上线前请替换为你的实际域名；`public/manifest.webmanifest` 中的 PWA 名称、图标与启动路径也请按你的自托管品牌一并检查替换。

## 合规说明

- **AI 身份披露**：伙伴会明确表明自己是 AI，不冒充真人。
- **18+**：注册需确认成年，伙伴年龄小于 18 岁会被拒绝创建，未成年保护无开关。
- **防沉迷**：连续聊天约 2 小时提醒休息。
- **危机接管**：自伤等危机场景由确定性规则接管（不走大模型），提供求助热线信息。
- **数据权利**：用户可导出、删除自己的全部数据；导出不含令牌与密码哈希。
- 公开运营前请自行完善服务条款、隐私政策中的运营主体信息（`public/app/terms.html`、`public/app/privacy.html` 中有待填写项），并遵守所在地的法律法规（如生成式 AI 服务、个人信息保护相关规定）。

## 致谢与协议

- 本项目以 MIT 协议发布，见 [LICENSE](./LICENSE)；第三方依赖与资源致谢见 [ACKNOWLEDGMENTS.md](./ACKNOWLEDGMENTS.md)。
