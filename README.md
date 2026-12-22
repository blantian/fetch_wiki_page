# Confluence Wiki MCP Server

## 项目简介

面向 macOS 的 Confluence Wiki 读写 MCP 服务器。使用主 Chrome 扩展可在已授权站点创建页面、更新内容和上传附件。

## 功能

- 获取 Confluence Wiki 页面正文，支持 Markdown、HTML 和纯文本格式
- 按关键词检索 Wiki 内容，支持限定 Space 和标题搜索
- 获取页面附件、评论、引用和资源列表
- 聚合获取完整需求证据包（上下文、评论、引用、资产）
- 托管 Chrome Profile 自动登录，无需手动复制 Cookie
- 独立托管模式的 Cookie 凭据值仅作为 HTTPS Cookie 请求头附加到当前站点的精确源和部署路径（含同源重定向），永不进入日志、错误信息、认证状态/快照或 MCP 响应

## 系统要求

- macOS
- Node.js 18.17 及以上
- Google Chrome（已安装）

## 安装

```bash
npm install -g confluence-wiki-mcp-server
```

安装后可通过 `confluence-wiki-mcp` 命令使用。

## 首次登录

```bash
confluence-wiki-mcp auth login
confluence-wiki-mcp auth status
```

上述 CLI 命令仅适用于独立托管 Chrome Profile。要复用日常登录并写入，请直接按下方“主 Chrome 接入”配置扩展和原生消息主机。

```bash
confluence-wiki-mcp auth logout --confirm
```

登出需要 `--confirm` 确认，仅删除托管的标记 Profile。

## MCP 配置

```json
{
  "mcpServers": {
    "wiki-imgo": {
      "type": "stdio",
      "command": "confluence-wiki-mcp",
      "args": []
    }
  }
}
```

此配置适用于 cc-switch 导入。

## 工具

| 工具 | 说明 |
|---|---|
| `get_wiki_current_user` | 查看当前用户 |
| `get_wiki_personal_space` | 验证个人空间与主页 |
| `list_wiki_spaces` | 分页列出可见空间 |
| `get_wiki_page_versions` | 查询历史版本 |
| `create_wiki_page` | 创建 Markdown 子页 |
| `update_wiki_page` | 按版本替换页面 |
| `append_wiki_page` | 保留原文并追加内容 |
| `upload_wiki_attachment` | 上传新附件，不覆盖同名文件 |
| `wiki_list_sites` | 返回已登记站点与默认站点 |
| `wiki_probe_site` | 匿名探测部署根地址，传入 `register=true` 登记已识别站点 |
| `wiki_set_default_site` | 按 `baseUrl` 选择已登记的默认站点 |
| `fetch_wiki_page` | 获取指定 Confluence Wiki 页面并返回 Markdown、HTML 或纯文本正文 |
| `search_wiki` | 按关键词检索 Confluence Wiki，返回标题、pageId 和页面 URL |
| `get_wiki_attachments` | 列出指定 Confluence 页面附件，适合查找原型图、截图等文件 |
| `wiki_health_check` | 返回本地托管认证状态并列出可用工具，不访问网络 |
| `get_wiki_page_context` | 获取 Wiki 页面证据上下文：正文、标题结构、表格、链接、图片、删除线和不确定关键词信号 |
| `get_wiki_comments` | 获取 Confluence 页面评论列表，返回评论正文、作者、时间和 evidence signals |
| `get_wiki_references` | 获取 Wiki 页面引用的其他页面链接，可选抓取被引用页面的标题和摘要 |
| `get_wiki_assets` | 列出 Wiki 页面的内嵌图片和附件，返回 URL、媒体类型和文件大小 |
| `download_wiki_asset` | 下载 Wiki 附件或图片到本地目录。仅支持当前站点 |
| `get_wiki_requirement_bundle` | 聚合获取 Wiki 页面的完整 evidence bundle：上下文、评论、引用、资产和权限问题 |
| `wiki_auth_login` | 优先检查已授权的主 Chrome 标签，未登录时引导登录 |
| `wiki_auth_status` | 探测并报告托管认证状态，不返回凭据值 |
| `wiki_auth_logout` | 解除主 Chrome 来源授权或删除托管 Profile，需要 `confirm=true` 确认 |

### 多站点接入

使用部署根地址，保留非标准端口及上下文路径，例如 `https://example.org:8443/confluence` 或 `https://example.atlassian.net/wiki`。仅对用户明确指定的可信地址调用探测和登录。

1. 调用 `wiki_probe_site({"baseUrl":"https://example.org/confluence","register":true})`。若匿名探测被 SSO 拦截，可直接调用 HTTPS 登录。
2. 用相同的 `baseUrl` 调用 `wiki_auth_login` 和 `wiki_auth_status`。主 Chrome 模式支持 HTTP 和 HTTPS。独立托管模式对 HTTP 站点仅匿名读取，状态为 `anonymous_only`。
3. 页面和下载链接匹配已登记的最长部署路径。搜索及仅提供 pageId 的工具传入 `baseUrl` 或使用默认站点。站点和默认值跨进程保存。CLI 认证命令仍管理原始兼容站点。
4. 可选地通过进程环境 `CONFLUENCE_AUTH_HEADERS` 注入 JSON 对象，键为不带尾斜杠的 HTTPS 部署根地址，值为 Basic 或 Bearer 授权头。适用于支持该地址直接调用的 API Token、PAT 或已有访问令牌。不要在对话、命令历史或仓库中填写密钥。登出只会停用本进程的令牌，重启前应移除配置。未实现 OAuth 授权码交换和刷新。

### 主 Chrome 接入

1. 全局安装后运行 `node "$(npm root -g)/confluence-wiki-mcp-server/scripts/install-chrome-host.mjs"`，记下输出的扩展目录。使用源码时在 macOS 仓库运行 `npm run build` 和 `node scripts/install-chrome-host.mjs`。后者在 Chrome NativeMessagingHosts 注册本地启动脚本和仅匹配此扩展 ID 的清单。移动项目或更换 Node 路径后重新注册。
2. 在主 Chrome 打开 `chrome://extensions/`，打开开发者模式并加载安装脚本输出的 `chrome-extension` 目录。在可信 Wiki 标签页通过拼图菜单点击 Confluence MCP，出现 ON 后调用登录。关闭标签、重启浏览器或跨站跳转后可能需要重新点击。卸载时移除扩展和 NativeMessagingHosts 下 cn.illjj.confluence_mcp 及其 .json 文件。
3. 本机注册主机后重启 MCP，自动优先使用主 Chrome，显式令牌配置优先。可设置 `CONFLUENCE_BROWSER=main` 强制主 Chrome，或 `managed` 使用旧托管模式。主 Chrome 不可用时不会自动切换到独立浏览器。
4. 扩展使用 activeTab 和隔离脚本，浏览器自行发送同源请求。授权范围为所选标签的来源，同源不同路径共享 Chrome 网站会话。HTTP 会明文传输浏览器凭据。扩展没有 Cookie 权限。仅在可信网络中授权。当前单个响应最大 16 MiB，不自动跟随内容重定向。
5. 登录返回 pending 时在主浏览器完成认证后重试。主浏览器模式的 logout 只解除本地来源关联，不退出网站。需完全撤销 activeTab 权限时关闭已授权标签。

### 0.4.0 个人空间写入

新增的八项工具使用主 Chrome 和扩展 1.1.0。升级后重新运行原生主机安装脚本，在扩展管理页重新加载扩展并重新授权目标标签。主 Chrome 的授权包含当前站点的读写，个人空间不一定私密，请先检查空间权限。

明确提供 `baseUrl`。写操作默认预览，核对目标与正文后用相同参数加 `confirm: true` 提交。默认只写本人个人空间。团队空间须获得用户明确授权并同时指定 `spaceKey` 和 `allowTeamSpace: true`。不提供删除操作。

- 创建时传 `title` 和 `markdown`，可指定同空间的 `parentId`，默认挂到个人主页。
- 修改、追加和上传均传 `pageId` 和当前 `expectedVersion`。更新会替换正文，追加保留原有 storage 内容。发生冲突先重新读取，超时先检查是否已提交。
- 附件使用 `filename` 和 `base64`，原文件最多 600 KiB。先上传，再以 `![示意图](attachment:diagram.png)` 嵌入。也支持 HTTP(S) 链接、表格、标题和代码块，原始 HTML 按文本处理。
- Confluence 7.13 的历史查询兼容 experimental 接口。列表使用 start 和 limit 分页。HTTP 站点上的会话与正文没有 TLS 保护。

## 使用规范

- 不得在日志、异常或 MCP 响应中记录或输出凭据信息。
- `wiki_health_check` 为本地检查，不访问网络，不探测服务端。
- `wiki_auth_status` 可主动探测 Profile 状态，但返回的快照永远不含凭据值。
- 登出必须调用 `wiki_auth_logout` 并传 `confirm=true`，或 CLI `--confirm`，仅删除托管的标记 Profile。
- 所有请求（含重定向）仅允许当前部署路径及精确源。兼容默认站点为 `https://wiki.imgo.tv`，同样限制精确源。
- 主 Chrome 遇到 401 会重新检查身份，403 提示权限不足。独立托管模式下 401/403 提示运行 `confluence-wiki-mcp auth login`。
- 托管 Chrome Profile 位于本地 `~/Library/Application Support/confluence-wiki-mcp/browser-profile`，新增站点使用独立哈希后缀；认证凭据从不通过 MCP 网络传输。

## 常见错误

| 状态 | 说明 | 处理 |
|---|---|---|
| `missing` | 尚未确认认证状态；Profile 可能未探测或不存在 | 运行 `confluence-wiki-mcp auth login` |
| `pending` | 登录窗口已打开，等待用户完成认证 | 在浏览器中完成登录 |
| `authenticated` | 认证有效，Cookie 已就绪 | 无需操作 |
| `auth_required` | 凭据无效或过期 | 运行 `confluence-wiki-mcp auth login` |
| `cancelled` | 登录窗口在认证完成前关闭 | 重新运行 `confluence-wiki-mcp auth login` |
| `timed_out` | 登录窗口 5 分钟内未完成认证 | 重新运行 `confluence-wiki-mcp auth login` |
| `unsupported_platform` | 仅在 macOS 支持 | 使用 macOS 设备 |
| `dependency_missing` | Chrome 不可用或 playwright-core 缺失 | 确保 Google Chrome 已安装，重新安装本包 |
| `profile_locked` | 托管 Profile 被其他进程占用 | 等待完成后重试 |
| `failed` | 认证命令执行失败 | 检查 Chrome 是否安装，重试 |

## 开发验证

```bash
npm ci
npm test
npm run build
npm pack --dry-run
```

开发验证包含完整自动化测试套件和构建检查。交互式 macOS Chrome 登录为外部手工验证项，无法在 CI 中覆盖。

### npm Trusted Publishing 前置条件

正式发布使用 `release.yml` 工作流通过 OIDC Trusted Publishing 发布到 npm，附带 provenance 证明。以 v0.2.0 为例，首次配置流程如下。每次发布均须核对 npm 上的目标版本，否则视为未完成：

1. 创建公开 GitHub 仓库，推送默认分支，确保 `.github/workflows/release.yml` 已包含在仓库中。
2. 使用可控的临时凭据发布一个受审计的启动包（如 `0.1.0`），该启动包发布不创建 GitHub Release。
3. 在 npm 包设置中配置 Trusted Publisher：工作流文件名为 `release.yml`，环境为 `npm`，允许 `npm publish`。
4. 上述步骤完成后，创建 `v0.2.0` GitHub Release 以触发 OIDC 自动发布。

请勿在发布工作流中添加 npm token 或其他仓库密钥。

## 许可证

MIT
