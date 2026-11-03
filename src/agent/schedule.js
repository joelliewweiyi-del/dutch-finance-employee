// The daily run as a scheduled task. `fm agent schedule <books>` prints what it would register;
// with --install it registers it (Windows only; on macOS and Linux add the printed cron line).
import path from "node:path"
import crypto from "node:crypto"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"
import { loadBooks } from "./config.js"

const FM = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../bin/fm.js")

/** A word for sh: single-quoted, so $, backticks and spaces stay literal. */
const sh = (s) => `'${String(s).replace(/'/g, "'\\''")}'`

export function scheduleCommand(dir, { platform = process.platform, node = process.execPath } = {}) {
  const books = loadBooks(dir)
  const [hh, mm] = String(books.config.schedule).split(":")
  if (!/^\d{1,2}$/.test(hh || "") || !/^\d{2}$/.test(mm || "")) throw new Error(`schedule must be HH:MM, got "${books.config.schedule}"`)
  if (platform === "win32") {
    const q = (s) => s.replace(/'/g, "''")
    const argument = `"${FM}" agent run "${books.dir}"`
    // The folder's own id in the name, so two books folders called "books" get two tasks.
    const id = crypto.createHash("sha1").update(books.dir.toLowerCase()).digest("hex").slice(0, 8)
    return {
      kind: "powershell",
      text: [
        `$action = New-ScheduledTaskAction -Execute '${q(node)}' -Argument '${q(argument)}' -WorkingDirectory '${q(books.dir)}'`,
        `$trigger = New-ScheduledTaskTrigger -Daily -At '${hh.padStart(2, "0")}:${mm}'`,
        // StartWhenAvailable: a run missed while the computer slept starts at the next chance.
        `$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 1) -MultipleInstances IgnoreNew`,
        `Register-ScheduledTask -TaskName 'Finance agent (${q(path.basename(books.dir))} ${id})' -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null`,
      ].join("\n"),
    }
  }
  // In a crontab line a % ends the command, so it is escaped after the shell quoting.
  const line = `${sh(node)} ${sh(FM)} agent run ${sh(books.dir)} >> ${sh(path.join(books.dir, "agent.log"))} 2>&1`
  return { kind: "cron", text: `${Number(mm)} ${Number(hh)} * * * ${line.replace(/%/g, "\\%")}` }
}

export function installSchedule(dir) {
  const c = scheduleCommand(dir)
  if (c.kind !== "powershell") throw new Error(`add this line to your crontab (crontab -e):\n${c.text}`)
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", c.text], { encoding: "utf8" })
  if (r.status !== 0) throw new Error(`Register-ScheduledTask failed: ${(r.stderr || r.stdout).trim()}`)
  return c
}
