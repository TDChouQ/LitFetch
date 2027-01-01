# LitFetch MCP 服务器接入说明

本 MCP 服务器采用零依赖 stdio JSON-RPC 2.0 实现，路径为：

```text
C:\path\to\LitFetch\mcp\server.mjs
```

把下面所有 `C:\path\to\LitFetch` 换成你自己的存放位置。

提供以下 6 个工具（与 `litfetch` 命令行共用 `lib/core.mjs`）：
- `literature_download`：`{ items: string[], include_si?: boolean, force?: boolean, out_dir?: string }`（默认只下载正文，不返回 PDF 内容；本地已有的会跳过，`force: true` 才重下）
- `literature_download_status`：`{ job_id: string, cancel?: boolean }`，查询还没下完的任务，或者停止它
- `literature_resume`：把没下完的（等验证、等登录、到用量上限）接着下完，不用重新列 DOI
- `literature_access_status`：检查浏览器、代理、WebVPN 登录状态、用量与配置概况
- `literature_open_login`：启动 LitFetch 专用浏览器并打开学校 WebVPN 登录页；`publisher` 填 `rsc` 时打开 RSC 的机构登录页
- `literature_list_downloads`：`{ out_dir?: string, items?: string[], status?: "downloaded" | "missing", limit?: number }`，查下载记录，默认只列最后 50 条和总数

使用时注意：
- `out_dir` 必须写绝对路径，写相对路径会报错。
- 一篇走学校权限通常要半分钟左右，带 SI 更久。很多 AI 客户端对一次工具调用有时间限制，所以约 50 秒还没下完时会先返回 `job_id`，下载在后台继续，AI 再用 `literature_download_status` 查结果。客户端在这之前取消，下载会停下来，已经下好的不会丢。
- 下载途中弹出人机验证时，`literature_download_status` 会带上 `need_user_now`，AI 要马上转告用户；用户点过之后程序自己接着下。
- 没下完的都会记下来，不用重新提交：结果里的 `auto_retry` 写明每篇在等什么、后台下次什么时候试，`literature_access_status` 能查进度。等用户验证的，用户在那个标签页里点过后后台会自己接着下；想马上下，或者标签页已经关了，就调用 `literature_resume`。后台下到的列在 `finished_in_background`。
- 同一时间只跑一个下载任务，第二个会排队。
- 改了 LitFetch 的代码后，要重启 AI 客户端才会用上新版本。
- 运行日志写到 stderr（在客户端的 MCP 日志里看），浏览器代理的日志在 `.runtime\cdp-proxy.log`。

> 注意：请自行将下方示例合并到对应客户端的配置文件中。LitFetch 不会自动修改任何客户端配置。

## 1. Claude Desktop

配置文件路径：`%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "litfetch": {
      "command": "node",
      "args": [
        "C:\\path\\to\\LitFetch\\mcp\\server.mjs"
      ]
    }
  }
}
```

## 2. Claude Code

在终端执行：

```powershell
claude mcp add litfetch -- node "C:\path\to\LitFetch\mcp\server.mjs"
```

## 3. Cursor

在项目或全局 `.cursor/mcp.json` 中添加：

```json
{
  "mcpServers": {
    "litfetch": {
      "command": "node",
      "args": [
        "C:\\path\\to\\LitFetch\\mcp\\server.mjs"
      ]
    }
  }
}
```

## 4. Cherry Studio

在 Cherry Studio 的「设置 → MCP 服务器 → 添加服务器」中填写：
- 名称：`litfetch`
- 类型：`STDIO`
- 命令：`node`
- 参数：`C:\path\to\LitFetch\mcp\server.mjs`

## 5. Codex

在 `~/.codex/config.toml` 里添加：

```toml
[mcp_servers.litfetch]
command = "node"
args = ['C:\path\to\LitFetch\mcp\server.mjs']
```
