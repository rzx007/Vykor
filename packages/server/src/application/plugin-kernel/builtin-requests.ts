import { randomUUID } from "node:crypto";
import type { PluginKernel } from "@vykor/plugins";

/** 内置服务只拿到本次调用的随机编号。宿主在调用结束时释放原始数据和连接。 */
export class BuiltinRequests<T> {
  private readonly active = new Map<string, T>();

  constructor(private readonly kernel: PluginKernel, private readonly service: string) {}

  get(input: unknown) {
    const item = this.active.get((input as { request: string }).request);
    if (!item) throw new Error("stale_request");
    return item;
  }

  async call(plugin: string, method: string, item: T) {
    const request = randomUUID();
    const port = this.kernel.connect(request, plugin, this.service, [method]);
    this.active.set(request, item);
    try { return await port[method]!({ request }); }
    finally {
      this.active.delete(request);
      this.kernel.disconnect(request);
    }
  }
}
