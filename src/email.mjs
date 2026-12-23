/**
 * 邮件发送（通过 Resend）。用于注册/找回密码验证码。
 *
 * Copyright (c) 2026 Xiaobai Contributors. MIT License.
 */

import tls from 'node:tls';
import net from 'node:net';
import { log } from './logger.mjs';

const RESEND_EMAILS_URL = 'https://api.resend.com/emails';
const APP_URL = process.env.APP_URL || 'http://localhost:3000';
const APP_NAME = process.env.APP_NAME || '小白 · 记忆陪伴';

function normalizeFrom(value) {
  const raw = (value || '').trim();
  if (raw.includes('<') && raw.includes('>')) return raw;

  const match = raw.match(/(.+?)\s+([^\s<>]+@[^\s<>]+)$/);
  if (!match) return raw;
  return `${match[1].trim()} <${match[2].trim()}>`;
}

/**
 * Email 工作模式：
 *   - "resend"     ：通过 Resend HTTP API 发送（需要 RESEND_API_KEY + RESEND_FROM）
 *   - "dev_stdout" ：不发邮件，把验证码醒目地打到服务日志（开发 / 自托管首次启动用）
 *
 * 解析优先级（最高 → 最低）：
 *   1. 环境变量 EMAIL_MODE 显式指定（resend / dev_stdout）
 *   2. EMAIL_DEV_MODE=1 → dev_stdout
 *   3. RESEND_API_KEY 与 RESEND_FROM 都已配置 → resend
 *   4. 否则 → dev_stdout（fallback，不阻塞首次部署）
 */
export function getSmtpConfig() {
  const host = String(process.env.SMTP_HOST || 'smtp.qq.com').trim();
  const port = Number(process.env.SMTP_PORT) || 465;
  const user = String(process.env.SMTP_USER || '').trim();
  const pass = String(process.env.SMTP_PASS || '').trim();
  const from = String(process.env.SMTP_FROM || user).trim();
  const usable = (v) => !!v && v !== 'REPLACE_ME';
  return { host, port, user, pass, from, configured: usable(user) && usable(pass) };
}

export function getEmailMode() {
  const explicit = String(process.env.EMAIL_MODE || '').toLowerCase().trim();
  if (explicit === 'smtp') {
    if (getSmtpConfig().configured) return 'smtp';
    log('warn', '[Email] EMAIL_MODE=smtp 但 SMTP_USER/SMTP_PASS 未配置（或仍是占位符），回退 dev_stdout');
    return 'dev_stdout';
  }
  if (explicit === 'resend' || explicit === 'dev_stdout') return explicit;
  if (String(process.env.EMAIL_DEV_MODE || '').trim() === '1') return 'dev_stdout';
  if (process.env.RESEND_API_KEY && process.env.RESEND_FROM) return 'resend';
  return 'dev_stdout';
}

// ─── SMTP 发送（手写极简客户端，避免新增依赖；QQ 邮箱 465 SSL / 587 STARTTLS）──
function smtpSend({ host, port, user, pass, from, to, subject, text, html }) {
  return new Promise((resolve, reject) => {
    const tlsOff = String(process.env.SMTP_TLS || '').toLowerCase() === 'off'; // 本地 mock/内网中继用
    const implicitTls = port === 465 && !tlsOff;
    let socket = implicitTls
      ? tls.connect({ host, port, servername: host })
      : net.connect({ host, port });
    socket.setTimeout(20_000);
    let buf = '';
    let step = 0;
    const fromAddr = (from.match(/<([^>]+)>/) || [null, from])[1].trim();
    const b64 = (v) => Buffer.from(String(v), 'utf8').toString('base64');
    const boundary = `xiaobai-${Date.now().toString(36)}`;
    // 发件人显示名含中文必须 RFC 2047 编码，否则 QQ/163 显示乱码
    const fromHeader = from.includes('<')
      ? from.replace(/^([^<]*?)\s*</, (m, name) => (name.trim() ? `=?UTF-8?B?${b64(name.trim())}?= <` : '<'))
      : `=?UTF-8?B?${b64(APP_NAME)}?= <${fromAddr}>`;
    const headers = [
      `From: ${fromHeader}`,
      `To: ${to}`,
      `Subject: =?UTF-8?B?${b64(subject)}?=`,
      'MIME-Version: 1.0',
      html ? `Content-Type: multipart/alternative; boundary="${boundary}"` : 'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
    ];
    const body = html
      ? [`--${boundary}`, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64(text),
         `--${boundary}`, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64(html),
         `--${boundary}--`, ''].join('\r\n')
      : b64(text);
    const message = headers.join('\r\n') + '\r\n\r\n' + body.replace(/\r\n\.\r\n/g, '\r\n..\r\n') + '\r\n.';
    const commands = [
      () => `EHLO ${host}`,
      () => 'AUTH LOGIN',
      () => b64(user),
      () => b64(pass),
      () => `MAIL FROM:<${fromAddr}>`,
      () => `RCPT TO:<${to}>`,
      () => 'DATA',
      () => message,
      () => 'QUIT',
    ];
    let startTlsPending = !implicitTls && !tlsOff;
    const fail = (e) => { try { socket.destroy(); } catch {} reject(e); };
    socket.on('timeout', () => fail(new Error('SMTP 连接超时')));
    socket.on('error', fail);
    const onData = (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\r\n');
      // 最后一行可能不完整，留到下次
      buf = lines.pop();
      for (const line of lines) {
        if (!/^\d{3}[ ]/.test(line)) continue;   // 多行回复的中间行（250-...）跳过
        const code = Number(line.slice(0, 3));
        if (code >= 400) return fail(new Error(`SMTP 错误 ${code}: ${line.slice(4, 120)}`));
        if (startTlsPending && step === 1) {
          // 明文 EHLO 后先 STARTTLS 再继续
          startTlsPending = false;
          socket.write('STARTTLS\r\n');
          step = 0.5;
          continue;
        }
        if (step === 0.5) {
          if (code !== 220) return fail(new Error(`SMTP STARTTLS 被拒 ${code}`));
          const plain = socket;
          plain.removeAllListeners('data');
          socket = tls.connect({ socket: plain, servername: host }, () => {
            step = 1;
            socket.write(commands[0]() + '\r\n');
          });
          socket.setTimeout(20_000);
          socket.on('timeout', () => fail(new Error('SMTP 连接超时')));
          socket.on('error', fail);
          socket.on('data', onData);
          return;
        }
        if (step >= commands.length) { try { socket.end(); } catch {} return resolve(true); }
        socket.write(commands[step]() + '\r\n');
        step++;
      }
    };
    socket.on('data', onData);
  });
}

async function sendViaSmtp(to, subject, text, html) {
  const cfg = getSmtpConfig();
  if (!cfg.configured) throw new Error('SMTP_USER / SMTP_PASS 未配置');
  await smtpSend({ ...cfg, to, subject, text, html });
  log('info', `[Email] SMTP 发送成功 recipient=${to} host=${cfg.host}:${cfg.port}`);
}

function logDevCode(email, code) {
  const banner = '═'.repeat(60);
  // 直接 console.log 而不是 log()，确保即便日志级别被调高也能看见
  console.log(`\n${banner}`);
  console.log(`📬  [EMAIL_DEV_MODE] 验证码（未真发邮件，请勿用于生产）`);
  console.log(`    收件人：${email}`);
  console.log(`    验证码：    ${code}`);
  console.log(`    5 分钟内有效。`);
  console.log(`    若要改为真实发邮件，请在 .env 配置 RESEND_API_KEY + RESEND_FROM`);
  console.log(`${banner}\n`);
}

/**
 * v1.21.2 (#263 后续)：运维告警邮件——proactive 死人开关等系统级 CRITICAL 用。
 * 复用注册验证码同一 Resend 通道，**不依赖 bot 自身回复链路**；
 * dev_stdout 模式直接打印（测试/红色验证靠它断言）。失败抛错由调用方 fail-open。
 */
export async function sendOpsAlertEmail(to, subject, text) {
  const mode = getEmailMode();
  if (mode === 'dev_stdout') {
    console.log(`\n${'═'.repeat(60)}\n🚨  [EMAIL_DEV_MODE] 运维告警（未真发邮件）\n    收件人：${to}\n    主题：${subject}\n    ${String(text).split('\n').join('\n    ')}\n${'═'.repeat(60)}\n`);
    log('warn', `[Email] dev_stdout 运维告警：${subject}`);
    return null;   // dev 模式不真发，无投递凭据
  }
  if (mode === 'smtp') {
    await sendViaSmtp(to, `[${APP_NAME} 运维告警] ${subject}`, String(text));
    return null;
  }
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey || !process.env.RESEND_FROM) throw new Error('RESEND_API_KEY / RESEND_FROM 未配置');
  const res = await fetch(RESEND_EMAILS_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: normalizeFrom(process.env.RESEND_FROM),
      to: [to],
      subject: `[${APP_NAME} 运维告警] ${subject}`,
      text: String(text),
    }),
  });
  if (!res.ok) throw new Error(`Resend HTTP ${res.status}`);
  // v1.21.6: 返回 Resend message-id 作投递凭据——死人开关报警可追踪（成功路径此前吞了 id）
  const body = await res.json().catch(() => ({}));
  return body.id || null;
}

export async function sendVerificationEmail(email, code) {
  const mode = getEmailMode();

  if (mode === 'dev_stdout') {
    logDevCode(email, code);
    log('info', `[Email] dev_stdout 模式：验证码已打印到服务日志（recipient=${email}）`);
    return;
  }

  const subject = `【${APP_NAME}】你的验证码`;
  const textBody = [
    `${APP_NAME}`,
    '一只叼着信封的白色小狗，会记得你们的故事。',
    '',
    '你好，你正在验证账号，验证码是：',
    '',
    `    ${code}`,
    '',
    '验证码 5 分钟内有效，请勿告诉任何人。',
    '如果不是你本人操作，请忽略此邮件，你的账号不会受到影响。',
    '',
    '—— 小白 · 记忆陪伴（系统自动发送，请勿直接回复）',
  ].join('\n');
  const htmlBody = buildVerificationHtml(code);
  if (mode === 'smtp') {
    await sendViaSmtp(email, subject, textBody, htmlBody);
    return;
  }

  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    throw new Error('RESEND_API_KEY is not configured');
  }
  if (!process.env.RESEND_FROM) {
    throw new Error('RESEND_FROM is not configured');
  }

  const res = await fetch(RESEND_EMAILS_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: normalizeFrom(process.env.RESEND_FROM),
      to: [email],
      subject,
      text: textBody,
      html: htmlBody,
    }),
  });

  if (!res.ok) {
    await res.text().catch(() => '');
    log('warn', `[Email] Resend 发送失败 status=${res.status}`);
    throw new Error(`Resend email failed with status ${res.status}`);
  }
}

function escapeHtml(v) {
  return String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/**
 * 验证码邮件 HTML：奶白品牌风、表格布局 + 全内联 CSS、不依赖外部图片
 * （QQ/163/Gmail 会拦截或剥离外链图与 SVG，故品牌标识用纯排版圆徽）。
 */
export function buildVerificationHtml(code) {
  const appName = escapeHtml(APP_NAME);
  const safeCode = escapeHtml(code);
  const siteLabel = escapeHtml(APP_URL.replace(/^https?:\/\//, ''));
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="color-scheme" content="light" />
  <title>${appName} 验证码</title>
</head>
<body style="margin:0;padding:0;background-color:#FFFBF3;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Hiragino Sans GB','Microsoft YaHei',Arial,sans-serif;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;">你的${appName}验证码是 ${safeCode}，5 分钟内有效。</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#FFFBF3;">
    <tr>
      <td align="center" style="padding:32px 16px;">
        <table role="presentation" width="520" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:520px;background-color:#FFFDF8;border:1px solid #EFE3D0;border-radius:24px;">
          <!-- 品牌头：圆徽 + 名称（纯排版，无外链图） -->
          <tr>
            <td align="center" style="padding:36px 32px 8px;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td align="center" valign="middle" width="64" height="64" style="width:64px;height:64px;background-color:#F6EFE3;border:2px solid #B08968;border-radius:50%;font-size:28px;font-weight:700;color:#7F5539;line-height:64px;">白</td>
                </tr>
              </table>
              <div style="margin-top:16px;font-size:22px;font-weight:700;color:#5C4033;letter-spacing:1px;">${appName}</div>
              <div style="margin-top:6px;font-size:13px;color:#B08968;">一只叼着信封的白色小狗，会记得你们的故事</div>
            </td>
          </tr>
          <!-- 正文 -->
          <tr>
            <td style="padding:24px 36px 8px;">
              <p style="margin:0 0 10px;font-size:16px;font-weight:700;color:#5C4033;">你好！</p>
              <p style="margin:0;font-size:14px;line-height:1.7;color:#8A7364;">
                你正在验证你的${appName}账号。请在页面中输入下方验证码完成操作：
              </p>
            </td>
          </tr>
          <!-- 验证码 -->
          <tr>
            <td style="padding:20px 36px 4px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td align="center" style="background-color:#F6EFE3;border:1.5px dashed #B08968;border-radius:16px;padding:26px 12px 20px;">
                    <div style="font-family:'SF Mono',Consolas,'Courier New',monospace;font-size:42px;font-weight:700;letter-spacing:10px;color:#7F5539;line-height:1.1;-webkit-user-select:all;user-select:all;">${safeCode}</div>
                    <div style="margin-top:12px;font-size:12px;color:#B08968;letter-spacing:2px;">5 分钟内有效 · 请勿告诉任何人</div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <!-- 安全提示 -->
          <tr>
            <td style="padding:20px 36px 32px;">
              <p style="margin:0;font-size:13px;line-height:1.7;color:#A08B7A;">
                如果这不是你本人的操作，请直接忽略此邮件，你的账号不会受到任何影响。小白的工作人员不会向你索要验证码。
              </p>
            </td>
          </tr>
          <!-- 页脚 -->
          <tr>
            <td align="center" style="background-color:#F6EFE3;border-radius:0 0 24px 24px;padding:20px 32px;">
              <p style="margin:0 0 4px;font-size:12px;color:#B08968;">
                &copy; 2026 ${appName} · <a href="${escapeHtml(APP_URL)}" style="color:#7F5539;text-decoration:none;">${siteLabel}</a>
              </p>
              <p style="margin:0;font-size:11px;color:#C4AE97;">此邮件由系统自动发送，请勿直接回复。</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}
