# LitFetch

用你自己学校的权限下载文献：命令行能用，也能接到 Claude、Codex、Cursor 等 AI 里让它替你下。

> **English**: LitFetch downloads papers by DOI, link or title. It tries legal open access first, then publisher APIs with your own key, then your university's WebVPN after you sign in yourself. It runs as a CLI and as an MCP server. It never solves CAPTCHAs, never stores your school password, and does not use pirate sources. The interface and docs are in Chinese; it has been tested on Windows with one university's wengine WebVPN.

给 DOI、DOI 链接或题名，按以下顺序找全文：
1. 合法的开放获取版本
2. 出版商官方 API（需要你自己申请 Key）
3. 你本人登录的学校 WebVPN；在校园网里也可以直连

不用 Sci-Hub 之类的来源，不自动过验证码，不保存学校密码。

## 适用范围

- 目前只在 Windows 上测过，需要 Node.js 22 以上、Python 3、Chrome 或 Edge。没有其他 npm 依赖。
- WebVPN 只支持网瑞达（wengine）这一种，网址形如 `https://webvpn.学校.edu.cn/https/77726476706e…`。只在一所学校实测过；用了别的系统（EZproxy、深信服、CARSI 等）的学校，只能用开放获取、API 和校园网直连。
- 实测下成过：ACS、Wiley、Springer Nature、Elsevier、IEEE、IOP、Taylor & Francis、Science、AIP、知网期刊和硕博论文。RSC 不走 WebVPN，程序会直接打开它的网站；订阅文章要先在 RSC 自己的网站上登录一次学校（`litfetch login rsc`，需要你的学校在 RSC 的机构列表里）。牛津大学出版社（OUP）经 WebVPN 基本打不开，只有 PubMed Central 或大学机构库里有 PDF 的开放获取文章能自动下。能不能下，最终取决于你学校订了什么。

## 开始使用

```powershell
git clone https://github.com/TDChouQ/LitFetch.git
cd LitFetch
.\litfetch.cmd school https://webvpn.你的学校.edu.cn
.\litfetch.cmd login
.\litfetch.cmd get 10.1038/s41467-026-73909-0
```

`school` 只需设置一次。`login` 会打开一个单独的浏览器，你自己登录，之后的下载都沿用这次登录。只在校园网里用的话，跳过 `school` 和 `login`，直接 `get`。

第一次运行会生成 `config\settings.json`，每一项的写法可以看 `config\settings.example.json`。如果登录页不在 WebVPN 的域名下，把那个域名填进 `webvpn.login_hosts`，程序就能更准确地认出“登录已过期”。

## 用之前知道这些

默认只下正文 PDF，加 `--si` 才同时下载补充材料（SI）。

中文文献：给中文题名就去知网找，期刊论文和硕博论文都行（硕博论文下整本 PDF）；题名要完整、准确，同名的有多篇时不会乱下；给中文 DOI 则先按 DOI 找出版商页面，找不到再去知网。

如果只找到预印本或作者接受稿，会先试学校权限拿正式出版版，拿不到才用它；结果里会写明是哪种版本（不想这样就把 `prefer_published_version` 改成 `false`）。

只供个人科研使用，只下你给定的文献，下载的文件不要转发或公开。使用前请看你学校图书馆的电子资源使用规定。不要用它整期、整卷地批量下载，出版商检测到这类行为会封掉全校的 IP。为此程序里有几道限制：
- 每篇之间隔 5 秒（最低只能调到 3 秒），同一家出版社连着下时隔 15 秒；ScienceDirect 每 10 分钟最多 8 篇，满了先下别家，没有别家就等，一次最多 30 篇（最高只能调到 50 篇）。
- 走学校权限的下载，每小时最多 60 篇、每天最多 400 篇（没下到的尝试也算），超了会告诉你几点以后再试。
- 同一时间只跑一个下载任务，第二个会先排队（最多等 20 分钟）。
- 一家出版社连续两篇不给 PDF，就先停下它剩下的文章，1 小时后再由后台试。
- 单篇超过 4 分钟就放弃，接着下一篇。

## 账号和配置放在哪

| 内容 | 位置 |
|---|---|
| LitFetch 设置（访问方式、下载目录、用量上限、间隔、桌面通知开关 `desktop_notify`、自动重试开关 `auto_retry`、不走 WebVPN 的出版社 `direct_publishers`） | `config\settings.json` |
| 学校入口配置 | `config\school.json` |
| 出版商 API Key（Elsevier / Springer Nature / IEEE） | `config\credentials.json`，只通过 `litfetch keys set` 写入 |
| 专用浏览器的登录状态 | `.runtime\chrome-profile\` |
| 默认下载位置 | `downloads\`（正文在 `PDFs\`，知网的 PDF 也在这里、按题名命名，CAJ 格式的放 `CNKI\`，SI 在 `SupportingInformation\`） |
| 下载记录 | 每批一份 `downloads\manifest-日期-时间.json`；所有批次合在一起的总表是 `downloads\index.json` |
| 在专用浏览器里手动下载的文件 | `downloads\_browser\` |

**学校的账号密码不保存在任何地方。** 你在 LitFetch 的专用浏览器里自己登录一次，之后的下载都沿用这次登录；登录过期了再登一次。这个专用浏览器和你平时用的 Chrome 是分开的，互不影响。

## 常用命令

在 PowerShell 里先进入这个文件夹：

```powershell
cd 你存放的位置\LitFetch
```

| 要做的事 | 命令 |
|---|---|
| 设置学校 WebVPN（只需一次） | `.\litfetch.cmd school https://webvpn.example.edu` |
| 打开专用浏览器，自己登录 WebVPN | `.\litfetch.cmd login` |
| 在 RSC 网站上登录学校（下 RSC 订阅文章前登一次） | `.\litfetch.cmd login rsc` |
| 查看是否已登录、配置情况 | `.\litfetch.cmd status` |
| 下载正文 | `.\litfetch.cmd get 10.1016/j.xxx.2025.01.001` |
| 同时下载 SI | `.\litfetch.cmd get 10.1016/j.xxx.2025.01.001 --si` |
| 已经下过的重新下一遍（默认会跳过） | `.\litfetch.cmd get <DOI> --force` |
| 按题名下载 | `.\litfetch.cmd get "Exact paper title here"` |
| 从清单文件下载（每行一条） | `.\litfetch.cmd get --file list.txt` |
| 把没下完的接着下（等验证的、等登录的、到上限的） | `.\litfetch.cmd resume` |
| 强制直连，不走 WebVPN | `.\litfetch.cmd get <DOI> --direct` |
| 设置 Unpaywall 联系邮箱（能多找到一些开放获取版本） | `.\litfetch.cmd email 你的邮箱` |
| 配置出版商 API Key（隐藏输入） | `.\litfetch.cmd keys set elsevier` |
| 关掉专用浏览器 | `.\litfetch.cmd stop` |

出版商 API Key 的申请地址：Elsevier https://dev.elsevier.com/ ，Springer Nature https://dev.springernature.com/ ，IEEE https://developer.ieee.org/ 。不配也能用，只是少一条路线。

## 遇到提示时怎么办

需要你动手的情况，命令行里会立刻打出一块醒目的提示（`!!!! 需要你操作 …`），Windows 右下角同时弹一条通知，最后的汇总里也会列出来；通过 AI 调用时，AI 会把同样的提示转告你。

| 提示 | 意思 | 怎么办 |
|---|---|---|
| WebVPN 登录已失效 | 登录状态过期了，这一批里剩下的机构下载先记下来 | 运行 `litfetch login`，在弹出的浏览器里重新登录，没下完的会自动接着下 |
| WebVPN 仍然有效，但出版商页面要求登录 | 出版商自己的登录页，不是 WebVPN 的问题 | 到 LitFetch 浏览器里找“机构登录 / Access through your institution”，或者过几分钟再试 |
| 弹出了人机验证 | 出版商要求人工验证（ScienceDirect 最常见），浏览器会弹到前台 | 在 LitFetch 浏览器里点一下。等你的时候先下别家的，通过后自动接着下；别的都下完了还最多等 5 分钟。没赶上也没关系，之后在那个标签页里点过了，后台会自己接着下；标签页已经关掉的，运行 `litfetch resume`。同一家出版社的文章会排在一起下，尽量点一次就够；点过的那篇 PDF 直接保存。ScienceDirect 有两道（文章页一道，放 PDF 的网站一道），有时要接连点两次。工具不会自动处理验证码 |
| RSC 上还没有登录学校 | RSC 的机构登录没做过，或者过期了 | 浏览器会弹出 RSC 的机构登录页，选学校、自己登录，再重新下载 |
| 无法确认 WebVPN 状态 | 没能检查登录状态，多半是专用浏览器没开 | 运行 `litfetch status` 看看，或者重新 `litfetch login` |
| 出版商拦截了访问（403） | 对方暂时不让访问 | 过一段时间再试，别连续重试 |
| 验证页卡住了，不用操作 | 验证页一直自己刷新，或者显示“验证成功”却不跳转，没有东西可点（经 WebVPN 打开 OUP、AIP、Science 时碰到过） | 什么都不用做，也不会弹通知。开放获取的文章会马上改用直连再试一次；其余的由后台程序在 1、3、8、24 小时后各试一次，下到就存进原来的文件夹。进度用 `litfetch status` 看 |
| 同一出版社前面的文章正等你完成验证 | 免得一篇弹一个窗口，这家后面的先放着 | 完成那一个验证，后面的会自动接着下 |
| `rate_limited_local` | 到了程序自己的用量上限 | 不用管，到时间后台会自动接着下 |
| `already_downloaded` | 本地已经有这篇，跳过了 | 不用管；要重下加 `--force` |
| `library_no_permission`（学校没订这篇） | 页面只提供购买或租阅 | 通过馆际互借，或者联系作者要全文 |
| `full_text_html_available` | 只拿到网页版全文，没有 PDF | 文件保存在 `FullText\` |

几点说明：
- **在校园网里不用登录 WebVPN。** 程序会自己判断是不是在学校网络（看 Springer 首页认不认得你的学校，要先在 `config\settings.json` 的 `school_names` 里写上学校的英文名），是的话各出版社都直接打开，WebVPN 只当备用。不想这样就把 `use_school_network` 改成 `false`。知网按题名下载仍然走 WebVPN。
- Springer、Nature 的文章会先直接向出版商要 PDF，不用开浏览器，几秒一篇。
- 自动重试时不会弹出任何窗口。专用浏览器没开、登录过期或到了用量上限时，它会先等着，不算次数；4 次都没下到就停。不想要就把 `config\settings.json` 里的 `auto_retry` 改成 `false`。
- Cloudflare 那种 “Just a moment...” 过渡页一般会自己放行，程序会先等它最多 30 秒，还不行就自动重试一次，最后才交给你。
- 平时专用浏览器是最小化的，新开的页面也都在后台，只有需要你操作时才弹出来。**别关它**，关了 WebVPN 登录就没了。
- 验证页处理完以后，那个标签页可以自己关掉；不关的话，程序过几小时也会清理。
- 不要在专用浏览器里点“保存密码”。
- 用 `--si` 时，每篇下面会单独写一行 SI 结果：“页面上没找到”是这篇多半没有 SI，“找到 N 个，下到 0 个”才是没下成。SI 没下成不影响正文。正文已经在本地、但还没有 SI 的，再加 `--si` 跑一次就只补 SI。
- SI 只认真正的补充材料文件（PDF、zip、Word、Excel 等），网页不会被当成 SI 保存。

## 接入 AI

LitFetch 自带一个 MCP 服务器（AI 客户端调用外部工具的通用接口），Claude Desktop、Claude Code、Codex、Cursor、Cherry Studio 等都能接，配置方法见 [mcp/README.md](mcp/README.md)。接好后直接对 AI 说：“帮我下载 10.xxxx/xxxx，带 SI”。

## 技术说明

- 下载器底座是 [nature-downloader](https://github.com/Flyme886/nature-downloader) 2.1.0（作者 baihe26，MIT 许可）的副本，在 `vendor\` 里；改了哪些地方见 [vendor/PATCHES.md](vendor/PATCHES.md)。
- 自动过验证码的代码已删除。
- 浏览器代理用端口 3466，并且要口令才能连，所以你电脑上原版的 nature-downloader 技能连不上它，这是故意的：原版会自动去点验证码。
- 代理日志在 `.runtime\cdp-proxy.log`。
- 离线测试：`npm test`
- 浏览器代理测试（用单独的无头 Chrome，不碰正式的那个）：`npm run test:browser`
- 联网集成测试（会真实下载开放获取文献，默认不跑）：`node --test tests/integration/mcp.integration.mjs`

## 许可

MIT，见 [LICENSE](LICENSE)。`vendor/nature-downloader` 版权归原作者，同为 MIT。
