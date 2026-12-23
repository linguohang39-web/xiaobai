# AGENTS.md — 小白 · 记忆陪伴（给 Codex / 其他编码 Agent）

## 项目是什么
- 「小白 · 记忆陪伴」Xiaobai：AI 情感陪伴与数字记忆。微信（iLink/ClawBot）+ 网页双入口，
  伙伴有长期记忆、自己的生活作息、情绪与主动消息。默认伙伴是白色小狗「小白」，
  用户可添加多个宠物/人类伙伴（朋友/家人/恋人/其他）。
- 底座：开源溪语 AI（xiyuailove/xiyuai，MIT），Node.js + Express + SQLite（better-sqlite3），单进程。
- 规格以 `docs/PRODUCT_SPEC.md` 为准；部署手册 `deploy/DEPLOY_ALIYUN.md`、`deploy/TRIAL_IP_ONLY.md`。
- 生产：云服务器 ECS 2核2G，`/opt/xiaobai`，systemd `xiaobai` + nginx，
  http://YOUR_SERVER_IP（IP+HTTP 试用，域名/备案待定）。
  本地这份是开发副本，**本地服务不要启动**（会与服务器抢 iLink 轮询）；本地测试必须 `ILINK_DISABLE=1` + 隔离 DB。

## 品牌与文案红线
- 主色只用奶白色系（奶白 #FFFBF3 / 奶油 #F6EFE3 / 拿铁 #B08968 / 可可 #7F5539），不用浅蓝/粉。
- Logo：`public/assets/xiaobai-logo.png`（Kai 提供的黑白叼爱心信封小狗），换图只覆盖此文件。
- 定位词：AI 情感陪伴与数字记忆。**禁止**「AI女友」等定位词；关系阶段：初识/熟悉/亲近/信赖/家人。
- 宠物按动物生活、人按人生活，不串戏（狗不能说自己上大学/上班）。

## 合规红线（不可削弱）
- AI 身份披露、18+（注册确认 + 伙伴年龄 <18 拒绝）、防沉迷（2 小时提醒）、
  危机场景确定性接管（不走 LLM，含 12356 / 110 / 120）、未成年保护无开关。
- 数据可导出/删除；导出不得含 bot_token、密码哈希、API Key。
- 导入聊天记录：原文不落库不落盘，只存用户确认后的记忆条目。

## 禁止触碰
- 用户数据：`data/bot.db` 及备份、服务器数据库、任何真实聊天记录——测试只用虚构数据 + 隔离临时 DB。
- 密钥：`.env`、`.weixin-credentials.json`、`.admin-credentials`、`.auth-secret`、
  模型 API 令牌、邮箱 SMTP 授权码、Tavily Key、每用户 API 配置（加密存库）。
  不打印、不落盘、不写进代码/日志/提交。日志不含聊天内容与 Key。
- 服务器：不直接改生产；改动先本地验证，由 Muse 审查后只同步改动文件
  （排除 node_modules/data/.env/凭据），restart 后验证首页 200、`/api/health` setup_required=false、iLink getUpdates 正常。
- 不 git commit / push，除非 Kai 明确要求。保留 MIT LICENSE 与原作者版权声明。

## 架构要点
- 聊天链路：微信 iLink ⇄ `src/bot.mjs` ⇄ `src/ai.mjs`（人设/记忆/合规）⇄ provider（OpenAI 兼容）。
  全局默认 OpenAI 兼容渠道（模型由 .env 的 CHAT_MODEL / FALLBACK_MODEL 配置）：首选 10s 超时切备用 + 健康度路由；
  后台任务（日程/记忆提取）限并发、失败冷却，聊天优先。
- 每用户专属 API：管理员后台逐个配置（`user_api_configs`，AES-256-GCM 加密），
  AsyncLocalStorage 传 account_id，严禁串号；未配走全局。
- 联网搜索：`src/web_search.mjs`（Tavily 等），后台可管理，Key 脱敏。
- 主动消息：计划封顶 6 条/天，刚聊过 45 分钟不打扰，深夜不发，网页用户进聊天记录。

## 验证命令（改完必跑）
```bash
npm run check:imports        # 期望 Pass 21 / Fail 0
npx eslint <改动文件>
# 隔离冒烟：ILINK_DISABLE=1 + 临时 DB 起服务，测注册/建伙伴/聊天/相关接口，未授权接口应 401
```
- 涉及合规层改动：额外回归危机接管、防沉迷、18+ 拒绝、数据导出/删除。

## 工作方式
- 小步改动、说明改了哪些文件与验证结果；不确定先问 Muse/Kai，不要猜生产配置。
- 代码与提示词可能经第三方模型中转：不要把用户隐私、密钥、真实聊天记录放进上下文。
