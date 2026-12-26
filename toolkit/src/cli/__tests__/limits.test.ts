import { expect, it } from "bun:test";
import { createCli, defineTool, type CliIo } from "../index.js";
import { invokeCli } from "../pagination.js";
import * as z from "zod";

function capture(readAll: (signal?: AbortSignal) => Promise<string>) {
  let out = "",
    err = "";
  const io: CliIo = {
    stdout: {
      write: (s) => {
        out += s;
      },
    },
    stderr: {
      write: (s) => {
        err += s;
      },
    },
    stdin: { isTTY: false, readAll },
  };
  return {
    io,
    get out() {
      return out;
    },
    get err() {
      return err;
    },
  };
}

it("cancelling a pending pipe ends the CLI call even when its reader ignores the signal", async () => {
  let calls = 0;
  const cli = createCli({
    name: "pipe",
    tools: [
      defineTool({
        name: "read",
        run() {
          calls++;
          return { data: null };
        },
      }),
    ],
  });
  const ready = Promise.withResolvers<void>();
  const eof = Promise.withResolvers<string>();
  let received: AbortSignal | undefined;
  const log = capture((signal) => {
    received = signal;
    ready.resolve();
    return eof.promise;
  });
  const controller = new AbortController();
  const result = cli.execute(["read", "--json"], log.io, controller.signal);
  await ready.promise;
  controller.abort();
  try {
    expect(await Promise.race([result, Bun.sleep(100).then(() => "blocked")])).toBe(4);
    expect(received?.aborted).toBe(true);
    expect(JSON.parse(log.err).error).toMatchObject({ subtype: "cancelled", retryable: false });
  } finally {
    eof.resolve("{}");
    await result;
  }
  expect(calls).toBe(0);
  expect(log.out).toBe("");
});

it("maps reader rejection during cancellation to the CLI cancellation error", async () => {
  const cli = createCli({
    name: "pipe",
    tools: [defineTool({ name: "read", run: () => ({ data: null }) })],
  });
  const ready = Promise.withResolvers<void>();
  const controller = new AbortController();
  const log = capture(
    (signal) =>
      new Promise((_, reject) => {
        signal!.addEventListener("abort", () => reject(new Error("reader stopped")), {
          once: true,
        });
        ready.resolve();
      }),
  );
  const result = cli.execute(["read", "--json"], log.io, controller.signal);
  await ready.promise;
  controller.abort();
  expect(await result).toBe(4);
  expect(JSON.parse(log.err).error.subtype).toBe("cancelled");
});

it("reads a UTF-8 pipe with string decoding and keeps the CLI limit independent of the remote server", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
      import { readBoundedStdin } from "./input.ts";
      process.stdin.setEncoding("utf8");
      process.stdout.write(await readBoundedStdin());
    `,
    ],
    {
      cwd: import.meta.dir + "/..",
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 3000,
      env: { ...process.env, AI_KIT_MAX_INPUT_BYTES: "1024" },
    },
  );
  const input = JSON.stringify({ label: "测试".repeat(200) });
  child.stdin.write(input);
  child.stdin.end();
  expect(await child.exited).toBe(0);
  expect(await new Response(child.stdout).text()).toBe(input);
  expect(await new Response(child.stderr).text()).toBe("");
});

it("--all stops before requesting another page when the UTF-8 result budget is exceeded", async () => {
  let calls = 0;
  const row = "汉".repeat(3 * 1024 * 1024);
  const cli = createCli({
    name: "demo",
    tools: [
      defineTool({
        name: "list",
        input: z.object({ nextToken: z.string().optional() }),
        run() {
          calls++;
          return {
            data: [row],
            meta: { pagination: { complete: calls === 3, nextToken: String(calls) } },
          };
        },
      }),
    ],
  });
  const log = capture(async () => "");
  const code = await cli.execute(["list", "--json", "--all"], log.io);
  expect(code).toBe(2);
  expect(calls).toBe(2);
  expect(JSON.parse(log.err).error).toMatchObject({
    subtype: "payload_too_large",
    details: { param: "--all" },
  });
  expect(log.out.length).toBe(0);
});

it("--all counts commas, brackets and quotes at the exact UTF-8 boundary", async () => {
  const row = "汉".repeat((16 * 1024 * 1024 - 7) / 3);
  let suffix = "";
  const { runtime } = createCli({
    name: "demo",
    tools: [
      defineTool({
        name: "list",
        input: z.object({ nextToken: z.string().optional() }),
        run(_, { nextToken }) {
          return nextToken
            ? { data: [suffix], meta: { pagination: { complete: true } } }
            : { data: [row], meta: { pagination: { complete: false, nextToken: "2" } } };
        },
      }),
    ],
  });
  const collect = () => invokeCli(runtime, { tool: "list" }, 2);
  expect((await collect()).meta?.count).toBe(2);
  suffix = "a";
  await expect(collect()).rejects.toMatchObject({ subtype: "payload_too_large" });
});

it("SIGINT releases a real stdin pipe without waiting for the writer to close", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
    import { createCli, defineTool } from "./index.ts";
    const app = createCli({name: "cli", tools: [defineTool({name:"read",run:()=>({data:null})})]});
    setTimeout(() => process.kill(process.pid, "SIGINT"), 80);
    await app.run(["read", "--json"]);
  `,
    ],
    { cwd: import.meta.dir + "/..", stdin: "pipe", stderr: "pipe", stdout: "pipe", timeout: 3000 },
  );
  try {
    expect(await child.exited).toBe(4);
    expect(JSON.parse(await new Response(child.stderr).text()).error.subtype).toBe("cancelled");
  } finally {
    child.stdin.end();
  }
});

it("an explicit CLI input budget applies to inline JSON, file and pipe", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
   import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
   import {tmpdir} from 'node:os';
   import {join} from 'node:path';
   import {readInputDocument,readBoundedStdin} from './input.ts';
   const dir=mkdtempSync(join(tmpdir(),"ai-kit-limit-"));
   const path=join(dir,"input.json");
   const data=JSON.stringify({value:"汉".repeat(400)});
   const results=[];
   try{
     writeFileSync(path,data);
     for(const args of [[data],[undefined,path],["-",undefined,readBoundedStdin]]){
       try{await readInputDocument(...args);results.push("accepted");}
       catch(error){results.push(error.subtype);}
     }
     console.log(JSON.stringify(results));
   } finally{rmSync(dir,{recursive:true,force:true});}
  `,
    ],
    {
      cwd: import.meta.dir + "/..",
      env: { ...process.env, AI_KIT_CLI_MAX_INPUT_BYTES: "1024" },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 3000,
    },
  );
  child.stdin.write(JSON.stringify({ value: "汉".repeat(400) }));
  child.stdin.end();
  expect(await child.exited, await child.stderr.text()).toBe(0);
  expect(JSON.parse(await child.stdout.text())).toEqual(Array(3).fill("payload_too_large"));
});
