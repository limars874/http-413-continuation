import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const STATUS_KEY = "http-413-recovery";
const CUSTOM_TYPE = "http-413-continuation";
const COMPACTION_INSTRUCTIONS =
  "Preserve the current goal, completed work, pending steps, key decisions, exact file paths, commands, errors, and constraints needed to resume after an HTTP 413 failure.";
const CONTINUATION_MESSAGE =
  "The preceding provider request failed with HTTP 413, and the session context has now been compacted successfully. Continue the exact work already in progress from the first incomplete step. Do not restart completed work or merely report the error.";

type RecoveryState =
  | "idle"
  | "pending"
  | "compacting"
  | "compact-failed"
  | "retrying"
  | "retry-failed"
  | "stopped";

type CompactionOwner = "pi" | "extension";

function isHttp413Error(message: string | undefined): boolean {
  return Boolean(
    message &&
      (/(?:^|\D)413(?:\D|$)/.test(message) ||
        /request entity too large/i.test(message)),
  );
}

function formatError(message: string): string {
  const oneLine = message.replace(/\s+/g, " ").trim();
  return oneLine.length > 140 ? `${oneLine.slice(0, 137)}...` : oneLine;
}

export default function (pi: ExtensionAPI): void {
  let state: RecoveryState = "idle";
  let compactionOwner: CompactionOwner | undefined;
  let operationGeneration = 0;

  function resetRecovery(ctx?: ExtensionContext): void {
    operationGeneration += 1;
    state = "idle";
    compactionOwner = undefined;
    ctx?.ui.setStatus(STATUS_KEY, undefined);
  }

  function stopRecovery(ctx: ExtensionContext, reason: string): void {
    if (state === "stopped") return;

    operationGeneration += 1;
    state = "stopped";
    compactionOwner = undefined;
    const detail = formatError(reason);
    ctx.ui.setStatus(STATUS_KEY, `stopped: ${detail}`);
    ctx.ui.notify(`HTTP 413 recovery stopped: ${detail}`, "warning");
  }

  function record413(): void {
    if (state === "stopped") return;

    if (state === "retrying" || state === "retry-failed") {
      state = "retry-failed";
      return;
    }

    if (state === "compacting" || state === "compact-failed") {
      state = "compact-failed";
      return;
    }

    state = "pending";
  }

  function sendContinuation(ctx: ExtensionContext, source: string): void {
    if (state === "stopped") return;

    const generation = ++operationGeneration;
    state = "retrying";
    compactionOwner = undefined;
    ctx.ui.setStatus(STATUS_KEY, "compacted; retrying once...");

    try {
      Promise.resolve(
        pi.sendMessage(
          {
            customType: CUSTOM_TYPE,
            content: CONTINUATION_MESSAGE,
            display: false,
            details: { source },
          },
          {
            deliverAs: "steer",
            triggerTurn: true,
          },
        ),
      ).catch((error: unknown) => {
        if (generation !== operationGeneration || state !== "retrying") return;
        stopRecovery(ctx, `continuation trigger failed: ${String(error)}`);
      });
    } catch (error: unknown) {
      if (generation !== operationGeneration || state !== "retrying") return;
      stopRecovery(ctx, `continuation trigger failed: ${String(error)}`);
    }
  }

  function startCompaction(ctx: ExtensionContext): void {
    if (state !== "pending") return;

    const generation = ++operationGeneration;
    state = "compacting";
    compactionOwner = "extension";
    ctx.ui.setStatus(STATUS_KEY, "HTTP 413; compacting once...");

    try {
      ctx.compact({
        customInstructions: COMPACTION_INSTRUCTIONS,
        onComplete: () => {
          if (
            generation !== operationGeneration ||
            state !== "compacting" ||
            compactionOwner !== "extension"
          ) {
            return;
          }
          sendContinuation(ctx, "extension compaction");
        },
        onError: (error) => {
          if (
            generation !== operationGeneration ||
            (state !== "compacting" && state !== "compact-failed") ||
            compactionOwner !== "extension"
          ) {
            return;
          }
          stopRecovery(ctx, `compaction failed: ${error.message}`);
        },
      });
    } catch (error: unknown) {
      if (generation !== operationGeneration) return;
      stopRecovery(ctx, `compaction could not start: ${String(error)}`);
    }
  }

  pi.on("session_start", (_event, ctx) => {
    resetRecovery(ctx);
  });

  pi.on("session_shutdown", () => {
    resetRecovery();
  });

  pi.on("input", (event, ctx) => {
    // 用户的新输入开启新的恢复预算；扩展注入的 continuation 保留当前状态。
    if (event.source !== "extension") {
      resetRecovery(ctx);
    }
  });

  pi.on("after_provider_response", (event) => {
    if (event.status === 413) {
      record413();
    }
  });

  pi.on("message_end", (event, ctx) => {
    if (event.message.role !== "assistant") return;

    if (
      event.message.stopReason === "error" &&
      isHttp413Error(event.message.errorMessage)
    ) {
      record413();
      if (state === "retry-failed") {
        stopRecovery(ctx, "HTTP 413 recurred after successful compaction");
      } else if (state === "compact-failed") {
        stopRecovery(ctx, "the compaction request also returned HTTP 413");
      }
      return;
    }

    if (event.message.stopReason === "aborted") {
      resetRecovery(ctx);
    }
  });

  pi.on("session_before_compact", (_event, ctx) => {
    if (state !== "pending") return;

    operationGeneration += 1;
    state = "compacting";
    compactionOwner = "pi";
    ctx.ui.setStatus(STATUS_KEY, "HTTP 413; Pi is compacting once...");
  });

  pi.on("session_compact", (event, ctx) => {
    if (state !== "compacting" || !compactionOwner) return;

    if (compactionOwner === "extension") {
      // ctx.compact 的 onComplete 负责续跑，避免 session_compact 重复注入。
      return;
    }

    if (event.willRetry) {
      state = "retrying";
      compactionOwner = undefined;
      ctx.ui.setStatus(STATUS_KEY, "compacted; Pi is retrying once...");
      return;
    }

    sendContinuation(ctx, "Pi compaction");
  });

  pi.on("agent_settled", (_event, ctx) => {
    if (state === "pending") {
      startCompaction(ctx);
      return;
    }

    if (state === "compact-failed") {
      stopRecovery(ctx, "the compaction request also returned HTTP 413");
      return;
    }

    if (state === "compacting" && compactionOwner === "pi") {
      stopRecovery(ctx, "Pi compaction did not complete");
      return;
    }

    if (state === "retry-failed") {
      stopRecovery(ctx, "HTTP 413 recurred after successful compaction");
      return;
    }

    if (state === "retrying") {
      resetRecovery(ctx);
    }
  });
}
