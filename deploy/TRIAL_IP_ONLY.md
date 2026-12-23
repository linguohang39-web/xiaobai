# 小白 · 阿里云免费试用机 IP-only 试部署

先领 1 个月免费 ECS 试部署：无域名、无备案、只用公网 IP 访问。
主流程同 `DEPLOY_ALIYUN.md`，本文只写差异。

## 结论先行：HTTP+IP 登录可用，无需改代码

- 全站**不用 cookie**：登录态是 HMAC 签名 token（`src/auth.mjs`），前端存 localStorage、请求带 `Authorization: Bearer`。没有 `Set-Cookie`、没有 Secure cookie、没有 helmet/HSTS 强制跳转 HTTPS。
- 所以 `http://公网IP` 下注册/登录/创建伙伴/导入记忆/绑微信全流程可用。
- 代价：HTTP 明文，密码和 token 在网络上可被窃听。试用期只给熟人、别用重要密码；正式机上 HTTPS 后自然解决。

## 与正式部署的差异

| 项 | 试用机（IP-only） | 正式机 |
|---|---|---|
| 初始化 | `TRIAL=1 bash deploy/server-setup.sh`（不传 DOMAIN） | `DOMAIN=域名 bash deploy/server-setup.sh` |
| nginx | `listen 80 default_server; server_name _;`，IP 直达 | 域名 server_name + certbot HTTPS |
| APP_URL | `http://<公网IP>`（无尾斜杠；微信绑定提示里会显示这个地址） | `https://域名` |
| TRUST_PROXY | `1`（同正式，nginx 反代一层） | `1` |
| 备案 | 不需要（IP 访问不触发备案拦截；但别绑未备案域名到国内 IP，会被拦截） | 必须 |
| 邮件 | `EMAIL_MODE=dev_stdout`，验证码打服务器日志 | 接 SMTP |

## 注册：天然邀请制，不用改代码

代码没有邀请码/关闭注册开关，但 `EMAIL_MODE=dev_stdout` 时注册验证码只打在服务器日志里——陌生人注册不了（拿不到码），Kai 给谁开号就从日志里把码发给谁。试用期保持这个状态即可，不要为了方便接真实邮件。

额外加固（可选，二选一）：
- 安全组 80 端口只放行部署者和朋友的 IP（朋友 IP 会变，维护烦）；
- nginx 给 `/app/` 加 basic auth（多一层密码，分享链接时一起给）。

## 安全组（阿里云控制台）

入方向只放行：22（建议只放部署者的 IP）、80。443 试用期不用开。3000/3010 绝不对外（应用只监听本机反代）。

## 试用期费用告警（重要）

- 免费实例每月赠送公网流出流量（社区口径约 20GB），**超额按量计费**（约 0.8 元/GB，以控制台为准）。小白网页+图片流量不大，但被扫描/刷流量会烧钱。
- 必做：阿里云控制台 → 费用 → 设置**费用预警**（如余额/月消费阈值短信告警）；每周看一次流量用量。
- **到期不会自动释放**：免费期结束前手动释放实例并勾选释放云盘，否则转按量付费继续扣钱。领实例时就记下到期日，提前 3 天处理迁移/释放。
- 续领 6 个月要完成指定实验任务，在首月有效期内做；决定买 99 正式机的话不必续领。

## 迁移清单：试用机 → 99 元正式机

要迁的三样：`data/bot.db`（账号/伙伴/记忆/绑定关系）、`.weixin-credentials.json`（iLink bot 凭据，chmod 600）、`.env`（改 APP_URL 为 https 域名，其余照搬；模型 API Key 在里面，传输走 scp 不走聊天）。

切换步骤（核心：两边不能同时轮询 iLink，否则消息被两边抢、回复重复/丢失）：

1. 正式机先装好环境+代码+`.env`（APP_URL 改好），**先不启动** xiaobai 服务。
2. 试用机 `systemctl stop xiaobai`，确认进程退出（轮询停止）。
3. 试用机做最后备份：`bash deploy/backup.sh`，再 scp `bot.db`（或备份包）、`.weixin-credentials.json`、`.env` 到正式机对应位置，修权限（`.env`/凭据 600，属主 xiaobai）。
4. 正式机 `systemctl start xiaobai`，看日志确认 iLink 凭据加载、轮询正常；用微信发一条测试，确认回复。
5. 网页验证：域名 HTTPS 打开、登录原账号、伙伴和记忆都在。
6. 试用机保持停机观察 1–2 天无问题后，在控制台释放实例+云盘（防继续计费）。微信绑定不用重扫码。
7. 若正式机出问题回滚：停正式机 → 试用机重新 start（数据以停机时刻为准，切换后产生的新消息在正式机 db 里，回滚前先把正式机 bot.db 拷回试用机）。

本地（Muse 机器）现运行实例迁到试用机同理：先停本地服务再传 db+凭据，避免本地与试用机同时轮询。
