/**
 * The host launcher for a background shell: no sandbox, the shell pi itself
 * would run.
 *
 * It lives here, apart from the extension wiring, so the Windows path can be
 * driven on its own: the shell comes from pi's `getShellConfig()` (never a
 * hardcoded Git Bash path) and the command travels the way pi's bash tool
 * sends it.
 */

import { type ChildProcess, spawn } from "node:child_process";
import * as piSdk from "@earendil-works/pi-coding-agent";
import { backgroundStdio } from "./shells.ts";

/** The shell pi resolved for this machine: the program, its arguments and how the command reaches it. */
export interface HostShellConfig {
  /** The shell program (Git Bash's bash.exe on Windows). */
  shell: string;
  /** The arguments the shell is started with. */
  args: string[];
  /** How the command reaches the shell: "env" (an environment variable), "stdin" (legacy WSL) or argv. */
  commandTransport?: string;
}

/** The shell pi resolves for this machine. */
export function hostShellConfig(): HostShellConfig {
  const sh = piSdk.getShellConfig();
  return { shell: sh.shell, args: [...sh.args], commandTransport: (sh as { commandTransport?: string }).commandTransport };
}

/** What a host shell needs to start. */
export interface HostShellLaunchOptions {
  /** The command the shell runs. */
  command: string;
  /** The working directory of the shell. */
  cwd: string;
  /** The log file descriptor of this shell (Windows does not use it: the output comes back through pipes). */
  logFd: number;
  /** The environment of the shell, already prepared by the caller. */
  env: NodeJS.ProcessEnv;
}

/**
 * Start a background shell on the host.
 *
 * Windows Git Bash carries the command in PI_BASH_COMMAND
 * (commandTransport "env"): bash parses its own command line with the
 * Cygwin runtime, which truncates long or multi-line commands, so pi
 * passes the command through the environment instead. Appending it to
 * argv there reaches a runner that expects the variable and exits 127.
 *
 * The output goes to pipes on Windows and to the log descriptor elsewhere
 * (see `backgroundStdio`): the MSYS2 runtime cannot write a descriptor that
 * Node inherited, and the log would stay empty.
 */
export function launchHostShell(opts: HostShellLaunchOptions): ChildProcess {
  const sh = hostShellConfig();
  const env = { ...opts.env };
  const args = [...sh.args];
  if (sh.commandTransport === "env") {
    // pi exports the variable's name in newer builds; older ones know only
    // the literal, so fall back to it.
    const commandEnvVar = (piSdk as { SHELL_COMMAND_ENV_VAR?: string }).SHELL_COMMAND_ENV_VAR ?? "PI_BASH_COMMAND";
    env[commandEnvVar] = opts.command;
  } else args.push(opts.command);
  const child = spawn(sh.shell, args, {
    cwd: opts.cwd,
    env,
    detached: process.platform !== "win32",
    windowsHide: true,
    stdio: backgroundStdio(opts.logFd),
  });
  child.unref();
  return child;
}
