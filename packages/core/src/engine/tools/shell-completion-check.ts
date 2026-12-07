import { randomUUID } from "node:crypto";
import type { MutableToolRegistry, ToolExecutionResult, ToolUseBlock } from "@vykor/agent-contracts";

const COMPLETION_CHECK_TIMEOUT_MS = 60_000;
const COMPLETION_REPAIR_TURNS = 4;

interface CompletionCheckFailure {
  message: string;
  repairable: boolean;
}

export class ShellCompletionCheck {
  private repair?: { turnLimit: number; hasSuccessfulToolResult: boolean };

  constructor(private readonly command: string) {}

  get repairTurnLimit(): number | undefined {
    return this.repair?.turnLimit;
  }

  validateModelStop(stopReason: string, forcedFinalTurn: boolean): void {
    if (forcedFinalTurn) throw new Error("运行已到达停止限制，未完成验收");
    if (!["stop", "end_turn", "stop_sequence"].includes(stopReason)) {
      throw new Error(`模型未正常结束（${stopReason}），未完成验收`);
    }
  }

  createCall(registry: Pick<MutableToolRegistry, "inspect">): ToolUseBlock {
    if (this.repair && !this.repair.hasSuccessfulToolResult) {
      throw new Error("验收未通过，返工期间没有新的成功工具结果");
    }
    if (registry.inspect("Shell")?.source.kind !== "builtin") {
      throw new Error("当前运行无法使用内置 Shell，未完成验收");
    }
    return {
      type: "tool_use",
      id: `call_${randomUUID().replaceAll("-", "")}`,
      name: "Shell",
      input: { command: this.command, timeout: COMPLETION_CHECK_TIMEOUT_MS },
    };
  }

  beginRepair(failure: CompletionCheckFailure, completedTurns: number, canContinue: boolean): void {
    if (!failure.repairable || this.repair || !canContinue) {
      throw new Error(failure.message);
    }
    this.repair = {
      turnLimit: completedTurns + COMPLETION_REPAIR_TURNS,
      hasSuccessfulToolResult: false,
    };
  }

  recordRepairResults(results: readonly ToolExecutionResult[]): void {
    if (this.repair && results.some(result => !result.isError && result.executionState === "completed")) {
      this.repair.hasSuccessfulToolResult = true;
    }
  }
}

export function completionCheckFailure(
  result: ToolExecutionResult,
): CompletionCheckFailure | undefined {
  const exitCode = result.metadata?.exitCode;
  if (result.executionState !== "completed" || typeof exitCode !== "number") {
    throw new Error("验收命令未取得退出码，请查看 Shell 结果");
  }
  if (!result.isError && exitCode === 0) return undefined;
  return {
    message: `验收未通过（退出码 ${exitCode}），请查看 Shell 结果`,
    repairable: result.failureKind === "command",
  };
}
