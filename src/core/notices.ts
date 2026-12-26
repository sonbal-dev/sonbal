/** Notices: an append-only log of things the user should know about, plus best-effort OS notifications. Never blocks. */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { BRAND } from "../brand.js";
import type { Paths } from "./paths.js";
import { runPowerShell } from "./powershell.js";
import type { Clock } from "./types.js";

export interface Notice { id: string; ts: string; kind: string; message: string; connector?: string }
// kinds used in stage 1: "secret_cross_connector" | "secret_new_host" | "secret_raw" | "connector_added" | "connector_invalid" | "config_invalid"
// stage 2: "approval_pending" (a trade waits for a decision in the admin page)
export type Notifier = (title: string, body: string) => Promise<void>;

const TOAST_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
$text = $xml.GetElementsByTagName('text')
$text.Item(0).AppendChild($xml.CreateTextNode($env:SB_TITLE)) | Out-Null
$text.Item(1).AppendChild($xml.CreateTextNode($env:SB_BODY)) | Out-Null
$appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show([Windows.UI.Notifications.ToastNotification]::new($xml))
`;

const RECENT_DAYS = 7;

export class Notices {
  constructor(private readonly p: Paths, private readonly clock: Clock, private readonly notifier: Notifier) {}

  async add(n: Omit<Notice, "id" | "ts">): Promise<Notice> {
    const notice: Notice = { id: randomUUID(), ts: new Date(this.clock.now()).toISOString(), ...n };
    await mkdir(dirname(this.p.notices), { recursive: true });
    await appendFile(this.p.notices, `${JSON.stringify(notice)}\n`, "utf8");
    try {
      void this.notifier(BRAND.product, notice.message).catch(() => {});
    } catch { /* a notifier that throws synchronously must not fail add */ }
    return notice;
  }

  /** Those of the last RECENT_DAYS days, newest first, without their ids: what an AI asking for the status is told. */
  recent(limit: number): Array<Omit<Notice, "id">> {
    const from = this.clock.now() - RECENT_DAYS * 86_400_000;
    return this.list(limit).filter((n) => Date.parse(n.ts) >= from).map(({ id: _id, ...n }) => n);
  }

  /** Newest first. Unreadable lines are skipped. */
  list(limit = 50): Notice[] {
    if (!existsSync(this.p.notices)) return [];
    const out: Notice[] = [];
    for (const line of readFileSync(this.p.notices, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line) as Notice); } catch { /* skip corrupt line */ }
    }
    return out.reverse().slice(0, Math.max(0, limit));
  }
}

function run(file: string, args: string[], env?: Record<string, string>): Promise<void> {
  return new Promise((resolve) => {
    try {
      execFile(file, args, { timeout: 5000, windowsHide: true, env: { ...process.env, ...env } }, () => resolve());
    } catch { resolve(); }
  });
}

/** Best-effort desktop notification. Failures and timeouts are ignored; never rejects. */
export function osNotifier(platform: NodeJS.Platform = process.platform): Notifier {
  return async (title, body) => {
    try {
      if (platform === "win32") {
        await runPowerShell(TOAST_SCRIPT, { env: { SB_TITLE: title, SB_BODY: body }, timeoutMs: 5000 });
      } else if (platform === "darwin") {
        await run("osascript", ["-e", 'display notification (system attribute "SB_BODY") with title (system attribute "SB_TITLE")'], { SB_TITLE: title, SB_BODY: body });
      } else if (platform === "linux") {
        await run("notify-send", [title, body]);
      }
    } catch { /* ignore */ }
  };
}
