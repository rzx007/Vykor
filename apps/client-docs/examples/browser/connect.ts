import { VykorClient, type VykorClientOptions } from "@rzx/client";

// 由应用调用本函数并传入连接参数；不要把真实 token 写进源码或构建配置。
// daemon 需允许该网页的准确来源（--allow-origin）。
// 使用 daemon session-access issue 签发的只读凭据，页面刷新后重新输入。
export async function connect(
  options: VykorClientOptions & { token: string },
  signal: AbortSignal = AbortSignal.timeout(10_000),
) {
  const client = new VykorClient(options);
  const [sessions, projects] = await Promise.all([
    client.session.list({ limit: 10, includeArchived: true }, { signal }),
    client.session.projects({ signal }),
  ]);
  return { client, sessions, projects };
}
