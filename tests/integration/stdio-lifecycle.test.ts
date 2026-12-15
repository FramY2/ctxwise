import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { queryAccountSnapshot, probeStdioMcpServer } from "../../src/index.js";
import { withTempDir } from "../support/temp.js";

const server = String.raw`
const fs=require("node:fs");
const rl=require("node:readline").createInterface({input:process.stdin});
const reply = (id,result) => process.stdout.write(JSON.stringify({id,result})+"\n");
let ready=false;
const [mode,destination]=process.argv.slice(1);
rl.on("line", line=>{
  const msg=JSON.parse(line);
  if(mode==="exit") { process.stderr.write("PRIVATE-FIXTURE-DIAGNOSTIC"); process.exit(3); }
  if(msg.method==="initialize"){
    setTimeout(()=>{ready=true;reply(1,{userAgent:"fake"})},40);
    return;
  }
  if(!ready)process.exit(4);
  if(msg.method==="account/read"){
    if(mode==="error")process.stdout.write(JSON.stringify({id:2,error:{code:-32000,message:"PRIVATE REQUEST"}})+"\n");
    else reply(2,{account:{type:"chatgpt",planType:"plus"}});
  }
  if(msg.method==="account/rateLimits/read")reply(3,{rateLimits:{primary:{usedPercent:42}}});
  if(msg.method==="tools/list")reply(2,{tools:[{name:"one"}]});
});
rl.on("close",()=>setTimeout(()=>fs.writeFileSync(destination,"closed"),15));
setTimeout(()=>process.exit(8),3000).unref();`;
describe("Orderly local stdio shutdown", { timeout: 10_000 }, () => {
  for (const protocol of ["codex", "mcp"])
    it("allows " + protocol + " to handle EOF before returning", async () => {
      await withTempDir("ctxwise-grace-", async (dir) => {
        const output = join(dir, "closed");
        const args = ["-e", server, "success", output];
        if (protocol === "codex") {
          const result = await queryAccountSnapshot({
            command: process.execPath,
            commandPrefixArgs: args,
            timeoutMs: 2000,
          });
          expect(result.quota?.usedPercent).toBe(42);
        } else {
          const result = await probeStdioMcpServer(
            {
              command: process.execPath,
              args,
              source: "codex-project",
              name: "fixture",
              transport: "stdio",
            },
            2000,
          );
          expect(result[0]?.name).toBe("one");
        }
        expect(await readFile(output, "utf8")).toBe("closed");
      });
    });
  it("distinguishes a server error from a timeout and omits the private diagnostic", async () => {
    await withTempDir("ctxwise-error-", async (dir) => {
      const error = await queryAccountSnapshot({
        command: process.execPath,
        commandPrefixArgs: ["-e", server, "error", join(dir, "closed")],
        timeoutMs: 1500,
      }).catch((e: Error) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("-32000");
      expect((error as Error).message).not.toContain("PRIVATE");
    });
  });
  it("keeps stderr private if the server exits early", async () => {
    await expect(
      queryAccountSnapshot({
        command: process.execPath,
        commandPrefixArgs: ["-e", server, "exit", "unused"],
        timeoutMs: 1500,
      }),
    ).rejects.toThrow(
      /^Codex app-server exited before returning account data \(exit 3\)\.$/,
    );
  });
});
