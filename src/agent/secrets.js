// Secrets come from the environment or the operating system's credential store, never from a
// file in the books. Returns { user, secret } or null when nothing is stored.
import { spawnSync } from "node:child_process"

// Windows Credential Manager, through PowerShell. A generic credential stored with:
//   cmdkey /generic:<name> /user:<login> /pass:<secret>
const WINDOWS_READ = `
param([string]$Target)
Add-Type -Namespace CredRead -Name Native -MemberDefinition @'
[System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential, CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
public struct CREDENTIAL { public int Flags; public int Type; public string TargetName; public string Comment; public long LastWritten; public int CredentialBlobSize; public System.IntPtr CredentialBlob; public int Persist; public int AttributeCount; public System.IntPtr Attributes; public string TargetAlias; public string UserName; }
[System.Runtime.InteropServices.DllImport("advapi32.dll", SetLastError = true, CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
public static extern bool CredReadW(string target, int type, int flags, out System.IntPtr cred);
[System.Runtime.InteropServices.DllImport("advapi32.dll")]
public static extern void CredFree(System.IntPtr cred);
'@
$ptr = [System.IntPtr]::Zero
if (-not [CredRead.Native]::CredReadW($Target, 1, 0, [ref]$ptr)) { exit 0 }
try {
  $c = [System.Runtime.InteropServices.Marshal]::PtrToStructure($ptr, [type][CredRead.Native+CREDENTIAL])
  $s = [System.Runtime.InteropServices.Marshal]::PtrToStringUni($c.CredentialBlob, $c.CredentialBlobSize / 2)
  @{ user = $c.UserName; secret = $s } | ConvertTo-Json -Compress
} finally { [CredRead.Native]::CredFree($ptr) }
`

/**
 * The secret for `name`. Environment variables `<PREFIX>_USER` and `<PREFIX>_SECRET` win; the
 * prefix is the name in capitals with every other character as "_" (filing-machine:qonto ->
 * FILING_MACHINE_QONTO). Otherwise the Windows Credential Manager. On macOS and Linux only the
 * environment is supported for now.
 */
export function readSecret(name, { env = process.env, platform = process.platform, run = spawnSync } = {}) {
  const prefix = name.toUpperCase().replace(/[^A-Z0-9]/g, "_")
  if (env[`${prefix}_SECRET`]) return { user: env[`${prefix}_USER`] || "", secret: env[`${prefix}_SECRET`] }
  if (platform !== "win32") return null
  const r = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `& { ${WINDOWS_READ} } -Target '${name.replace(/'/g, "''")}'`], { encoding: "utf8" })
  if (r.error || r.status !== 0) throw new Error(`credential store: ${(r.error?.message || r.stderr || "").trim().slice(0, 200)}`)
  const out = (r.stdout || "").trim()
  return out ? JSON.parse(out) : null
}
