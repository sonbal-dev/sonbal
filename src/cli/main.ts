#!/usr/bin/env node
// The command line entry: wires the real terminal, browser and folders into runCli.
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { BRAND } from "../brand.js";
import { openUrl } from "../admin/open.js";
import { homeDir, paths } from "../core/paths.js";
import { Fail, runCli, type CliIo } from "./commands.js";

const MAX_SECRET_CHARS = 64 * 1024;

/** Reads a value typed on a terminal without echoing it. Enter ends it; Ctrl-C cancels; Backspace edits. */
function readHidden(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    let buf = "";
    process.stderr.write(prompt);
    stdin.setRawMode(true);
    stdin.setEncoding("utf8");
    stdin.resume();
    const done = (fn: () => void): void => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write("\n");
      fn();
    };
    const onData = (chunk: string): void => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return done(() => resolve(buf));
        if (ch === "\u0003") return done(() => reject(new Fail("Cancelled.")));
        if (ch === "\u007f" || ch === "\b") buf = buf.slice(0, -1);
        else if (ch >= " ") buf += ch;
      }
    };
    stdin.on("data", onData);
  });
}

/** Reads all of standard input as one value: a single line, without its line end. */
async function readPiped(): Promise<string> {
  process.stderr.write("reading the value from standard input...\n");
  let text = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    text += chunk as string;
    if (text.length > MAX_SECRET_CHARS) throw new Fail("The value on standard input is too long to be a key.");
  }
  return text.replace(/(\r?\n)+$/, "");
}

async function readSecret(prompt: string): Promise<string> {
  const value = process.stdin.isTTY ? await readHidden(prompt) : await readPiped();
  if (value === "") throw new Fail("No value was given.", ["Pipe the key in, or type it at the prompt."]);
  if (/[\r\n]/.test(value)) throw new Fail("The value has more than one line; a key is a single line.");
  return value;
}

/** Below the daemon's 4 MiB line limit, leaving room for the message around the text. */
const MAX_TEXT_CHARS = 3_000_000;

/** Reads all of standard input as text, unchanged. */
async function readText(): Promise<string> {
  if (process.stdin.isTTY) throw new Fail("Pipe the text into this command (it reads standard input).", [`echo some text | ${BRAND.cli} redaction-check`]);
  let text = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    text += chunk as string;
    if (text.length > MAX_TEXT_CHARS) throw new Fail(`The text on standard input is longer than ${MAX_TEXT_CHARS} characters; check it in parts.`);
  }
  return text;
}

/** A yes/no question on the terminal (the prompt on standard error, so --json output stays clean); yes only for y or yes. */
async function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return /^y(es)?$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}

const here = dirname(fileURLToPath(import.meta.url));
const io: CliIo = {
  paths: paths(homeDir()),
  env: process.env,
  cwd: process.cwd(),
  out: (t) => { process.stdout.write(t); },
  err: (t) => { process.stderr.write(t); },
  readSecret,
  readText,
  // Without a terminal there is nobody to ask: commands that need a confirmation then ask for --yes.
  ...(process.stdin.isTTY ? { confirm } : {}),
  open: openUrl,
  daemonPath: join(here, "daemon.mjs"),
  shimPath: join(here, "shim.mjs"),
  nodePath: process.execPath,
};

const code = await runCli(process.argv.slice(2), io);
// Exit once both streams have flushed, so piped output is never cut.
await new Promise<void>((r) => process.stdout.write("", () => r()));
await new Promise<void>((r) => process.stderr.write("", () => r()));
process.exit(code);
