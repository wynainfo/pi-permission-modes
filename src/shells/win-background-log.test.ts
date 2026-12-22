/**
 * The log of a background shell.
 *
 * Git Bash (the MSYS2 runtime) cannot write the log file descriptor that Node
 * opened and handed over: the write fails with "Bad file descriptor", the
 * shell exits 1 and the log stays empty. The Windows launchers therefore give
 * the child pipes, and Node appends the bytes to the same log file.
 *
 * The launchers are driven the way the extension drives them: the shell comes
 * from pi's `getShellConfig()`, never from a hardcoded Git Bash path.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { backgroundStdio, type ShellLauncher, ShellManager } from "./shells.ts";

// The host launcher needs pi's SDK (it resolves the shell with
// getShellConfig); without the SDK there is no shell to start.
const hostLaunch = await (async () => {
  try {
    return await import("./host-launch.ts");
  } catch {
    return undefined;
  }
})();

const hostConfig = hostLaunch
  ? (() => {
      try {
        return hostLaunch.hostShellConfig();
      } catch {
        return undefined;
      }
    })()
  : undefined;

const skipSdk = hostLaunch ? false : "pi SDK not installed (run npm install)";
const skipWin = process.platform === "win32" ? false : "Windows-only: the Git Bash background log";
const skipShell = hostConfig ? false : "no bash shell found on this machine";
const skipTransport =
  hostConfig?.commandTransport === "stdin" ? "legacy WSL shell: the command travels over stdin, not this path" : false;

const until = async (cond: () => boolean, ms = 20_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
};

function harness() {
  const base = mkdtempSync(path.join(tmpdir(), "perm-bg-log-"));
  const manager = new ShellManager({
    baseDir: path.join(base, "shells"),
    cwd: base,
    maxConcurrent: 4,
    platform: "win32",
  });
  return { base, manager, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

// 给定日志描述符，选择后台 shell 的标准流时，Windows 用管道，其他平台保留原接线。
test("backgroundStdio: Windows hands the child pipes, elsewhere the log descriptor", () => {
  assert.deepEqual(backgroundStdio(7, "win32"), ["ignore", "pipe", "pipe"]);
  assert.deepEqual(backgroundStdio(7, "linux"), ["ignore", 7, 7]);
  assert.deepEqual(backgroundStdio(7, "darwin"), ["ignore", 7, 7]);
});

// 给定以管道启动的 shell，当两路标准流产生输出时，日志须包含完整的两路内容。
test("ShellManager: the output of a child with pipes is appended to the log", async () => {
  const h = harness();
  try {
    const launcher: ShellLauncher = async ({ command, cwd }) => {
      const child = spawn(process.execPath, ["-e", command], { cwd, stdio: ["ignore", "pipe", "pipe"] });
      child.unref();
      return { child, sandboxed: false };
    };
    const r = await h.manager.start("process.stdout.write('OUT\\n'); process.stderr.write('ERR\\n');", launcher);
    await until(() => h.manager.get(r.id)?.status === "exited");
    const rec = h.manager.get(r.id)!;
    assert.equal(rec.status, "exited");
    assert.equal(rec.exitCode, 0);
    // 两个管道独立到达，不能要求 stdout 和 stderr 的相对顺序。
    assert.deepEqual(readFileSync(r.logFile, "utf8").trimEnd().split("\n").sort(), ["ERR", "OUT"]);
  } finally {
    h.cleanup();
  }
});

// 给定含无效 UTF-8 的管道输出，当 ShellManager 记录日志时，必须保留原始字节。
test("ShellManager: the bytes of a piped output reach the log unchanged", async () => {
  const h = harness();
  try {
    const launcher: ShellLauncher = async ({ command, cwd }) => {
      const child = spawn(process.execPath, ["-e", command], { cwd, stdio: ["ignore", "pipe", "pipe"] });
      child.unref();
      return { child, sandboxed: false };
    };
    const bytes = Buffer.from([0x00, 0xff, 0xfe, 0x41, 0x0a]);
    const r = await h.manager.start(`process.stdout.write(Buffer.from([${[...bytes].join(",")}]));`, launcher);
    await until(() => h.manager.get(r.id)?.status === "exited");
    assert.equal(h.manager.get(r.id)?.exitCode, 0);
    assert.deepEqual(readFileSync(r.logFile), bytes);
  } finally {
    h.cleanup();
  }
});

// 给定 Windows 主机启动器，当 Git Bash 完成后台命令时，日志须保留两路输出，退出码须为 0。
test("Windows: a background shell through the host launcher writes its output to the log and keeps its exit code", { skip: skipSdk || skipWin || skipShell || skipTransport }, async () => {
  const h = harness();
  try {
    const launcher: ShellLauncher = async ({ command, cwd, logFd }) => {
      const child = hostLaunch!.launchHostShell({ command, cwd, logFd, env: { ...process.env } });
      return { child, sandboxed: false };
    };
    const r = await h.manager.start("echo OUT-LINE; echo ERR-LINE 1>&2; exit 7", launcher);
    await until(() => h.manager.get(r.id)?.status === "exited");
    const rec = h.manager.get(r.id)!;
    assert.equal(rec.status, "exited", `the shell did not finish: ${JSON.stringify(rec)}`);
    assert.equal(rec.exitCode, 7);
    const log = readFileSync(r.logFile, "utf8");
    assert.match(log, /OUT-LINE/);
    assert.match(log, /ERR-LINE/);
  } finally {
    h.cleanup();
  }
});
