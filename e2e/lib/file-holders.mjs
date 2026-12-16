import { spawnSync } from 'node:child_process';

// Adaptateur natif Windows : les verrous de partage se diagnostiquent avec Restart Manager.
// RmProbe vient de la sonde manuelle ; une session enregistre tous les chemins ensemble.
const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Collections.Generic;
public static class RmProbe {
  [StructLayout(LayoutKind.Sequential)] struct RM_UNIQUE_PROCESS { public int dwProcessId; public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct RM_PROCESS_INFO {
    public RM_UNIQUE_PROCESS Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string strAppName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string strServiceShortName;
    public int ApplicationType; public uint AppStatus; public uint TSSessionId; [MarshalAs(UnmanagedType.Bool)] public bool bRestartable; }
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmStartSession(out uint h, int f, string key);
  [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint h);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmRegisterResources(uint h, uint nf, string[] files, uint na, RM_UNIQUE_PROCESS[] a, uint ns, string[] s);
  [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint h, out uint needed, ref uint n, [In, Out] RM_PROCESS_INFO[] info, ref uint reasons);
  static void Check(int rc) { if (rc != 0) throw new System.ComponentModel.Win32Exception(rc); }
  public static object[] Holders(string[] paths) {
    uint h; Check(RmStartSession(out h, 0, Guid.NewGuid().ToString()));
    try {
      Check(RmRegisterResources(h, (uint)paths.Length, paths, 0, null, 0, null));
      uint needed = 0, n = 0, r = 0;
      int rc = RmGetList(h, out needed, ref n, null, ref r);
      if (rc != 0 && rc != 234) Check(rc);
      if (needed == 0) return new object[0];
      var info = new RM_PROCESS_INFO[needed]; n = needed;
      Check(RmGetList(h, out needed, ref n, info, ref r));
      var list = new List<object>();
      for (int i = 0; i < n; i++) list.Add(new { pid = info[i].Process.dwProcessId, appName = info[i].strAppName });
      return list.ToArray();
    } finally { RmEndSession(h); }
  }
}
'@
$paths = [string[]]@(ConvertFrom-Json -InputObject $env:SS_E2E_HOLDER_PATHS)
$result = @(
  foreach ($holder in [RmProbe]::Holders($paths)) {
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$($holder.pid)" -ErrorAction SilentlyContinue
    $parent = if ($proc) { Get-CimInstance Win32_Process -Filter "ProcessId=$($proc.ParentProcessId)" -ErrorAction SilentlyContinue }
    [pscustomobject]@{
      pid = $holder.pid; name = $proc.Name; appName = $holder.appName
      commandLine = $proc.CommandLine; parentPid = $proc.ParentProcessId
      parentName = $parent.Name; created = if ($proc.CreationDate) { $proc.CreationDate.ToUniversalTime().ToString('o') } else { $null }
    }
  }
)
ConvertTo-Json -InputObject $result -Depth 4 -Compress
`;

export function isLockError(error) {
  return error?.code === 'EBUSY' || error?.code === 'EPERM';
}

export function fileHolders(paths, { platform = process.platform, run = spawnSync, timeoutMs = 15_000 } = {}) {
  if (platform !== 'win32') return null;
  try {
    const result = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', SCRIPT], {
      env: { ...process.env, SS_E2E_HOLDER_PATHS: JSON.stringify(paths) },
      encoding: 'utf8', timeout: timeoutMs, windowsHide: true,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr?.trim() || `Restart Manager: statut ${result.status}`);
    const holders = JSON.parse(result.stdout.replace(/^\uFEFF/, ''));
    if (!Array.isArray(holders)) throw new Error('Restart Manager: tableau JSON attendu');
    return holders;
  } catch (error) {
    return { error: String(error?.message ?? error) };
  }
}

export function withFileHolders(fn, paths = null) {
  const rethrow = error => {
    if (isLockError(error)) error.holders = fileHolders(paths ?? [error.path, error.dest].filter(Boolean));
    throw error;
  };
  try {
    const result = fn();
    return result && typeof result.then === 'function' ? Promise.resolve(result).catch(rethrow) : result;
  } catch (error) {
    return rethrow(error);
  }
}
