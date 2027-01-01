# vendor/nature-downloader 补丁记录

> **除本文件列出的以外，`vendor/nature-downloader/` 目录与上游 `2.1.0` 一致。**

底座来源：<https://github.com/Flyme886/nature-downloader>（作者 baihe26，`manifest.yaml` 版本 `2.1.0`，MIT 许可，保留 `LICENSE`）。
原目录未做任何修改，所有改动均仅作用于 `vendor/nature-downloader/`。

### 与上游 2.1.0 的目录比对命令（PowerShell，只读）

```powershell
$up = "C:\path\to\upstream\nature-downloader"
$lo = "C:\path\to\LitFetch\vendor\nature-downloader"
$files = (Get-ChildItem $up -Recurse -File | ForEach-Object { $_.FullName.Substring($up.Length + 1) }) +
         (Get-ChildItem $lo -Recurse -File | ForEach-Object { $_.FullName.Substring($lo.Length + 1) }) |
         Sort-Object -Unique
foreach ($f in $files) {
  $a = Join-Path $up $f; $b = Join-Path $lo $f
  if (-not (Test-Path $a)) { "ONLY_LOCAL  $f" }
  elseif (-not (Test-Path $b)) { "ONLY_UPSTREAM  $f" }
  elseif ((Get-FileHash $a).Hash -ne (Get-FileHash $b).Hash) { "MODIFIED  $f" }
}
```

---

## 补丁清单

### 1. 新增 `scripts/lib/webvpn-entry.mjs`
- **新增导出（共 4 个）**：`transformEntryUrl`、`isWebVpnUrl`、`isSchoolLoginUrl`、`decodeWebVpnUrl`（透传自 `../../../../lib/webvpn.mjs`，避免重复实现）。
- **原因**：给 vendor 内部所有外部入口 URL 改写与解码逻辑提供单一入口，按环境变量 `LITFETCH_ACCESS_MODE`（`direct` / `webvpn`）、`LITFETCH_WEBVPN_BASE`、`LITFETCH_WEBVPN_KEY`、`LITFETCH_WEBVPN_IV` 决定是否按网瑞达 wengine 规则改写。

### 2. 新增 `scripts/lib/litfetch-patches.mjs`（第 2 轮补，S5 / G2 / G16）
- **新增导出**：
  - `decodeIfWebVpn(url)`：WebVPN 网址安全解码辅助函数。
  - `isSiLikeUrl(url, text)` / `filterSiLinks(links, currentUrl, limit)`：合并原正文排除正则与 SI 扫描正则，补充 Wiley（`downloadSupplement`、`sup-\d+`、`-sup-\d`）、Elsevier（`mmc\d+`）、Springer / Nature（`/esm/`、`MOESM`）、IOP（`supp\d*\.pdf`）、RSC（`/suppdata/`、`[_/-]esi`）、`_si_\d+` 等格式；支持结合链接文字（Supporting Information、Supplementary、Electronic supplementary material、Source data）判断指向文件的链接（含 MDPI `/s1`），并复用 `wos-supporting-information.mjs` 的 `selectSupportingInformationLinks`。
  - `rankMainPdfCandidates({ citationPdfUrl, links, doi, landingUrl, maxCandidates })`：`citation_pdf_url` 排第一；SI 一律排除；其余候选解码后须含本文 DOI 后缀（或其编码形式，Elsevier ScienceDirect 兼容落地页 PII）；**先过滤后截断**，最多返回 3 个。
  - `ieeeCandidates(decodedUrl, transform)`：解码 WebVPN 网址后识别 IEEE `document/<arnumber>`，生成 `stampPDF/getPDF.jsp` 与 `stamp/stamp.jsp` 候选。
  - `wileyCandidates(doi, decodedUrl, transform)`：解码 WebVPN 网址后识别 `wiley.com`（修 G16），生成 `pdfdirect/<doi>?download=true` 候选。
  - `siExtension(contentDisposition, contentType, url)`：解析 `filename*=`（RFC 5987）、`filename=` 与 URL 路径后缀，安全处理裸 `%` 不抛 `URIError`，并按 MIME / 路径回退扩展名。
  - `purchaseOnlyText(text)`：识别仅限购买 / 租阅的文本，页面含机构已授权提示（如 `You have access`、设置里的学校名称）时返回 `false`。
- **原因**：将正文候选身份核验、SI 识别、出版商特例等补丁抽为纯函数，便于离线单元测试并避免多处正则分叉。

### 3. 修改 `scripts/lib/anti-bot.mjs`
- **修改函数**：`handleVerification(_proxy, _target, wallInfo = {})`
- **改动**：删除全部自动点击按钮、勾选 ScienceDirect robot check / Cloudflare Turnstile / reCAPTCHA、滑块距离识别与鼠标拖动模拟代码。`handleVerification` 改为直接返回 `{ passed: false, attempted: false, ...(wallInfo?.status ? { status: wallInfo.status } : {}) }`。
- **原因**：合规要求，禁止保留任何自动处理验证码或机器人检测的代码路径；遇到验证页时直接返回原有等待用户状态，交由用户在浏览器内手动完成后重试。

### 4. 修改 `scripts/lib/status-codes.mjs`（第 1 轮 + 第 2 轮 S1）
- **新增常量与导出**：
  - `CHALLENGE_DOM_SELECTORS`、`wallSignalsExpr()`：返回只读的 `/eval` JS 表达式，采集 `url`、`title`、`hasCitationMeta`（`meta[name="citation_title"]`）、`hasChallengeDom`（常见验证控件选择器，仅用于识别，无交互）、`hasPasswordInput`（`input[type="password"]`）。
- **修改函数**：`classifyWall(url, title, _bodyHint = "", signals = {})`
  - 先用 `decodeWebVpnUrl` 解码 WebVPN 网址，并结合 `isSchoolLoginUrl` 识别学校 WebVPN / 经 WebVPN 转发的统一身份认证登录页（返回 `carsi_waiting_user`）。
  - `signals.hasCitationMeta` 为真时直接返回 `null`，避免正常文章页误报验证 / 拦截。
  - 去掉 `challenge`、`cloudflare`、`403`、`forbidden` 等裸词及正文片段匹配；验证页 / 拦截页只认标题前缀/整词匹配（`^Just a moment`、`^Attention Required`、`^Are you a robot`、`^Security verification`、`^请完成安全验证`、`^安全验证`、`Access Denied`、`403 Forbidden` 等）、特定 URL 特征（ScienceDirect robot 页、知网 `/verify/home`）或 `signals.hasChallengeDom`。
  - 知网 `/verify/home` 与标题“安全验证”归为 `publisher_verification_waiting_user`，不再误判为登录墙。

### 5. 修改 `scripts/lib/cdp-utils.mjs`（第 2 轮 S2 / G10）
- **改动**：
  - `DEFAULT_PROXY` 由 `http://127.0.0.1:3456` 改为 `http://127.0.0.1:3466`。
  - 新增导出 `getProxyToken()`（优先读环境变量 `LITFETCH_PROXY_TOKEN`，否则读 `<LITFETCH_RUNTIME_DIR>/proxy-token` 或 `<LitFetchRoot>/.runtime/proxy-token`）与 `proxyHeaders(extra)`，在所有 `httpJson` / 代理请求中自动附带 `X-LitFetch-Token` 请求头。
  - `healthCheck` 改为先请求 `GET /` 并严格校验 `service === "litfetch-cdp-proxy" && ok === true`，再带 token 校验 `/targets`。
- **原因**：封堵本机未打补丁原版技能借用 LitFetch 代理（S2），防止误连到非 LitFetch 代理（G10）。

### 6. 修改 `scripts/lib/pdf-utils.mjs`（第 1 轮 + 第 2 轮 S1 / S2）
- **改动**：
  - `fetchToFile`、`fetchAnyToFile` 第一次在文章页内 `fetch()` 失败后，经 `withTopLevelRetry` 新开后台标签页直接打开该链接再同源请求（修 ACS 经 WebVPN 返回 `/wengine-vpn/failed`）。
  - `withTopLevelRetry` 统一改为通过 `wallSignalsExpr()` + `classifyWall(url, title, "", signals)` 等待过渡页最多 30 秒及判断验证/登录墙（不再用单独的正文正则），交接调用 `/front` 时携带 `proxyHeaders()`。

### 7. 修改 `scripts/batch_download.mjs`（第 1 轮 + 第 2 轮 S1 / S2 / S5 / G2 / G16）
- **入口改写**：`wosRecordUrls`、`doiFromRecord`、`downloadDoi`、`downloadSi`、`downloadSiForDoi` 打开外部 URL 前套 `transformEntryUrl`；文件头示例端口更新为 `3466`。
- **API 缺 Key 回退**：`routeDoiDownload` 在出版商 API 返回 `credentials_missing` / `credentials_invalid` 时允许按 `--api-fallback-web-for` 回退到机构浏览器路线。
- **人机验证等待与交接**：
  - 新增 `waitOutInterstitial`（最多等待 30 秒，只读不交互）与 `handOffIfVerification`（停在验证页时保留标签页并调 `/front` 弹到前台，携带 `proxyHeaders()`）；两者及 `downloadDoi`、`downloadSiForDoi` 均改用 `wallSignalsExpr()` 传入 DOM 信号，不再把正文片段传给 `classifyWall`。
- **正文候选筛选与出版商特例**：
  - `downloadDoi` 采集完整候选链接后交由 `litfetch-patches.mjs` 的 `rankMainPdfCandidates`、`ieeeCandidates`、`wileyCandidates` 处理（先过滤 SI 和身份核验再截断，最多 3 个，WebVPN 网址先解码再判断 IEEE / Wiley）。
  - 下载成功结果新增 `pdf_url` 字段，记录实际使用的 PDF 网址（已解码 WebVPN）。
  - 全部候选失败后改调 `purchaseOnlyText` 识别 `library_no_permission`。
- **SI 下载重写**：
  - `downloadSi` 重写为只取真实补充材料文件链接、拒绝 HTML 响应，并在页内 `fetch()` 失败时回退到代理 `POST /download`（`browserDownloadSi`，携带 `proxyHeaders()`）。
  - `scanSiLinks` 采集页面链接与文本后改调 `filterSiLinks`；扩展名推断改调 `litfetch-patches.mjs` 的 `siExtension`。

### 8. 修改 `scripts/lib/cnki.mjs`（第 1 轮 + 第 2 轮 S1）
- **入口改写**：`downloadCnkiTitle`、`downloadCnkiDirectUrl` 打开外部 URL 前套 `transformEntryUrl`。
- **验证与登录墙区分**：导出 `classifyCnkiWall(url, title, body, signals)`；`/verify/home` 与“安全验证”走 `classifyWall` 判为 `publisher_verification_waiting_user`；登录墙改为依据解码后的登录页 URL 路径或 `signals.hasPasswordInput` 判断，不再按页面顶部的“登录”二字误判。`pageSnapshot` 通过 `wallSignalsExpr()` 采集信号并传入。

### 9. 修改 `scripts/lib/wos-supporting-information.mjs`
- **修改函数**：`scanPage` 中 `navigate` 打开 `url` 前套 `transformEntryUrl(url)`。

---

## 未改动但已核对的脚本
- `scripts/cdp_open_url.mjs`：独立工具脚本，不被 `batch_download.mjs` 调用；同上，未修改文件本身。
- `scripts/configure_school.py`、`scripts/configure_credentials.py`：通过 `LIT_DL_CONFIG_DIR` 指向 `LitFetch\config\`，无需改动。
- `scripts/lib/settings.mjs`：读取 `<LIT_DL_CONFIG_DIR>/settings.json` 中的 `open_access.contact_email`，与 LitFetch 兼容，无需改动。

## 2026-12-22 知网路线（Claude，联网实测 3/3）
- `scripts/lib/status-codes.mjs`：`wallSignalsExpr` 只把**可见**的密码框算作登录框（知网每页都有隐藏的登录弹窗）。
- `scripts/lib/cnki.mjs`：
  - `pickCnkiResult` / `rankCnkiDownloads`（新导出的纯函数）：先解码 WebVPN 网址再判断；题名精确且唯一才算命中；只取 PDF、CAJ 下载链接，PDF 优先，跳过 HTML 阅读、作者页、软件页。
  - `findResultUrl` 最多看 5 次，等结果列表加载；下载链接显式走 WebVPN。
  - `submitSearchIfNeeded`：已有结果就不动；只填明确的检索框；页面有可见密码框时不填。
  - 遇到滑块验证：保留页面并弹到前台交给用户，不做任何交互；删掉了走不到的自动验证分支。

## 2026-12-22 第 2 轮 B 部分（Antigravity 编写，Claude 复核）
括号里的编号是内部审核的条目号。
- **删除的文件**（面向 AI 的说明和用不到的脚本，避免别的 AI 照着原版说明绕过限制）：`SKILL.md`、`agents/`、`docs/`、`examples/`、`README.md`、`README_EN.md`、`manifest.yaml`、`scripts/browser_pdf_downloader.mjs`、`scripts/retry_elsevier_api.mjs`、`src/__pycache__/`。`LICENSE` 保留。
- `scripts/batch_download.mjs`：
  - 没有环境变量 `LITFETCH_CORE=1` 就拒绝运行，停用 `--topic`；由 core 调用时不再写 `manifest.json`（S4、G11）。
  - 新增 `--si-only`：正文已有时只补 SI（G4）。SI 出错不影响正文结果（G3），每篇最多 10 个 SI 文件、间隔 1.5 秒（G12）。
  - 登录墙和 403 不再当成验证页保留标签；先看页面是否只提供购买，再决定状态；只有验证页才交给用户（G5）。
  - 学校路线可用时，非正式出版的 OA 版本往后放，学校路线失败才用（G7）；这时 OA 只收 PDF，不收网页（G6）。
  - 中文 DOI 先走 DOI 路线，失败再去知网（G15）。
  - 读取 `LITFETCH_INSTITUTIONAL_BLOCKED_STATUS/REASON`：未登录或超用量时跳过机构路线。
- `scripts/lib/pdf-utils.mjs`：PDF 文件头允许前面有 BOM 或空白；记录 HTTP 状态码；目标文件被占用时改名为 `-2`、`-3`（`safeRenameSync`）。
- `scripts/lib/direct-download.mjs`：有 DOI 就统一用 DOI 做文件名；新增 `allowedFormats`。
- `scripts/lib/open-access.mjs`、`open-access-provider.mjs`：同一来源里正式出版版优先；新增 `pdfOnly`、`deferNonPublished`。
- `scripts/lib/metadata.mjs`：题名匹配到多条时优先 `journal-article`（G7）。
- `scripts/lib/status-codes.mjs`：新增 `already_downloaded`、`rate_limited_local`；`publisher_blocked_waiting_user` 归为需要用户处理。
- `scripts/lib/litfetch-patches.mjs`：新增 `encodeDoiPath`、`isValidSiFileBytes`、`isSubstantialFullTextHtml`。
- 联网复测后补的（Claude）：
  - `scripts/lib/status-codes.mjs`：`wallSignalsExpr` 多采集 `loadId`、`hasVisibleContent`、`verifiedWaiting`；新增 `createReloadLoopTracker`。验证页反复自己刷新、或显示“验证成功”却不跳转时，判为 `publisher_blocked_waiting_user` 并关掉标签页，不再弹给用户。只读判断，不与页面交互。
  - `scripts/batch_download.mjs`：SI 下载失败时记录每个链接的失败原因（`si.failed`、`si.reason`）。
  - `scripts/lib/litfetch-patches.mjs`：`filterSiLinks` 不再把文章页自己的锚点（如 `#MOESM1`）当成 SI 文件；同一链接的 WebVPN 版和原始版只算一个。

## 公开版整理
- 学校信息改为配置项：登录页域名读 `webvpn.login_hosts`（环境变量 `LITFETCH_LOGIN_HOSTS`），学校名称读 `school_names`（`LITFETCH_SCHOOL_NAMES`），代码里不再写死某所学校。
- 又删除 `references/`（里面指导 AI 自动处理验证，和本项目的原则相反）和 `assets/`（宣传图）。
- `tests/unit/` 里 6 项测试改成检查 LitFetch 的行为（停用 `--topic`、必须由 core 调用、正文里出现 captcha 等词不算验证页）；1 项文件权限检查在 Windows 上跳过。

## 后台重试
- `scripts/batch_download.mjs`、`scripts/lib/cnki.mjs`、`scripts/lib/pdf-utils.mjs`：环境变量 `LITFETCH_BACKGROUND=1` 时，碰到验证页只关掉标签页，不把浏览器窗口弹到前台。

## 开放获取来源更新（2026-12-29）
- `scripts/lib/open-access.mjs`：NCBI 在 2026 年 8 月停用了 `oa.fcgi`，PMC 全文改从官方公开存储 `pmc-oa-opendata` 取，只取正文 PDF、取最新版本。新增 OpenAlex，用来找大学机构库里的 PDF；只收开放的，跳过补充材料。
- `scripts/lib/open-access-provider.mjs`：在 Unpaywall 之后查 OpenAlex。
- `scripts/lib/status-codes.mjs`、`scripts/batch_download.mjs`：验证页卡住时，非正式版里只接受作者接受稿，不用预印本顶替。

## RSC 默认直连（0.4.0）
- `scripts/batch_download.mjs`：环境变量 `LITFETCH_PUBLISHER_SIGNIN=1` 时，下载失败且页面顶部没有显示学校名，就报“需要在出版商网站登录”，不再报“没找到 PDF”。
- `scripts/lib/status-codes.mjs`：新增 `institutionShownExpr`；需要登录时，非正式版也只接受作者接受稿。

## 直连出版社与少漏文献（0.5.0）
- 新增 `scripts/lib/publisher-direct.mjs`：Nature、Springer 的文章在学校网络里可以直接取 PDF，不开浏览器；跳转时保留网站自己给的 cookie，并读页面上写明的“有无权限、哪所学校”。明确没订阅时直接报 `library_no_permission`。
- 新增 `scripts/lib/doi.mjs`：把 `normalizeDoi` 单独放出来，避免循环引用。
- `scripts/lib/metadata.mjs`：接受没写文件类型的 PDF 链接（MDPI）；开放许可只认正式版且已经生效的；题名比较忽略上下标、破折号和引号的写法差别；没有完全相同的题名时给出最接近的 3 篇。
- `scripts/lib/open-access.mjs`、`open-access-provider.mjs`：OpenAlex 里出版社自己的免费正式版也收；PMC 只认 DOI 完全一致的记录，避免下错文章；下载正文超时也算这个来源失败，接着试下一个。
- `scripts/batch_download.mjs`：OA 之后先试直连；交给用户的验证页带上标签页编号；没找到 PDF 时写明试过哪些来源；ScienceDirect 页面上没有 PDF 按钮时，用文章号拼出官方 PDF 地址再试。
- `scripts/lib/pdf-utils.mjs`：拿到的不是 PDF 时，记录页面标题和文件类型。
- `scripts/lib/status-codes.mjs`：导出 `isCheckTitle`，判断验证页标题的规则只留一份。
- `scripts/lib/litfetch-patches.mjs`：Wiley 的 PDF 向文章所在的那个域名要（《Advanced》系列期刊在 `advanced.onlinelibrary.wiley.com`，向主站要只会得到网页）。
- `scripts/lib/status-codes.mjs`、`scripts/batch_download.mjs`：PDF 没取到或被限速时，不再拿预印本顶替，因为一旦存了文件就不会再重试；用了免费版本时写明正式版为什么没拿到。

## Sage 国内站（0.5.1）
- `scripts/lib/litfetch-patches.mjs`、`scripts/batch_download.mjs`：Sage 在国内会转到 `sage.cnpereading.com`，PDF 只有按钮没有链接；从页面数据里取本篇的编号，用按钮背后的地址取 PDF。

## 标签页里打开的 PDF 当场保存（0.5.1）

- `scripts/lib/pdf-utils.mjs`：`withTopLevelRetry` 在标签页里打开 PDF 链接时，先让 CDP 代理（`/keep-pdf`）把收到的 PDF 存下来，不再让页面脚本重新请求一次。PDF 阅读页常常不许脚本读取文件，重新请求还可能让出版社再弹一次人机验证。
- 遇到人机验证时标签页照旧交给用户，不做任何自动点击；用户通过后，同一地址给出的 PDF 直接存为这篇文章。用户在这个标签页里打开别的地址，不会被存。

## ScienceDirect 的 PDF 直接打开（0.5.3）

- `scripts/lib/pdf-utils.mjs`、`scripts/batch_download.mjs`：ScienceDirect 把 PDF 放在另一个网站（`pdf.sciencedirectassets.com`），那里单独做人机验证，文章页脚本的请求会被拒。现在不先用脚本抓，直接从文章页打开 PDF 链接（带上来源页），每篇只请求一次。要验证时记下是哪个网站（`check_host`），提示里写明这是第二道。
