# SDK 与 daemon 的跨模块验收

`attachment-drafts.test.ts` 从公开 SDK 和 HTTP 入口上传、查询及丢弃限权草稿。资产和字节由真实附件服务保存，只在响应丢失、导入延迟或存储失败的位置注入故障。覆盖重复请求、凭据隔离、撤权和取消后的迟到结果。

`read-tool-image.test.ts` 连接实际 HTTP 监听端口，从真实会话存储查询 Read 片段。覆盖图片响应、版本兼容、项目与 Agent 归属、历史路径映射，以及文件或记录在读取时变化、取消、撤权和到期。

`ordinary-session-ownership.test.ts` 用公开 SDK 核对普通临时客户端、续签和跨窗口隔离，验证原客户端关闭时释放实际占用并清理自己的临时会话，失败后保留原归属供重试。

`session-openapi-contract.test.ts` 用实例管理凭据和限权会话凭据连接同一个真实 daemon，核对创建、提交及限权核对的 HTTP 请求和回执。使用固定模型响应，验证重复核对与重试只保留原会话和 Run。

`observed-session-close.test.ts` 为同一会话建立两个真实 SDK/SSE 观察者，并从真实 HTTP 输入目录读取持有既有使用许可。核验临时销毁、持久归档和删除先进入 closing、等待旧读取释放，再交付权威结果；其它排他维护仍返回 409，未关闭的其它会话保留。
