# Confluence 多站点改造
已确认按用户提供的部署根地址接入，旧地址作为兼容默认值。无需预设公司清单。
1. test/sites.test.ts 先验证路径、端口、默认站点与凭据边界。
2. src/wikiUrl.ts 和 sites.ts 持久化非敏感地址，按最长路径匹配，未登录站点不借用默认凭据。
3. auth、httpClient、confluence 注入站点，校验跳转、资源、引用，分离浏览器与令牌。
4. mcpServer 暴露选择、列举、默认站点与探测。运行构建、全量 Vitest 和 stdio 目标站点只读验收，记录登录限制。

## 方案 A
用户确认主 Chrome 自行发起包括 HTTP 在内的同源请求。扩展用 activeTab 按标签授权，Native Messaging 经用户私有 Unix socket 连接 MCP。只允许 Confluence 只读路径。探测已登录身份，匿名时打开登录页，403 不重复登录。验证模拟状态机、传输边界、全量回归和目标站点主浏览器实测。
