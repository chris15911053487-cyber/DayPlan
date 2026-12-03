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
浏览器 ──HTTPS:3501──▶ caddy（加密、证书）──HTTP:3000──▶ app（页面 + 日程存储 + 语音/AI 接口）
```

浏览器只在 HTTPS（或 localhost）下给麦克风，所以前面放一个 Caddy。Caddy 是一个 Web 服务器，这里只当"门卫"：申请证书、负责加密，再把请求原样转给 app。配置在 `Caddyfile`。

| 文件 | 作用 |
|---|---|
| `server.mjs` | 后端：静态页面、日程增删改、百度语音和 AI 代理（零依赖） |
| `public/index.html` | 前端：整个页面 |
| `Caddyfile` | HTTPS 配置 |
| `docker-compose.yml` | app + caddy |
| `docker-compose.domain.yml` | 用域名证书时叠加：开 80 端口给 Let's Encrypt 验证 |

## 部署到云服务器（有域名）

1. **域名解析**：添加 A 记录，把域名指向服务器公网 IP。
2. **放行端口**：云厂商安全组和服务器防火墙放行 TCP **3501**（网站）和 **80**（申请、续期证书）。80 端口不能被别的程序（如 nginx）占用。
3. **装 Docker**（已装可跳过）：`curl -fsSL https://get.docker.com | sh`
4. **拉代码、填配置**：

   ```bash
   git clone git@github.com:chris15911053487-cyber/DayPlan.git
   cd DayPlan
   cp .env.example .env
   vi .env
   ```

   `.env` 要填：

   ```bash
   BAIDU_ASR_API_KEY=...
   BAIDU_ASR_SECRET_KEY=...
   AI_API_KEY=...
   APP_DOMAIN=你的域名            # 例如 dayplan.example.com
   TLS=你的邮箱                   # Let's Encrypt 用来发到期提醒
   COMPOSE_FILE=docker-compose.yml:docker-compose.domain.yml
   ```

5. **启动**：

   ```bash
   docker compose up -d --build
   docker compose logs -f caddy   # 看到 certificate obtained successfully 就好了
   ```

6. 打开 `https://你的域名:3501`。

证书 90 天有效，Caddy 会自动续期（80 端口要一直开着）。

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
