# 小白 · 记忆陪伴 —— 阿里云 ECS 部署手册

目标机器：阿里云学生机 ECS 经济型 e，2 核 2G / 40G ESSD，Ubuntu 22.04/24.04 或 Debian 12。
拿到公网 IP 后照此走，约 30–60 分钟（不含备案等待）。

> 现状提醒：小白目前跑在 Muse 本地（localhost:3000 + 本地模型代理 3010），
> 部署者的微信已通过 iLink 绑定。迁到服务器时**绑定凭据和数据库要一起迁**，
> 且同一时间只能一处在线（见 §9 迁移）。

---

## 0. 买机时选什么

| 项 | 选 |
|---|---|
| 地域 | 华东1（杭州）或华东2（上海），离福州近；**备案地域与服务器地域一致** |
| 镜像 | Ubuntu 24.04 LTS 64 位（或 Debian 12） |
| 带宽 | 学生机固定带宽即可；聊天流量小，落地页图片注意压缩 |
| 登录 | **密钥对**（不要只用密码）；把私钥存好，不要发聊天 |
| 安全组 | 见 §1 |

## 1. 安全组（阿里云控制台 → ECS → 安全组 → 入方向）

只放行三条，来源按需收紧：

| 端口 | 来源 | 用途 |
|---|---|---|
| 22/tcp | 尽量只填你家宽带 IP/32；不确定就 0.0.0.0/0 但必须密钥登录+禁密码 | SSH |
| 80/tcp | 0.0.0.0/0 | HTTP（备案前可先关，备案后开） |
| 443/tcp | 0.0.0.0/0 | HTTPS |

**不要放行 3000 / 3010**：Node 只经 nginx 反代对外，模型 API 在服务器上直连（见 §6），不需要本地代理端口。

## 2. 域名与备案（国内服务器硬性）

1. 域名在阿里云买（.com 首年几十元），实名认证后提交 **ICP 备案**（阿里云备案系统，个人备案填真实信息；网站名称别带"AI/聊天/陪伴"等易被打回的词，可用中性名，内容描述写个人学习/工具类——以管局审核为准，不要造假）。
2. 备案审核通常 1–3 周。**备案通过前域名不能解析到国内服务器对外提供网站**；期间可先用 IP 在本机/内测方式调试（浏览器访问 IP 会被阿里云拦截提示备案，属正常）。
3. 备案通过后：域名解析 A 记录 → ECS 公网 IP；`www` 可选 CNAME。
4. 微信 iLink 聊天本身不依赖域名；但用户注册/创建伙伴/导入记忆走网页，正式给别人用必须等备案+HTTPS。

## 3. 上传代码

本地（Muse 机器）打包，排除依赖与数据、密钥：

```bash
cd ~/workspace/projects/xiyuai
tar czf /tmp/xiaobai-code.tgz \
  --exclude=node_modules --exclude=.git --exclude=data \
  --exclude=.env --exclude=.weixin-credentials.json \
  --exclude=.admin-credentials --exclude=.auth-secret \
  --exclude=logs .
scp -i <私钥> /tmp/xiaobai-code.tgz root@<ECS_IP>:/tmp/
```

服务器上解包到 `/opt/xiaobai`（server-setup.sh 会建用户和目录；顺序：先解包再跑 setup，或 setup 后解包再 chown 一次）：

```bash
mkdir -p /opt/xiaobai && tar xzf /tmp/xiaobai-code.tgz -C /opt/xiaobai
```

> 不要用 `git clone` 上游溪语仓库代替：小白的改造（品牌/双类型/多伙伴/导入/奶白落地页）
> 只在本地这份代码里，上游没有。后续更新也走 rsync/tar（见 §10）。

## 4. 服务器初始化（一键）

```bash
ssh -i <私钥> root@<ECS_IP>
DOMAIN=<你的域名> bash /opt/xiaobai/deploy/server-setup.sh
# 域名还没备案好就先不带 DOMAIN，备案后再带域名重跑一次（幂等）
```

脚本做：装 Node 20/nginx/certbot/sqlite3/编译工具 → 建 `xiaobai` 系统用户 →
写 `.env` 骨架（chmod 600，不覆盖已有）→ 装 systemd unit（`xiaobai.service` +
每日 04:10 备份 timer）→ nginx 站点（先 HTTP）→ logrotate → ufw 只放行 22/80/443。

然后装依赖（better-sqlite3 / wx-voice 需要编译，2G 内存够，约几分钟）：

```bash
sudo -u xiaobai bash -c 'cd /opt/xiaobai && npm ci --omit=dev'
```

## 5. .env 配置清单

文件 `/opt/xiaobai/.env`，权限 **600**，属主 `xiaobai`。逐项核对：

| 键 | 生产值 | 说明 |
|---|---|---|
| `NODE_ENV` | `production` | |
| `API_PORT` | `3000` | 只监听本机经 nginx 反代；确认应用绑定与安全组不暴露 3000 |
| `APP_URL` | `https://你的域名` | 无尾斜杠；备案前临时 `http://127.0.0.1:3000` |
| `TRUST_PROXY` | `1` | 在 nginx 后取真实 IP（限流/日志） |
| `SINGLE_USER` | `false` | **生产必须关**，否则绕过注册鉴权 |
| `APP_NAME` / `DEFAULT_COMPANION_NAME` | `小白 · 记忆陪伴` / `小白` | |
| `DB_PATH` | `/opt/xiaobai/data/bot.db` | 迁移时把本地 bot.db 放这里 |
| `ANTI_ADDICTION_GUARD` | `1` | 防沉迷合规开关，保持开 |
| `INNER_OS_MODE` | `selective` | 省 token；嫌慢可评估 `off` |
| `COALESCE_*` / `REPLY_DELAY_*` | 2500/8000/600/3500/50 | 实测调优值 |
| `PHOTO_CITY_LAT/LON` | `26.08 / 119.30` | 福州 |
| `CHAT_PROVIDER` 等 | 见 §6 | |
| `EMAIL_MODE` | 见 §8 | 生产不能留 dev_stdout |
| `ZHIPU_API_KEY` | 智谱开放平台 Key | 向量记忆；不填则语义检索降级 |

改完：`systemctl restart xiaobai`。

## 6. 模型 API 怎么接（关键）

本地架构里有个 `deploy/local-model-proxy.py（本地开发脚本，未随仓库公开）`（127.0.0.1:3010）：它存在的唯一原因是
**真实 Key 在 Muse 安全存储里**，代理每请求取 surrogate、由 Muse 换真 Key，
Key 永不落盘。**服务器上没有 Muse 安全存储，这个代理跑不起来，也不该跑。**

| 方案 | 做法 | 评价 |
|---|---|---|
| **A. 服务器直连（推荐）** | `.env` 里 `OPENAI_COMPATIBLE_BASE_URL=https://api.example.com/v1`，`OPENAI_COMPATIBLE_API_KEY=` 填部署者的模型 API **专用令牌**（建议为本项目单独建一个） | 最简单、少一跳延迟。Key 落服务器 `.env` 文件：chmod 600 + 属主 xiaobai + 不进 git + 安全组不暴露端口，风险可控；令牌可随时在 模型服务后台吊销重建 |
| B. 服务器跑代理+环境变量 Key | 把 local-model-proxy 改成读 env Key 转发 | 多一层无收益，Key 照样在服务器上，不选 |
| C. 换官方模型 API | DeepSeek/智谱等官方 Key 直连 | 中转不可用时的备选；改 BASE_URL/模型名即可，代码不用动 |

操作（部署者本人做，Key 不要发聊天、不要截图）：

```bash
ssh -i <私钥> root@<ECS_IP>
nano /opt/xiaobai/.env   # 填 OPENAI_COMPATIBLE_API_KEY=（模型服务后台「小白」令牌）
chmod 600 /opt/xiaobai/.env
systemctl restart xiaobai
```

注意：聊天内容经 第三方中转服务器，敏感内容勿聊（与本地一致）；模型名是中转标签，
真实身份未核实；额度在 模型服务后台看，耗尽/被限流时小白会回复失败——建议后台设额度告警。

## 7. 启动与 HTTPS

```bash
systemctl start xiaobai
systemctl status xiaobai
curl -s http://127.0.0.1:3000/ -o /dev/null -w '%{http_code}\n'   # 期望 200
journalctl -u xiaobai -f                                          # 看启动日志
```

备案通过 + 域名解析生效后开 HTTPS（certbot 自动改 nginx 并设定时续期）：

```bash
DOMAIN=<你的域名> bash /opt/xiaobai/deploy/server-setup.sh   # 先让 nginx server_name 对上
certbot --nginx -d <你的域名>
nginx -t && systemctl reload nginx
# 然后把 .env 的 APP_URL 改成 https://<你的域名> 并 restart
```

验证：浏览器开 `https://<域名>` 落地页正常；注册测试号 → 创建伙伴 → 扫码绑定 → 微信发消息能回。

## 8. 生产安全清单（上线前逐项打勾）

- [ ] SSH 密钥登录，`PasswordAuthentication no`，root 远程登录按需禁用/仅密钥
- [ ] 安全组 + ufw 只放行 22/80/443，3000 不对外
- [ ] `.env` chmod 600、属主 xiaobai；`.weixin-credentials.json`、`.auth-secret`、`.admin-credentials` 同样 600
- [ ] `SINGLE_USER=false`、`TRUST_PROXY=1`、`APP_URL` 为正式 https 域名
- [ ] admin 账号改强密码（本地 admin 哈希文件不要原样迁到公网后继续用弱口令）；setup 向导页确认不对未授权开放
- [ ] **注册邮箱服务**：`EMAIL_MODE=dev_stdout` 时验证码打在日志里，任何人注册都收不到邮件——正式开放注册前接真实 SMTP（阿里云邮件推送/腾讯企业邮等），Kai 账号占位邮箱换真实邮箱
- [ ] 条款/隐私页填真实运营主体、所在地、联系邮箱（现在是占位）
- [ ] 日志轮转已装（logrotate 14 天）；`journalctl --vacuum-size=200M` 限 journal 体积
- [ ] 备份 timer 在跑：`systemctl list-timers xiaobai-backup.timer`；手动跑一次 `bash deploy/backup.sh` 验证
- [ ] 阿里云控制台开费用告警（学生机带宽/流量超了会扣费）、异地登录告警
- [ ] 系统自动安全更新：`apt install unattended-upgrades` 并启用

## 9. 从本地迁移已有数据（一次性）

要迁三样：`data/bot.db`（账号/伙伴/记忆）、`.weixin-credentials.json`（iLink 绑定）、
`.auth-secret`（会话签名，不迁则所有登录失效需重登，可接受则不必迁）。

```bash
# 1) 先停本地小白，避免两边同时长轮询抢消息
# 2) 本地打包（单独传，不要混进代码包）
scp -i <私钥> data/bot.db .weixin-credentials.json root@<ECS_IP>:/tmp/
# 3) 服务器上就位
install -o xiaobai -g xiaobai -m 600 /tmp/bot.db /opt/xiaobai/data/bot.db
install -o xiaobai -g xiaobai -m 600 /tmp/.weixin-credentials.json /opt/xiaobai/.weixin-credentials.json
systemctl start xiaobai
# 4) 用微信发一条消息验证回复；确认无误后本地服务保持停机（或只作开发）
```

回滚：停服务器 xiaobai → 本地重新 start-xiaobai.sh 即恢复原状（数据库以迁移时点为准，
迁移后服务器上产生的新聊天记录不会自动回本地，需要时把服务器 bot.db 拉回覆盖）。

## 10. 更新流程

```bash
# 本地打包新代码（同 §3 的 tar 命令）→ scp → 服务器：
systemctl stop xiaobai
bash /opt/xiaobai/deploy/backup.sh            # 更新前先备份
tar xzf /tmp/xiaobai-code.tgz -C /opt/xiaobai  # 不含 data/.env/凭据，不会覆盖
chown -R xiaobai:xiaobai /opt/xiaobai
sudo -u xiaobai bash -c 'cd /opt/xiaobai && npm ci --omit=dev'   # 依赖变了才需要
systemctl start xiaobai && curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/
```

回滚：保留上一版 tar 包，解包覆盖后 restart；数据库结构若已迁移，用更新前备份恢复
（停服 → 解压 bot-*.db.gz 覆盖 data/bot.db → 起服）。

## 11. 备份

- 自动：systemd timer 每日 04:10 跑 `deploy/backup.sh`（SQLite 在线热备份 +
  integrity_check + gzip，保留 7 天，目录 `/opt/xiaobai/data/backups/`）。
- 异地（强烈建议）：给 `BACKUP_REMOTE=user@host:/path/` 配免密 rsync，
  或定期把 backups 拉回本地。**只存本机不算备份**（学生机到期/误删全没）。
- 恢复演练：每季度拿最新备份在临时目录起实例验证能登录、记忆在。

## 12. 常见问题

| 现象 | 查 |
|---|---|
| 域名打开是阿里云备案拦截页 | 备案未通过或域名未备案，§2 |
| 502 Bad Gateway | `systemctl status xiaobai`、`journalctl -u xiaobai -n 50`，多半 .env 缺 Key 或端口被占 |
| 小白不回微信 | iLink 凭据是否迁了、本地旧服务是否还开着抢轮询、模型额度/Key 是否有效 |
| 回复慢 | 中转延迟 + Inner OS；先看 journal 时间戳，别乱改合并/打字延迟参数 |
| 注册收不到验证码 | EMAIL_MODE 还是 dev_stdout，§8 |
| 内存告警/OOM | 2G 机器：unit 已设 MemoryMax=1400M；查 `free -h`，必要时加 2G swap |
