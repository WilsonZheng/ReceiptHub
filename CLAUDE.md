# CLAUDE.md — ReceiptHub

自用 invoice/receipt 管理 PWA。React 19 + TS strict + Tailwind v4 + Dexie，托管 GitHub Pages，数据存私有仓库，AI 提取走 Wilson 自己的 AI 网关（ChatGPT 订阅），经 Vercel 小代理 `ai-proxy/` 转发，设备不用任何设置；Gemini 是可选的自动备用。**$0/月**，唯一的服务端就是这个代理。

## 命令

```bash
npm run dev              # 本地开发
./scripts/verify.sh      # ★ 一键验证门（prettier→tsc→vitest→build→playwright，与 CI 一致，须见 ALL GREEN）
npm run build            # tsc --noEmit && vite build（CI 同款）
npx vitest run           # 单元测试（node 环境，fake-indexeddb）
npx playwright test      # e2e（自动起 preview 服务器，需先 build 产出 dist/）
npx prettier --write src e2e
npm run eval:ai          # 真实票据验证 AI 识别（打线上网关，不进 CI）：RH_PAT（数据仓库 token，走线上代理，和 App 一样）或 RH_GATEWAY_TOKEN（直连网关）放 env 或 .env.local，票据读 ../ReceiptHub-data；EVAL_SAMPLE=20 抽样，EVAL_PROVIDER=gemini EVAL_KEY=… 对比 Gemini
(cd ai-proxy && pnpm dlx vercel@latest deploy --prod)   # 部署 AI 代理（Vercel 项目 receipthub-ai，不随 git push 部署）
```

## AI 协作基础设施

- **`AGENTS.md`**：跨工具 agent 入口（硬规则摘要），`.github/copilot-instructions.md` 同向指引——两者都指回本文件为深度知识库；规则有变三处同步
- **`scripts/verify.sh`**：唯一验证门，提交前必须 ALL GREEN
- **PR 模板**强制贴 verify 输出；**Issue 表单**带验收标准字段（AI 可直接领取实现）
- **Dependabot** 周更 npm（minor/patch 合组）+ 月更 Actions，CI 守门
- **`public/llms.txt`**：线上站点的 AI 可读索引（llmstxt.org）

**验证纪律（有过翻车教训）：**

- 永远用**退出码**判断成败：`cmd > /dev/null 2>&1; echo $?`。曾经把 `tsc` 输出管道给 `tail -1` 看尾行，真实的类型错误被吞掉、坏代码推上 CI 才被抓住。
- Playwright 的 webServer 是 `npm run preview`，**依赖 dist/ 已存在**——本地碰巧有旧 dist 会假绿。改动后先 `npx vite build` 再跑 e2e（CI 已按此排序）。
- 提交前完整序列：`tsc` → `vitest` → `vite build` → `playwright` → `prettier --write`，全绿才 push。

## 部署

- push `main` → `.github/workflows/deploy.yml` → GitHub Pages：https://wilsonzheng.github.io/ReceiptHub/
- **部署成功不代表 CI 是绿的**：两个 workflow 互不依赖。2026-11-04 起 `ubuntu-latest` 变成 26.04，Playwright 1.60 在上面装不了浏览器，CI 的 e2e 悄悄停了三周没人发现（部署照常成功）。现在 CI 固定 `ubuntu-24.04`；推送后两个 workflow 都要看：`curl -s https://api.github.com/repos/WilsonZheng/ReceiptHub/actions/runs?per_page=4`（公开仓库匿名可读）。
- 验证上线：轮询首页 HTML 里 `index-*.js` 的指纹变化（比查 Actions 状态更真实）。
- **AI 代理 `ai-proxy/` 单独部署**：Wilson 个人 Vercel 账号（wilsonzhengnz）下的项目 `receipthub-ai`，地址 `https://receipthub-ai.vercel.app/api/ai`，只用 CLI 部署（见「命令」），push 不会部署它。环境变量 `RH_GATEWAY_TOKEN`（sensitive，值来自服务器 `~/.config/codex-gateway/apps/receipthub.token`，用 ssh 管道 `vercel env add` 写入，从不打印）；`RH_GATEWAY_URL` 可选（网关搬家时设）。`maxDuration` 140 秒。
- **GITHUB_TOKEN 无法创建 Pages 站点**（创建需 admin 权限，`pages: write` 只能管部署）。站点已手动启用过一次；新仓库需在 Settings → Pages 选 GitHub Actions 源。
- 本机 git 走个人 SSH 别名 `git@github.com-personal:`（~/.ssh/config）；`~/.gitconfig` 的 includeIf 使 sandbox 下自动用个人邮箱。**本机 gh CLI 登录的是公司账号，不能用于 WilsonZheng 名下的 API 写操作**——需要 API 时只能让用户操作或用匿名只读。

## 架构与数据

```
UI 只读写 IndexedDB（Dexie 4 表：receipts/photos/outbox/kv）
  └─ outbox 后台推送 → GitHub Contents API（PAT）→ WilsonZheng/ReceiptHub-data（私有）
       personal|company/YYYY-MM.json（月度元数据） + photos/<rid>/<pid>.webp|pdf（不可变）
  └─ 拉取按月文件 SHA 增量
```

- **推送后必须把月份文件内容并进本地再记 SHA**（`absorbMonth`）：只记 SHA 不并内容，下次拉取会以为没变而跳过，别的设备写进同月的记录永远下不来（审计发现的严重 bug）。一条 outbox 操作失败不拖住别的（只有照片没传上去的那张先不写月份记录），推送失败照样拉取。
- 别的设备拍的照片：详情页打开时按需从云端下载（`downloadPhoto`，raw 媒体类型），下载失败显示重试。
- **同步正确性三件套**：Contents API 的 SHA 即乐观锁（冲突→重 GET→合并→重试）；记录级 LWW（`updatedAt`）；**软删除墓碑**（`deleted: true`，防多设备复活）。
- **改日期跨月**：`updateReceipt` 额外排一个 `dropFromMonth` outbox 操作，在新月份写好后从旧月份文件删掉这条（只删比本地旧的那份）。以前没有这一步，旧月份会留下旧副本——设备上 LWW 不会算重，但直接读数据仓库算账会算重。
- 墓碑的代价：任何计数/统计/搜索都必须过滤 `!r.deleted`——曾因裸 `count()` 出过"删了还显示 1 张"的 bug。
- **原始票据可以暂缺**：`photos: []` 就是「缺票据」（会计代记、暂时找不到票的开支），用 `hasOriginal()` 判断。拍照页没照片也能存；列表顶部显示缺票据的支出笔数和合计、可只看这些，每行标「缺票据」；详情页可事后补照片/PDF（`attachFiles`）；CSV 有 `Original receipt` 列（Attached/Missing）给会计核对。会计代记的开支备注以「会计代记」开头。
- `Receipt.kind?: 'income'|'expense'`，缺省视为 expense（`kindOf()` 读取，兼容旧数据）。
- **分类存储恒为英文规范名**，中文只在显示层翻译（`lib/categories.ts`）——换语言数据不乱、CSV 对会计稳定。字典里除默认分类外还收了记账常用分类（Insurance 保险、Tools 工具、Repairs 维修、Vehicle Maintenance 车辆维护…）；`canonicalCategoryName` 把中文名和同义词（保险、车维护、电话费…）归到英文 key，添加分类、读旧配置、显示旧数据都走它。字典外的自建分类原样显示，可在设置里补译名。记录里用到、本机列表没有的分类在同步后自动补进列表（`adoptUsedCategories`，每个只收一次，用户删掉的不再回来）。
- **存完立刻推送**：outbox 条数增加时 0.5 秒后同步，切回 App 时拉取，切到后台时还有没推完的再推一次；同步进行中又有新改动就紧接着再跑一轮。以前只靠每分钟的定时器，存完一分钟内锁屏的话 iOS 挂起页面，实际记录里拍完 5–6 小时才上传。切到后台套用新版本时，正在同步就先不刷新（`isSyncing`）。
- 草稿（`lib/draft.ts`）是模块级内存单例：切 Tab 不丢（含照片 blob），刻意不持久化（blob 进不了 localStorage，半截草稿更糟）。

## 认证（用户明确拍板，勿改）

- **PAT 即密码**：锁屏只有一个"密码"框，填入的是 fine-grained PAT（仅授权 ReceiptHub-data 的 Contents R/W），明文存 localStorage。
- 用户先后**否决**了 OAuth+Worker 方案和密码加密 vault 方案——要简单。风险已知悉接受（设备锁屏即边界）。
- 锁屏 UI **禁止出现** GitHub/PAT/token/仓库名字样（防机制泄露），e2e 有断言守护。
- **解锁前先验证**：`GithubClient.canAccess()` 打一次 `GET /repos/<数据仓库>`，401/404 当场提示「密码不对」不放行；断网、403（限流也是 403）或 5xx 照样放行（本地优先）。同步中途凭证失效时顶部红条带「重新输入密码」，直接回锁屏——本机票据和 outbox 都留着。设置里的「清除凭证并锁定」要就地确认，有没传完的改动会写出条数。
- 自动安全扫描会对明文 PAT 报 HIGH——这是有意的已记录决策，不要"修复"。
- **这个 PAT 也是 AI 识别的身份**（2026-12-05 Wilson 要求「一更新 App 就自动用网关，不需要再设置」）：浏览器把它作为 `Authorization: Bearer` 发给 `ai-proxy`，代理打 `GET /repos/WilsonZheng/ReceiptHub-data`，必须是这个私有仓库且 `permissions.push` 为真才放行（同一个 token 10 分钟内只查一次 GitHub，错的缓存 1 分钟），否则 401。网关 app token 只在 Vercel 环境变量里，**绝不能**进仓库、构建产物、localStorage 或任何公开页面（它背后是 Wilson 的 ChatGPT 订阅，泄露会被人刷光额度）。App 不解锁就用不了，所以每台在用的设备都有这个身份，没有"一次性输入"的情况。

## NZ 业务规则

- **GST 从含税价反推是 `total × 3/23`**，不是 ×0.15。四舍五入到分。个人空间恒为 0。
- GST 申报视角：销项（收入的 GST）− 进项（支出的 GST）= 应缴净额。统计页 GST 抵扣卡**跟随所选期间**；导出页同一算法。
- **期间模型**（`lib/periods.ts`）：月度/GST 期/财年/年度统一为"长 L 个月、在某月结束"，翻页 = 平移 k×L。财年 = 4/1–3/31；GST 期由税务页「你的情况」里的申报频率决定（`rh.gst.freq`：每月 / 每两月单数月结束 / 每两月双数月结束 / 每半年 3、9 月结束〔默认，年销售额 < $500,000 才可选〕）。NZ **没有一年一次的 GST 申报**，最长每半年；"一年一次"的是所得税。
- **IRD 截止日**：GST 期末次月 28 日，例外 3 月结束 → 5/7、11 月结束 → 次年 1/15；所得税（IR3/IR4，无税务代理）财年后 7/7。
- **myIR 申报栏位**（`lib/gst.ts`）：第 8/12 栏按 IRD 算法用**栏位总额 × 3/23**，不是逐张 GST 求和（会差几分）。无 GST 的收入 = 零税率（第 6 栏）；`Interest` 收入免税不计入；无 GST 的支出不进第 11 栏。不含调整项（第 9、13 栏）。
- **税务页**（`TaxScreen`，不用 AI，全是规则）：`lib/taxCalendar.ts` 按"你的情况"（`rh.tax.profile`：税务代理、预缴税、PAYE、Companies Office 年度申报月份）生成截止日——GST、所得税 IR4/IR3（无代理 7/7，有代理次年 3/31）、年终税（2/7 或 4/7）、预缴税（标准法 8/28、1/15、5/7；每半年报 GST 的只有 10/28、5/7）、PAYE（次月 20 日）、年度申报（申报月月底）。已完成存 `rh.tax.done`，核对过的票据提醒存 `rh.tax.ack`；`lib/taxState.ts` 带订阅，导航角标（逾期或 14 天内）和每页顶部横幅（逾期或 7 天内）同步刷新。App 关着时的提醒靠导出 `.ics` 进手机日历（提前 7 天和前一天 9 点）。指南文案在 `lib/taxGuides.ts`（`{ en, zh }` 成对），规则改动要和 `taxCalendar.ts` 一起改。
- **混合票据的第 11 栏**：`gstCents` 不等于 3/23 推算值（且大于 0）时，只把含 GST 的部分 `gstCents × 23/3` 算进第 11 栏，不是整张总额。
- 金额一律整数分（`totalCents`），显示层才格式化。
- **时区**：NZ=UTC+12，`toISOString().slice(0,10)` 每天上午给出昨天的日期——**严禁**。一律用 `lib/dates.ts` 的 `localToday()`。

## iOS PWA 踩坑实录（最贵的知识）

1. **底部视口不可信**（debug 了 5 轮的结论）：standalone 模式下 dvh、innerHeight、fixed inset、calc 补偿全都修不干净底部错位（Safari 内正常，仅 add-to-home-screen 异常）。**最终解法是产品级的：导航放顶部，底部只放可滚动内容。** 任何 iOS PWA 都别把关键 UI 锚在底部。
2. 输入框字号 <16px → iOS 聚焦时强制放大整页且不回弹。`.field` 必须 ≥16px。
3. 安全区：`viewport-fit=cover` 与 `env(safe-area-inset-*)` 必须配套；顶部 padding 挂在 `.app-shell` 上。
4. **原生 `<input type="date">` 的语言跟随 iOS 系统**，页面 lang 管不了——所以自绘了 `DateField`（底部抽屉日历，`lib/calendar.ts` 纯函数网格）。
5. PWA 更新：`registerType: 'prompt'`（autoUpdate 会在用户填表时突然 reload），逻辑在 `ui/useAppUpdate.ts`：**没有未保存内容**（拍照草稿 `isDraftDirty`、详情编辑中 `lib/busy.ts`）时，冷启动 5 秒内发现新版直接淡出套用、切到后台时套用；否则显示横幅，点一下淡出刷新（有草稿先 confirm）。当前 Tab/空间存 sessionStorage（`rh.ui`），刷新后回到原页面；刷新后顶部提示"已更新 · 版本"（`rh.version` 比对）。版本号 = 构建日期 + 提交短哈希（`vite.config.ts` 的 `define`，CI 用 `GITHUB_SHA`），设置页「关于」可手动检查更新。e2e 里 `serviceWorkers: 'block'`，真实更新流程要另起 preview 手测（先 build A、打开、再 build B、点检查更新）。
6. **不闪白**：`index.html` 首帧内联脚本按 `rh.theme` 设 `data-theme` 和 `<html>` 底色（`lib/theme.ts` 切换时同步）；冷启动画面 `apple-touch-startup-image` 只有像素尺寸与设备完全一致才生效，目前覆盖 440×956@3（6.9 英寸 Pro Max，16/17/18 Pro Max 都是这个尺寸，18 Pro Max 官方 2868×1320）和 402×874@3（6.3 英寸 Pro），深浅各一张，`node scripts/gen-icons.mjs` 生成。
7. 详情页支持**左边缘右滑返回**（起手 ≤28px、拖过 90px）：大屏 iPhone 单手够不到左上角返回键。拖动距离存在 ref 里，不能读 state（快速甩动时事件比渲染快）。
8. iOS 没有系统级下拉刷新（App.tsx 自实现，touch 事件 + 阻尼）；橡皮筋用 `overscroll-behavior` 锁。
9. Google Drive 上传无需任何代码：iOS 文件选择器的「浏览」= 系统 Files App，Drive/Dropbox 是其官方接入方。不要去接 Google Picker API。
10. **`backdrop-filter` 双重陷阱**：它让元素变成原子层叠上下文（内部 z-index 出不去，菜单会被后续内容盖住）且成为 `fixed` 后代的包含块（全屏遮罩缩成自身大小）。规则：毛玻璃只放在纯视觉壳上，绝对/固定定位的弹层（菜单、遮罩）必须挂在**无滤镜的外层**（见 TopNav 结构）。

## AI 提取（网关经代理 / Gemini 备用）

- **没有提供商开关**：先走网关（经 `ai-proxy`，用本机的 PAT 登录）；网关因为任何原因失败、且存了 Gemini key（localStorage `rh.gemini`，设置 → AI 识别 → 备用：Gemini）时，同一批文件自动改用 Gemini，顶部提示「网关没成功，已改用 Gemini 识别」。两边都失败时显示网关的错误，Gemini 的原因接在 detail 后面（`Gemini backup: …`）。没存 Gemini key 时，限流/服务不可用的报错后面提示可以存一个。旧版留在设备上的 `rh.ai.provider` / `rh.gateway`（手贴的网关 token）/ `rh.mistral` 在启动时删除（`removeLegacyAiSettings`）。
- Mistral 已于 2026-12-05 整个移除（账号订阅 2026-11-28 已失效，返回 402）。
- **网关**：Wilson 自己的 OpenAI 兼容网关（repo `codex-gateway-lab`，背后是 ChatGPT 订阅上的 `codex app-server`）。浏览器 `POST AI_PROXY_URL`（默认 `https://receipthub-ai.vercel.app/api/ai`，构建时可用 `VITE_AI_PROXY_URL` 覆盖），代理原样转发 OpenAI 请求体到 `{RH_GATEWAY_URL}/chat/completions`（强制 `stream: false`，拒绝 `luna` 模型），把状态码、响应体和 `Retry-After` 原样带回。代理不带 `Origin` 调网关（服务端调用，网关跳过 CORS 检查）；代理自己的 CORS 只放行 `https://wilsonzheng.github.io` 和 `http://localhost:*`。网关对代理回 401/403（app token 被拒）时代理改报 502，不能让 App 以为是设备没登录。代理的错误也是 OpenAI 形状（`error.message` / `error.code`，例如 `device_not_verified`）。
  - 请求：`messages[0]` 是 system（plain 模式下它就是全部指令，即 `buildPrompt`），`messages[1]` 是 user：一段文字 + 每张图一个 `image_url` data URL；`response_format: json_schema` + `strict: true`（`STRICT_RESPONSE_SCHEMA`）；模型钉死 `GATEWAY_MODEL`（默认 `gpt-6.1-terra`：同一批 12 张真实票据上和网关推荐的 `gpt-6.2-sol` 一样准，但延迟中位数 4.5 秒对 7.4 秒、最慢 5.8 秒对 11.4 秒；构建时可用 `VITE_AI_GATEWAY_MODEL` 换），`reasoning_effort: low`。
  - **网关只收图片**：PDF 在浏览器里用 pdf.js（`lib/pdfRaster.ts`，懒加载，不进主包）按长边 1600px 渲染成 JPEG，最多占满 4 张的名额；数字 PDF 的文字层一并放进 user 文字里，金额和发票号能逐字对上。pdf.js 的 worker 是 `.mjs`，`vite.config.ts` 的 `globPatterns` 特意收了 `mjs`，否则新版部署后旧页面拿不到旧 worker。
  - 超时和重试按提供商分（`RequestPolicy`）：真实票据 p50 约 6 秒、p95 约 11 秒，但上游偶尔要等 40 多秒才出第一个字；网关自己 120 秒回 504，客户端等 125 秒（比网关长，用户看到的是网关原话）、最多 2 次；按钮过了 5 秒显示已等待秒数；**504 和客户端超时不重试**（重来只会让人干等几分钟）；429 的 `Retry-After` 超过 10 秒（日额度用完）直接报，不等。请求体超过 4.4 MB 在客户端拒绝（Vercel 函数请求体上限 4.5 MB，比网关的 10 MB 小；照片是长边 1600px 的 WebP，4 张通常 1–3 MB）。
  - 502/503/504 和超时归「服务不可用」（`unavailable`），提示过一分钟再试；以前一律说成「网络仍然失败」。网关的 429 用单独文案（没有「控制台额度」可查）：**网关背后是 ChatGPT 订阅，所有 app 共用一份订阅用量**——2026-12-05 验证时三个 App 一起跑全量验证把订阅打满，之后所有调用 429 `You've hit your usage limit … try again at 5:04 PM`（这个时间是服务器 UTC，不是 NZ 时间），约 2.5 小时才恢复。验证要抽样（`EVAL_SAMPLE`），别反复跑全量。
  - **上下文提示**（`lib/aiHints.ts`）：票面本身说不清哪家是你自己的公司——第一轮实测 7 张自己开给客户的销售发票全被当成支出。现在 prompt 里带三样：你自己的名字（`rh.ai.own`，保存 AI 识别结果时学：支出的 Bill To、收入的开票方，且保存的商家必须还是 AI 读出的那一方）、开过票的客户（本空间收入记录的商家）、已在用的商家写法（本空间支出记录）。合并后收支判断 100%。商家写法提示只许套用票面上确实出现的同一家，**不许换成名字相近的另一家或客户**（试过「母公司/分店也算」，结果把一家设计公司套成了客户名）。
  - **分类是枚举**：strict schema 的 `category` 是本空间支出+收入列表的 enum，真没有合适的才填 `newCategory`（Gemini 仍是单字段）。以前列表里有 `Meals & Entertainment`，模型照样造出 `Dining`。
  - **日期不在未来**：prompt 带今天日期；归一化时晚于今天的日期先退一年，仍晚于今天就不填（实测一张发票把开票年份印成了下一年，到期日才是对的）。
  - 金额：账单和刷卡小票同框时取刷卡金额（含刷卡附加费），但**拆成礼品卡加刷卡等多笔付款的仍取整单总额**——只写前一半时模型把一张礼品卡加刷卡的单子记成了刷卡那一笔。
  - `onMeta` 回调报告每次识别的耗时、重试次数和 token 用量（`usage`），给验证脚本用。
  - **验证脚本**（`scripts/gateway-eval.*`、`npm run eval:ai` 和 `npm run eval:ai:ui`）：Playwright 起 Vite dev server，在 Chromium 里直接 `import` App 自己的 `lib/extract.ts`，所以 PDF 走真实 pdf.js、请求来自 CORS 允许的 localhost。以数据仓库里已确认的记录为标准答案，打印各字段准确率、延迟 p50/p95、平均 token；逐张明细（含个人数据）写到系统临时目录，不进仓库。提示按「除这张以外的全部记录」构建（不泄题），另算「App 按历史纠正后用户实际看到的」商家和分类准确率；`EVAL_OWN_NAMES` 模拟设备已学到的名字。限速每分钟 18 次（app token 上限 20）。目标由 `scripts/eval-ai-target.ts` 决定：有 `RH_PAT` 走线上代理，否则用 `RH_GATEWAY_TOKEN` 直连网关。`eval:ai:ui` 在手机视口里跑完整拍照页（GitHub 同步 mock、网关真调）：存第一张后检查学到了自己的名字，第二张销售发票在没有其他历史的设备上要判成收入，没有 `RH_PAT` 时把 `**/api/ai` 改道直连网关；最后用错误的设备 token 打一次线上代理，看「AI 无法确认这台设备」的提示（代理在网关之前就拒绝，不耗网关额度，也不会触发网关的封 IP）。Playwright 的 webServer 默认在配置文件所在目录启动，配置里必须写 `cwd: '..'`，否则 Vite 根目录不对、模块全 404。
- **Gemini（自动备用）**：`gemini-2.5-flash`，图片/PDF 走 `inline_data`，多页合并进一个请求；请求体超过约 18.5MB 在客户端拒绝。浏览器 CORS 已实测支持。
- **日期日在前**：模型偶尔把 `05/10/2026` 读成美式 5 月 10 日。schema 额外要 `dateText`（票面原文），`parsePrintedDate` 在客户端按 NZ 日在前重新解析（`YYYY/MM/DD` 年在前除外），优先于模型给的 `date`；原文带月份单词或解析出不存在的日期（海外单据 `05/13/2026`）时才退回模型的 `date`。prompt 里也写明了日在前。
- **收入发票记客户**：schema 另要 `billTo`，`kind: income` 时商家记 `billTo`（以前 7 张销售发票的商家全是自己公司 Fastbolt，看不出是哪个客户付的）。`issuer`/`billTo` 都留在 `Extraction` 里，拍照页手动切换收支时商家名跟着换。
- **票面 GST**：schema 另要 `gst`。比 3/23 少 2 分以上才用票面值（`gstCents`）：卖方没注册 GST、政府罚款（给 0），混合票据（买车发票里注册费不含 GST）给票面数；差几分是四舍五入照常自动；比 3/23 还多是读错了，丢弃。详情页编辑保留这个值（`gstOverride`），改金额才回到 3/23。
- **按历史纠正**（`lib/merchants.ts`）：AI 读出的商家以前记过（忽略大小写、空格、标点）就沿用当时的写法；同一空间同一收支里这家商家上次用的分类优先于 AI 猜的分类；手填商家失焦时也会带出上次的分类。
- **已申报的 GST 期是既定事实**：税务页把某期 GST 标了「已完成」，就当它已经报掉。拍照页日期落在已报期（公司空间）时提示，并可一键「改记到」下一个未申报期的第一天、原始日期写进备注（`nextOpenGstPeriod`，和会计代记开支同一做法）；详情页编辑已报期的票据时提示改金额/GST/日期会和已报的对不上。数据仓库里已报期的数字不要再改（Tesla 发票票面 GST 比已报的少 $72.66，用户决定按已报的记）。
- prompt 把字典里的双语分类名**按收支分开**列给 AI 作为"现有列表都不合适时"的首选新分类（挑中的自动有中文），并写明维修服务是 Repairs 不是 Equipment、付出去的设计/咨询/律师服务是 Professional Fees、政府规费/公司年审是 Government Fees（用户手动建过中文分类「政府」，现在是 Government Fees 的别名）。**收入专用分类**（`isIncomeOnlyCategory`：Sales、Services、Interest、Salary、Refunds、Dividends、Grants）不会落到支出上：AI 给支出返回这类分类直接丢弃，配置读出时从支出列表里清掉，同步收分类时也跳过（以前 AI 三次把付给会计、维修工、设计公司的钱记成 Services，又被收进支出列表，越错越多）。
- items 清洗（`joinItemLines`）：模型把一行拆成 `["LG M/WAVE", "×1"]` 或 `["SPARK PLUG", "130940", "1 @ $12.69"]` 时，数量并回上一项、纯数字编号丢掉；只有交易类型的 EFTPOS 小票（`Purchase ×1`）没有明细；note 里的换行压成空格，prompt 要求 note 不写 GST 号。
- 两条路径共享结构化校验：日期正则（并校验是真实存在的日历日期）、金额限幅、分类大小写归并或限长提名、items/note 截断；数字字符串金额也可容错解析。
- 429、408/425、5xx 和浏览器网络故障最多重试 3 次并尊重 `Retry-After`（最长等 10 秒）。错误分为 key / 订阅 / 限流 / 网络 / 文件请求 / 空识别 / 解析；**402 或响应体提到 subscription/billing 一律归「订阅」，但 429 先归限流**（网关订阅限额的原话也带 subscription 一词，曾被误报成「请重新激活计划」）（2026-11-28 线上：一家旧提供商订阅失效返回 402 `You need a subscription to access this API.`，以前落进兜底显示成「网络仍然失败」，误导用户去查网络）；**2xx 无内容不许再静默返回 `{}`**，错误响应也必须把服务端原话带进 `ExtractError.detail` 并显示出来。

## 前端约定

- **所有颜色/字体走 `src/theme/tokens.css` 的 CSS 变量**，组件禁止硬编码——视觉方向（当前 Midnight Ledger 深色 + iOS 分组浅色）整体可换。
- 动效统一 iOS 缓动 `cubic-bezier(.32,.72,0,1)`；按压 `:active scale(.96)`；尊重 `prefers-reduced-motion`。
- 次级动作一律 `.btn-secondary`（链接样文字在移动端突兀）。
- `.field` 定义在 `@layer` 之外，Tailwind v4 里无层样式优先于工具类——给输入框加 `pl-*`/`pr-*` 无效，内边距只能内联 `style`（`.btn-*`/`.panel` 在 components 层，工具类可覆盖）。
- i18n（`lib/i18n.ts`）：中英字典用 `Record<MsgKey, string>` 做**编译期完整性校验**——漏译直接编译失败。`html lang` 随语言切换（驱动原生控件）。
- 导航语义：空间（公司/个人）只由右上角全局开关控制；列表内的筛选是收支维度——**同一维度只在一个地方控制**。
- 收入显示 `+` 绿色，支出 `-` 默认色。
- 搜索（minisearch）索引：商家/items/备注/分类（**中英双语**）/日期/总额/GST。分词搜索只认整词和词头，中文没有空格（「奥克兰五金超市」搜「超市」搜不到），所以 `searchReceipts` 再补一遍原文包含匹配。
- **全屏弹层一律 `createPortal` 到 `document.body`**（`PhotoViewer`、`DateField` 抽屉、`ImageCropper`）：留在 `<main>` 里会被顶部导航压住——看照片时右上角的 ✕ 曾经点不到。弹层根节点要 `stopPropagation` 掉 touchstart/touchmove，否则在弹层上往下拖会触发外层的下拉刷新。
- 一句话的操作反馈用 `lib/toast.ts` 的 `showToast`（顶部，2.6 秒自动消失）。文案**不要带商家名**：e2e 大量用 `getByText(商家名)`，toast 里再出现一次就是 strict mode 冲突。
- 录入时的重复提醒：`findDuplicate`（同空间、同收支、同一天、同金额、同商家）只提醒不拦截；报税前的重复检查仍在税务页。
- 导航：再点一下当前 Tab 回到顶部，票据页同时关掉打开的详情（编辑中 `isBusy()` 时不打断）。统计页的商家行可点，带着商家名跳到票据页搜索（`receiptsQuery`，从导航切走就清掉）。多个搜索词是 AND（越搜越少）。
- 详情页每个附件下面有「移除这个附件」（`detachPhoto`）：只去掉记录里的引用和本机文件，数据仓库里已上传的照片文件不删（照片不可变，没有记录引用就不会再被读到）。
- 详情页编辑有未保存改动时，返回/右滑/Esc 先 `confirm`；税务横幅点了关闭当天不再出现（`rh.tax.bannerDismissed` = 日期 + 事项 id）。

## e2e 约定（Playwright）

- mock GitHub API 用 `page.route` 内存 Map（见 `mockGithub`）；mock AI 代理（`**/api/ai`）和 Gemini 同理。`beforeEach` 先把这两个都 abort，测试没 mock 就点 AI 识别会失败，而不是打到真服务。PDF 的 e2e 用 `tinyPdf()` 现场生成一页 PDF，走真实的 pdf.js 渲染。
- `getByRole` 的 `name` 默认**子串+大小写不敏感**；`exact: true` 则**大小写敏感**（曾因 'all'≠'All' 翻车）。Tab 按钮可访问名含 emoji 前缀（"📷 拍照"），中文断言时注意 strict mode 多元素冲突。
- 锁屏解锁 helper 直接填 PAT；测试值 `github_pat_test`。
- **用 WebKit 模拟 iPhone 时要用 `webkit.launchPersistentContext`**：默认的 `newContext` 相当于 Safari 无痕模式，IndexedDB 存不了 Blob（`UnknownError: Error preparing Blob/File data to be stored in object store`），照片保存/云端照片下载都会失败，看起来像 App 的 bug，其实不是。

## 文档

- 设计 spec：`docs/superpowers/specs/2026-06-07-receipthub-design.md`（含已实现后的演进，以本文件和 git history 为准）
- 实施计划（历史）：`docs/superpowers/plans/2026-06-07-receipthub.md`
- 一键重建远程：`scripts/bootstrap-remote.sh`；图标再生成：`node scripts/gen-icons.mjs`

## 设计上下文（impeccable）

设计决策的权威来源是根目录两份文件——做任何 UI 改动前先读：

- **`PRODUCT.md`**：战略层（register/用户/目的/品牌人格/反面参照/设计原则/无障碍）。
- **`DESIGN.md`**：视觉层（Google Stitch 格式：token frontmatter + 六段正文）；边车 `.impeccable/design.json` 承载色阶/动效/组件片段，供 impeccable live 面板渲染。

速记（细节以上述文件为准）：

- **Register = product**（工具服务于任务，非营销页）。人格 = **「Calm financial trust」**：可信、清晰、克制；第一要务是**让用户相信数字是对的**。
- **North Star =「Midnight Ledger」**：近纯黑底 + 唯一极光绿 `#00ff66`（仅用于主操作/选中态/正向金额）；金额一律 mono 字体 + 正负号 + 绿/红语义色；**结构靠 1px 发丝边框，不用阴影**；全站只有一处发光（主 CTA）+ 一处毛玻璃（顶部导航）。
- **四条反面参照（明确否决）**：企业记账臃肿（Xero/MYOB）、玩味消费金融（渐变/吉祥物/彩纸）、通用后台模板（Material/Bootstrap 卡片网格）、拟物收据（仿热敏纸/撕边/点阵字）。
- 无障碍目标 **WCAG AA**；收/支不可仅靠颜色区分（保留 `+`/`−` 号）。
- impeccable 已装为项目级 skill（`.claude/skills/impeccable/`）：UI 设计/评审/打磨任务会自动触发，或用 `/impeccable <command>`（critique/polish/shape/harden/typeset/live…）。`.impeccable/` 为其会话工作目录。
