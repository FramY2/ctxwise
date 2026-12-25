import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { closeStdioChild } from "./stdio-child.js";
import { localExecutable } from "./local-executable.js";

import type {
  AuthMode,
  QuotaSnapshot,
  QuotaWindowSnapshot,
} from "./receipt.js";
import { CTXWISE_VERSION } from "./version.js";

export interface AccountSnapshot {
  authMode: AuthMode;
  planType: string | null;
  quota: QuotaSnapshot | null;
  secondaryQuota?: QuotaWindowSnapshot | null;
}

export interface AccountQueryOptions {
  command?: string;
  commandPrefixArgs?: string[];
  timeoutMs?: number;
}

function normalizeAuthMode(account: Record<string, unknown> | null): AuthMode {
  const type = account?.type;
  if (type === "apiKey" || type === "apikey") return "apikey";
  if (type === "chatgpt" || type === "chatgptAuthTokens") return "chatgpt";
  return "unknown";
}

function parseQuotaWindow(raw: unknown): QuotaWindowSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const window = raw as Record<string, unknown>;
  if (
    typeof window.usedPercent !== "number" ||
    !Number.isFinite(window.usedPercent)
  ) {
    return null;
  }
  return {
    usedPercent: window.usedPercent,
    windowDurationMins:
      typeof window.windowDurationMins === "number"
        ? window.windowDurationMins
        : null,
    resetsAt: typeof window.resetsAt === "number" ? window.resetsAt : null,
    provenance: "exact",
  };
}

export function quotaFromResult(value: unknown): QuotaSnapshot | null {
  if (!value || typeof value !== "object") return null;
  const result = value as Record<string, unknown>;
  const limits = result.rateLimits;
  if (!limits || typeof limits !== "object") return null;
  const limitsRecord = limits as Record<string, unknown>;
  const primary = parseQuotaWindow(limitsRecord.primary);
  const secondary = parseQuotaWindow(limitsRecord.secondary);
  if (!primary) return null;
  return {
    ...primary,
    primary,
    secondary,
  };
}

export function renderAccountSnapshot(snapshot: AccountSnapshot): string {
  if (!snapshot.quota) {
    return `Plan ${snapshot.planType ?? "unknown"} · quota unknown`;
  }
  const primaryPart = `5h ${snapshot.quota.usedPercent}% used`;
  const secondary = snapshot.quota.secondary ?? snapshot.secondaryQuota ?? null;
  const secondaryPart = secondary
    ? ` · weekly ${secondary.usedPercent}% used`
    : "";
  return `Plan ${snapshot.planType ?? "unknown"} · quota ${snapshot.quota.usedPercent}% used (${primaryPart}${secondaryPart})`;
}

export async function queryAccountSnapshot(
  options: AccountQueryOptions = {},
): Promise<AccountSnapshot> {
  const command = await localExecutable(options.command ?? "codex");
  const args = [
    ...(options.commandPrefixArgs ?? []),
    "app-server",
    "--listen",
    "stdio://",
  ];
  const timeoutMs = options.timeoutMs ?? 4_000;

  return new Promise<AccountSnapshot>((resolve, reject) => {
    const child = spawn(command, args, {
      shell: false,
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    let accountResult: Record<string, unknown> | null = null;
    let rateResult: unknown = null;
    let initialized = false;
    let settled = false;

    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      lines.close();
      void closeStdioChild(child).then(() => {
        if (error) {
          reject(error);
          return;
        }
        const account =
          accountResult?.account && typeof accountResult.account === "object"
            ? (accountResult.account as Record<string, unknown>)
            : null;
        const quota = quotaFromResult(rateResult);
        resolve({
          authMode: normalizeAuthMode(account),
          planType:
            account && typeof account.planType === "string"
              ? account.planType
              : null,
          quota,
          secondaryQuota: quota?.secondary ?? null,
        });
      });
    };

    const timer = setTimeout(
      () =>
        finish(
          new Error(`Codex account query timed out after ${timeoutMs} ms.`),
        ),
      timeoutMs,
    );
    const lines = createInterface({ input: child.stdout });
    child.stdin.on("error", () =>
      finish(new Error("Codex app-server input closed unexpectedly.")),
    );
    child.on("error", (error) => finish(error));
    child.on("close", (code) => {
      if (!settled && (accountResult === null || rateResult === null)) {
        finish(
          new Error(
            `Codex app-server exited before returning account data (exit ${code ?? "unknown"}).`,
          ),
        );
      }
    });
    lines.on("line", (line) => {
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      if (settled || !message || typeof message !== "object") return;
      if (
        message.error &&
        (message.id === 1 || message.id === 2 || message.id === 3)
      ) {
        const code = (message.error as Record<string, unknown>).code;
        finish(
          new Error(
            "Codex app-server rejected request " +
              message.id +
              (Number.isSafeInteger(code) ? " (code " + code + ")" : "") +
              ".",
          ),
        );
        return;
      }
      if (!initialized) {
        if (message.id !== 1) return;
        if (!message.result || typeof message.result !== "object") {
          finish(new Error("Invalid Codex initialization response."));
          return;
        }
        initialized = true;
        send({ method: "initialized", params: {} });
        send({
          method: "account/read",
          id: 2,
          params: { refreshToken: false },
        });
        send({ method: "account/rateLimits/read", id: 3, params: {} });
        return;
      }
      if (
        message.id === 2 &&
        message.result &&
        typeof message.result === "object"
      ) {
        accountResult = message.result as Record<string, unknown>;
      }
      if (
        message.id === 3 &&
        message.result &&
        typeof message.result === "object"
      ) {
        rateResult = message.result;
      }
      if (accountResult !== null && rateResult !== null) finish();
    });

    const send = (message: unknown): void => {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    };
    send({
      method: "initialize",
      id: 1,
      params: {
        clientInfo: {
          name: "ctxwise",
          title: "CtxWise",
          version: CTXWISE_VERSION,
        },
      },
    });
  });
}
