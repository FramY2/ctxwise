import type { ChildProcess } from "node:child_process";

/** Give only the child we launched time to release its own resources on EOF.
 * Limit the wait even if a third-party server ignores EOF or leaves a pipe open. */
export async function closeStdioChild(
  child: ChildProcess | undefined,
): Promise<void> {
  if (
    !child ||
    child.pid === undefined ||
    child.exitCode !== null ||
    child.signalCode !== null
  )
    return;
  await new Promise<void>((resolve) => {
    function stop(signal: NodeJS.Signals) {
      if (child!.exitCode === null && child!.signalCode === null) {
        try {
          child!.kill(signal);
        } catch {
          /* The process may already have exited. */
        }
      }
    }
    const terminate = setTimeout(() => stop("SIGTERM"), 500);
    const force = setTimeout(() => stop("SIGKILL"), 1100);
    const deadline = setTimeout(() => {
      child!.stdout?.destroy();
      child!.stderr?.destroy();
      child!.unref();
      done();
    }, 1500);
    function done() {
      clearTimeout(terminate);
      clearTimeout(force);
      clearTimeout(deadline);
      child!.removeListener("close", done);
      resolve();
    }
    child.once("close", done);
    try {
      child.stdin?.end();
    } catch {
      stop("SIGTERM");
    }
  });
}
