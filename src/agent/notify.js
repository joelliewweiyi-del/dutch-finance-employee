// Tell the person when the run needs them. The outbox file is always written; the other
// channels only point at it. A plugin with a notify(message) hook adds its own channel.
import fs from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"

/** Append this run's section to outbox/<date>.md. A second run on the same day never overwrites. */
export function writeOutbox(outbox, { today, time, errors, messages }) {
  fs.mkdirSync(outbox, { recursive: true })
  const file = path.join(outbox, `${today}.md`)
  const body = fs.existsSync(file) ? ["", `# Run of ${time}`, ""] : [`# Bookkeeping, ${today}`, ""]
  if (errors.length) body.push("## The run had errors", "", ...errors.map((x) => `- ${x}`), "")
  if (messages.length) body.push("## For you", "", ...messages.map((x) => `- ${x}`), "")
  fs.appendFileSync(file, body.join("\n") + "\n", "utf8")
  return file
}

/** One line for a desktop notification. */
export function headline({ errors, messages }) {
  const parts = []
  if (errors.length) parts.push(`${errors.length} error(s)`)
  if (messages.length) parts.push(`${messages.length} thing(s) for you`)
  return `Bookkeeping: ${parts.join(", ")}. See the outbox.`
}

/** A desktop notification on Windows, macOS or Linux. Returns false when it could not be shown. */
export function desktopNotify(title, text, { platform = process.platform, run = spawnSync } = {}) {
  const esc = (s) => s.replace(/'/g, "''")
  let r
  if (platform === "win32") {
    // A Windows toast through the built-in notification API, with PowerShell as the sender.
    const ps = `[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null
$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
$t = $xml.GetElementsByTagName('text'); $t.Item(0).InnerText = '${esc(title)}'; $t.Item(1).InnerText = '${esc(text)}'
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show([Windows.UI.Notifications.ToastNotification]::new($xml))`
    r = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8" })
  } else if (platform === "darwin") {
    r = run("osascript", ["-e", `display notification ${JSON.stringify(text)} with title ${JSON.stringify(title)}`], { encoding: "utf8" })
  } else {
    r = run("notify-send", [title, text], { encoding: "utf8" })
  }
  return !r.error && r.status === 0
}
