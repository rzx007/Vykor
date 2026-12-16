import type { SessionEventRecord } from "@vykor/domain-contracts/sessions";

export interface SessionEventCursor {
  latestEventSeq(): number;
}

export interface SessionEventSink {
  broadcastSince(seq: number): void;
  broadcastEvent(event: SessionEventRecord, source: "transient"): void;
}

/** 持久写入用 publishSince 通知可读位置，只有未写入历史的增量才用 publish。 */
export class SessionEventPublisher {
  constructor(
    private readonly store: SessionEventCursor,
    private readonly sink: SessionEventSink,
  ) {}

  checkpoint(): number {
    return this.store.latestEventSeq();
  }

  publishSince(seq: number): void {
    this.sink.broadcastSince(seq);
  }

  publish(event: SessionEventRecord): void {
    this.sink.broadcastEvent(event, "transient");
  }
}
