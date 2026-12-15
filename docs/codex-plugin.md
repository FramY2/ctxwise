# Use CtxWise in Codex

The plugin adds one explicitly invoked skill. It requires the separately
installed CLI. No lifecycle hooks or background service are installed.
The distribution manifest marks local execution as required, using the
[desktop-only skill settings](https://developers.openai.com/plugins/deploy/desktop-only).
It includes no MCP server.

## Try a local checkout

1. From the repository root, run `npm ci` and `npm run build`.
2. To install the built CLI on a development machine of your choice, run
   `npm pack`, then `npm install --global ./framy2-ctxwise-2.0.0.tgz`.
   Check `ctxwise --version`. Skip this step if the matching CLI is on PATH.
3. Add the checkout as a local marketplace using
   `codex plugin marketplace add .`. Inspect the result with
   `codex plugin marketplace list`. Install CtxWise from the local marketplace
   in the ChatGPT desktop app. Local marketplace registration and public
   directory submission are separate.
4. In a trusted Git repository, explicitly invoke the skill. For example,
   `Use $ctxwise to compare HEAD~1 and HEAD for project instruction losses.`
   The two commits must be present locally.

For a published Git source, use `codex plugin marketplace add FramY2/ctxwise`.
Install the matching CLI with `npm install --global @framy2/ctxwise@2`.
Check `ctxwise --version` and try `ctxwise demo` before reviewing a repository.

## Verification

Run `npm run validate:plugin` to check the local manifest, skill metadata,
version parity and explicit invocation policy. Also test a missing CLI, a
clean repository and a nested regression in the target application before
distribution. A local validation pass does not imply directory approval.

[OpenAI package guide](https://developers.openai.com/plugins/build/plugins) ·
[Submission guide](https://developers.openai.com/plugins/deploy/submission)
