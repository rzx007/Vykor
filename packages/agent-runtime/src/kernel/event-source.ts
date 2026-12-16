import { isAgentExecutionLimitError } from "@vykor/agent-contracts";
import type {
  AgentEvent,
  AgentEventContext,
  AgentEventInput,
  AgentEventListener,
  AgentEventSource,
  AgentEventSubscription,
} from "@vykor/agent-contracts";
const randomUUID = () => globalThis.crypto.randomUUID();

export class AgentEventDeliveryError extends Error {
  /** Narrow durable-save acknowledgement, supplied only by a terminal projector. */
  get recovered(): boolean {
    const cause = this.cause as { isProjectionRecovered?: () => boolean } | undefined;
    return cause?.isProjectionRecovered?.() === true;
  }
  constructor(readonly cause: unknown, readonly event?: AgentEvent) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "AgentEventDeliveryError";
  }
}

export class AgentEventBus implements AgentEventSource {
  private readonly reliableSinks = new Set<AgentEventListener>();
  addSink(sink: AgentEventListener): AgentEventSubscription {
    this.reliableSinks.add(sink);
    return () => this.reliableSinks.delete(sink);
  }
  private readonly listeners = new Set<AgentEventListener>();
  private readonly observationListeners = new Set<AgentEventListener>();
  private observationSequence = 0;
  private sequence = 0;
  private delivery: Promise<void> = Promise.resolve();

  constructor(private readonly sink?: AgentEventListener) {}

  subscribe(listener: AgentEventListener): AgentEventSubscription {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribeObservations(listener: AgentEventListener): AgentEventSubscription {
    this.observationListeners.add(listener);
    return () => { this.observationListeners.delete(listener); };
  }

  /** Notify observers without adding diagnostic events to reliable delivery. */
  observe(input: AgentEventInput, context: AgentEventContext): void {
    const event = { ...input, id: `agent_event_${randomUUID()}`, sequence: ++this.observationSequence,
      occurredAt: new Date().toISOString(), context } as AgentEvent;
    queueMicrotask(() => {
      for (const listener of [...this.observationListeners]) {
        try { void Promise.resolve(listener(event)).catch(() => {}); } catch { /* Optional observer. */ }
      }
    });
  }

  async emit(
    input: AgentEventInput,
    context: AgentEventContext,
    afterSinks?: () => void | Promise<void>,
  ): Promise<AgentEvent> {
    const event = {
      ...input,
      id: `agent_event_${randomUUID()}`,
      sequence: ++this.sequence,
      occurredAt: new Date().toISOString(),
      context,
    } as AgentEvent;
    const delivered = this.delivery.then(async () => {
      if (this.sink) {
        try {
          await this.sink(event);
        } catch (error) {
          if (isAgentExecutionLimitError(error)) throw error;
          throw new AgentEventDeliveryError(error, event);
        }
      }
      for (const sink of [...this.reliableSinks, ...(afterSinks ? [afterSinks] : [])]) {
        try { await sink(event); }
        catch (error) {
          if (isAgentExecutionLimitError(error)) throw error;
          throw new AgentEventDeliveryError(error, event);
        }
      }
      // The host saves these bytes through its reliable sink and publishes the
      // resulting message part instead. General observers do not get raw images.
      if (event.type === "output.image.completed") return;
      for (const listener of [...this.listeners]) {
        try {
          void Promise.resolve(listener(event)).catch(() => {});
        } catch {
          // Observers cannot change execution outcome. Use onEvent for reliable host delivery.
        }
      }
    });
    this.delivery = delivered.catch(() => {});
    await delivered;
    return event;
  }

  async drain(): Promise<void> {
    await this.delivery;
  }
}
