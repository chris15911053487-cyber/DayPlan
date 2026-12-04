# DayPlan

极简电子日历：一屏月历 + 当天安排，底部一个麦克风。

- **按住说话**：录音（16k 单声道、裁首尾静音、WAV）→ 百度短语音识别 → AI 拆成日程 → 确认卡片里可改标题、日期、时间、类型 → 保存。上滑取消，最长 60 秒。
- **轻点麦克风**：打字输入，同样走 AI 解析。
- 没配 AI 时用本地规则解析（今天/明天/后天/周几/下周几、几点几分、上午下午）。
- 计划可以打勾完成；点条目看原话、删除。月历左右滑动翻月。
- 日程存在服务器上（`/app/data/items.json`，Docker 卷 `dayplan_data`），手机和电脑看到同一份；回到页面、每分钟自动刷新。浏览器只缓存上次的内容。

> ⚠️ **没有登录和密码**：拿到网址的人都能查看、修改、删除日程，也会用掉你的百度语音和 AI 额度。服务端限制了最多 10000 条，防止磁盘被写满。

语音做法移植自 `~/Documents/AI/Claude/DayMate`（`apps/web/src/voice/recorder.ts`、`useHoldToTalk.tsx`、`apps/server/src/asr/baidu.ts`、`modules/assistant/prompt.ts`）。

## 结构

```
浏览器 ──HTTPS:3501──▶ caddy:3500（加密、证书）──HTTP:3000──▶ app（页面 + 日程存储 + 语音/AI 接口）
```

浏览器只在 HTTPS（或 localhost）下给麦克风，所以前面放一个 Caddy。Caddy 是一个 Web 服务器，这里只当"门卫"：申请证书、负责加密，再把请求原样转给 app。配置在 `Caddyfile`。

| 文件 | 作用 |
|---|---|
| `server.mjs` | 后端：静态页面、日程增删改、百度语音和 AI 代理（零依赖） |
| `public/index.html` | 前端：整个页面 |
| `Caddyfile` | HTTPS 配置 |
| `docker-compose.yml` | app + caddy（宿主机 3501 → 容器 3500，和 DayMate 的 3101 → 3100 一样） |
| `docker-compose.domain.yml` | 用域名证书时叠加：开 80 端口给 Let's Encrypt 验证 |

## 部署到云服务器（有域名）

证书三选一：

- **A. 自备证书**：用云厂商控制台的免费证书（下载 Nginx 格式），不用开 80 端口。到期要自己重新申请和替换。
- **B. 自动申请 Let's Encrypt**：Caddy 自动申请、自动续期，但要开 80 端口，且 80 不能被别的程序占用。
- **C. 复用宿主机 certbot 的证书**：服务器上已经有 Nginx + certbot 给这个域名签了证书（80 端口被 Nginx 占着，B 用不了）时选这个。certbot 自动续期，加一个钩子就不用再管。

1. **域名解析**：添加 A 记录，把域名指向服务器公网 IP。
2. **放行端口**：安全组和防火墙放行 TCP **3501**；选 B 还要放行 **80**。
3. **拉代码、填配置**：

   ```bash
   git clone git@github.com:chris15911053487-cyber/DayPlan.git
   cd DayPlan
   cp .env.example .env
   vi .env      # 填密钥；AI_MODEL_PARSE 和 DayMate 保持一致
   ```

   **选 A**：把证书放进 `certs/`（文件名改成 `fullchain.pem`、`privkey.pem`），`.env` 里写：

   ```bash
   APP_DOMAIN=你的域名
   TLS=/certs/fullchain.pem /certs/privkey.pem
   ```

   **选 B**：`.env` 里写：

   ```bash
   APP_DOMAIN=你的域名
   TLS=你的邮箱
   COMPOSE_FILE=docker-compose.yml:docker-compose.domain.yml
   ```

   **选 C**：`.env` 里写（要挂整个 `/etc/letsencrypt`：`live/` 里是指向 `../../archive/` 的软链接，只挂 `live/` 会失效）：

   ```bash
   APP_DOMAIN=你的域名
   TLS=/certs/live/你的域名/fullchain.pem /certs/live/你的域名/privkey.pem
   CERTS_DIR=/etc/letsencrypt
   ```

   再加 certbot 续期钩子：续期后 Nginx 会自动重新加载，Caddy 不会，要重启才读到新证书（只需做一次）：

   ```bash
   printf '#!/bin/sh\ndocker restart dayplan-caddy\n' > /etc/letsencrypt/renewal-hooks/deploy/restart-dayplan-caddy.sh
   chmod +x /etc/letsencrypt/renewal-hooks/deploy/restart-dayplan-caddy.sh
   ```

4. **启动**：`docker compose up -d --build`，`docker compose logs -f caddy` 看有没有报错。
5. 打开 `https://你的域名:3501`。

换证书（A）：替换证书文件后 `docker compose restart caddy`。

证书放在别处时（比如和其他项目共用一个证书目录），`.env` 里设 `CERTS_DIR=那个目录的绝对路径`，`TLS` 照 A 的写法。

**更新代码**：`git pull && docker compose up -d --build`（日程在卷里，不会丢）。

**备份日程**：

```bash
docker compose cp app:/app/data/items.json ./items-$(date +%F).json
```

## 本机 / 局域网（没有域名）

`.env` 里不填 `APP_DOMAIN`、`TLS`，填 `LAN_IP=电脑的局域网 IP`（`ipconfig getifaddr en0`），然后 `docker compose up -d --build`。

- 电脑：`https://localhost:3501`；手机（同一 Wi-Fi）：`https://<LAN_IP>:3501`
- 证书是 Caddy 自签的，浏览器第一次会提示"不安全"，点"高级 → 继续访问"即可，语音也能用。想去掉提示，在手机上信任根证书（一次即可）：
  - **iPhone**：Safari 打开 `https://<LAN_IP>:3501/ca.crt` → 允许下载描述文件 → 设置 → 已下载描述文件 → 安装 → 通用 → 关于本机 → 证书信任设置 → 打开 "Caddy Local Authority"。
  - **安卓**：下载 `/ca.crt` → 设置 → 安全 → 加密与凭据 → 安装证书 → CA 证书。

## 本地开发

```bash
node server.mjs          # 零依赖，Node 18+，读 .env，默认 http://localhost:3501，数据在 ./data/
```
