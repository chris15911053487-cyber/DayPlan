# DayPlan

极简电子日历：一屏月历 + 当天安排，底部一个麦克风。

- **点一下麦克风说话，再点一下完成**：录音（16k 单声道、裁首尾静音、WAV）→ 百度短语音识别 → AI 整理。录音时点 ✕ 取消，最长 60 秒。左边键盘按钮是打字，右边对话按钮是导入聊天，都走 AI。
- **说一句话就能操作日历**，不只是新增：
  - 记新的事：「明天下午三点和老王开会，周五前交季度报告」
  - 改已有的：「把明天的会改到四点」「跑步那条打勾」「季度报告不用交了」
  - 纠正上一句：「不对，是周四」（3 分钟内，会当成在改刚记的那条）
  - 提问：「这周还有什么没做」，弹出回答，不改任何东西
  - 总结：「总结一下这周」「帮我写个周报」「首页改版什么进展」，直接打开总结
- **导入聊天 / 会议纪要**：把聊天、会议纪要或笔记粘贴进来（一次最多 5 万字），AI 提炼出你要做的事（计划）、别人答应你的事（等待）、没说定的约（待定），外加一条整理好的纪要（想法，备注里按议题分条，原文完整保存在这一条上）。一律先进确认卡片，勾掉不要的再保存。
- **总结**（右上角文档按钮，或者直接说）：选今天 / 本周 / 上周 / 本月 / 上月，"给自己看"或"日报 / 周报（发给别人）"，可以只看某件事或某个人。服务端把这段时间的全部条目连同备注（会议纪要）交给 AI 写；跟进某件事时按关键词把相关条目和纪要串起来。写完能复制、存成一条记录、把没做完的一键挪到明天，也能接着说"短一点""按项目分"改写。
- **看得到处理过程**：说完话，麦克风上方的卡片一步步显示：听到了什么 → 理解的意图（AI 用"你想……"复述一遍）→ 对照了哪条日程、依据是什么 → 有没有冲突 → 执行结果（可撤销）。可以收起，也可以关掉。右上角时钟按钮是**对话记录**：最近 300 句话和各自的处理过程，存在服务器上（`data/turns.json`）。
- **每条日程的变更记录**：点开一条能看到它怎么来的、后来每次怎么变的（时间 15:00 → 16:00），每次都带上来源（语音 / 打字 / 导入聊天 / 手动 / 助手 / 撤销）和那句原话。
- **有把握就直接做，处理过程卡片里可以撤销**；AI 拿不准（会反问一句）、要删除、和已有计划时间冲突、导入聊天、或者没配 AI 时，才弹确认卡片。
- **冲突检查**：同一天时间段重叠的未完成计划算冲突（没写结束时间按 1 小时算），程序判断，不靠 AI。确认卡片里标红，并给出"改到 xx:xx"（往后找第一个空档）；列表里标"冲突"。
- **「接下来」视图**（打开就是它）：未来两周说定的计划和等待，按天列出；待定的折在最下面。点月历某天或"当天"看那一天的全部。
- **个人词库，纠正同音字**（每个账号一份，账号 → 我的词库）：语音常把人名、地名听成同音字（陈洁 → 陈杰）。词库每次都和最近的条目一起发给 AI 对照：
  - **纠错对照**（陈杰 → 陈洁）照着改；**常用词**听起来像的优先写成它；**是真名，别改**的照原样。
  - 词库自己长：导入的聊天和纪要、打字记的内容里的人名地名项目名自动加进来（语音的不收，可能本身就是错字）；在确认卡片里把 AI 写的名字改掉（只差几个等长的汉字），自动记成纠错对照；说"记住，陈洁是洁白的洁"直接记下；词库页面里也能手动加、删，或者点一下"从以前打字、导入的记录里找常用词"。
  - 按词库改过的，处理过程里会显示「陈杰」→「陈洁」，旁边有"不对，就是「陈杰」"：点了改回原样，并记成"是真名"，以后不再改。
- **助手**（日历下方，网页里提醒，不推送）：时间冲突、两小时内开始的、等别人的事到日子了、三天内还没定的、前 7 天过期的；晚上 8 点后提醒看今天的小结（做成几件、还有几件没做完，可以直接挪到明天）；周日提醒总结这一周；周一先在后台把上周的周报写好，再提醒"上周的周报写好了"，点开就是。总结在服务端按"用到的条目有没有变"缓存，没变就不再花 AI 额度。每条有按钮直接处理，点"算了"当天不再提。
- 没配 AI 时用本地规则解析（今天/明天/后天/周几/下周几、几点几分、上午下午），只能新增。
- 计划可以打勾完成；点条目看原话、删除。月历左右滑动翻月。
- **按用户登录**：开放注册，用户名 + 密码。每个人的日程、对话记录各自分开，同一账号在手机和电脑上看到同一份；回到页面、每分钟自动刷新。浏览器只缓存上次的内容（按账号分开，退出登录时清掉）。右上角人像按钮看当前账号、退出登录。
  - 没登录时除了 `/api/status`，接口一律返回 401：语音识别和 AI 也只给登录的人用。
  - 密码用 scrypt 加盐哈希存；登录后发一个随机令牌放在 HttpOnly cookie 里（60 天），服务端只存令牌的哈希。经过 Caddy（HTTPS）时 cookie 带 Secure。
  - 防滥用：同一 IP 15 分钟内输错 10 次密码就先锁 15 分钟，1 小时内最多注册 5 个；总共最多 1000 个用户，每人最多 10000 条。
  - 加账号功能之前的日程（`data/items.json`、`data/turns.json`）没有主人，不会迁移给任何人，也不再显示；文件还留在卷里。
- 数据都在服务器的 `/app/data`（Docker 卷 `dayplan_data`）：`users.json` 账号，`sessions.json` 登录状态，`u/<用户 id>/items.json`、`turns.json` 每人的日程和对话记录。

语音做法移植自 `~/Documents/AI/Claude/DayMate`（`apps/web/src/voice/recorder.ts`、`useHoldToTalk.tsx`、`apps/server/src/asr/baidu.ts`、`modules/assistant/prompt.ts`）。

## 结构

```
浏览器 ──HTTPS:3501──▶ caddy:3500（加密、证书）──HTTP:3000──▶ app（页面 + 日程存储 + 语音/AI 接口）
```

浏览器只在 HTTPS（或 localhost）下给麦克风，所以前面放一个 Caddy。Caddy 是一个 Web 服务器，这里只当"门卫"：申请证书、负责加密，再把请求原样转给 app。配置在 `Caddyfile`。

| 文件 | 作用 |
|---|---|
| `server.mjs` | 后端：静态页面、日程增删改、百度语音和 AI 代理（零依赖） |
| `auth.mjs` | 账号：注册、登录、退出、登录状态 |
| `ai.mjs` | 和模型打交道：提示词、挑哪些现有条目发给模型、把模型的操作转成真实 id、写总结 |
| `config.mjs` | 读 `.env` |
| `eval.mjs`、`eval/cases.jsonl` | 评测：改提示词、换模型前跑一遍，见下面"评测" |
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

**备份**（账号和所有人的日程都在 data 目录里）：

```bash
docker compose cp app:/app/data ./data-$(date +%F)
```

**解析记录**：每次 AI 解析的用户 id、原话、发给模型的条目、模型的输出，以及你最后怎么处理的（直接执行 / 确认 / 改过再保存 / 取消 / 撤销），追加在 `/app/data/parse-log.jsonl`，超过 20MB 就不再记。里面有你说过的原话；不想留，`.env` 里设 `PARSE_LOG=off`。拿到本机跑评测：

```bash
docker compose cp app:/app/data/parse-log.jsonl ./data/parse-log.jsonl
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

## 评测

改提示词（`ai.mjs`）或换模型之前，先跑一遍，看有没有把原来对的弄错：

```bash
node eval.mjs                          # 手写用例 + 解析记录里的真实用例
node eval.mjs --only=seed              # 只跑 eval/cases.jsonl 里手写的
node eval.mjs --only=log --limit=30    # 只跑解析记录里最近 30 条
AI_MODEL_PARSE=别的模型 node eval.mjs    # 换模型对比
```

- 解析记录里你**改过再保存**的最有价值：模型当时就错在那里，你保存的就是正确答案。确认原样保存的、直接执行没撤销的当回归用例；撤销、取消的不知道正确答案，跳过。
- 日期、时间、类型、改的是哪条必须一致才算通过；标题措辞不同只提示，不算错。
- 手写用例一行一个 JSON，`today` 固定，日期不会随运行那天变；`titleHas` 可以要求标题里必须有某些字（测同音字纠正），`noteHas` 要求备注里必须有某些字（测会议纪要有没有写进关键结论）。
- 个人词库：`input.vocab` 带上词库，`remember` 检查说"记住"有没有记对，`termsHas` 检查打字导入时抽出的词。
- `summary` 检查"要总结"判断得对不对：时间范围、写法（给自己看 / 日报周报）、主题；写 `null` 表示不该当成总结（"帮我看看这周忙不忙""周五前交周报"）。格式见 `eval.mjs` 开头的注释。
