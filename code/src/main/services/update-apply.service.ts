export interface ApplyUpdateScriptOptions {
  /** 等待退出的当前应用主进程 PID */
  waitPid: number
  /** 已解压并校验通过的增量文件暂存目录 */
  stageDir: string
  /** 安装根目录（resources 的上一级目录） */
  installRoot: string
  /** 相对安装根目录的待覆盖文件（正斜杠） */
  files: string[]
  /** 相对安装根目录的待删除文件（正斜杠） */
  deleted?: string[]
  /** 更新后启动的可执行文件 */
  executablePath: string
  /** 应用日志路径 */
  logPath: string
}

export interface UpdateHelperCommand {
  command: string
  args: string[]
}

/** 生成通过 WScript 隐藏启动更新助手的 VBScript，避免出现任何 PowerShell 控制台窗口。 */
export function buildUpdateLauncherVbs(): string {
  return [
    'Set sh = CreateObject("WScript.Shell")',
    'q = Chr(34)',
    'ps = WScript.Arguments(0)',
    'script = WScript.Arguments(1)',
    'cmd = q & ps & q & " -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File " & q & script & q',
    'WScript.Quit sh.Run(cmd, 0, True)'
  ].join('\r\n') + '\r\n'
}

/**
 * 构造“脱离主进程”启动更新助手的命令。
 *
 * Electron 在 Windows 上会把主进程及其子进程放进同一个 Job 对象，主进程退出时
 * Job 关闭会连带终止所有仍在运行的子进程（即使 spawn 时设置了 detached: true，
 * 甚至直接 process.exit 也无法避免）。因此不能直接 spawn PowerShell：
 * 这里先用 `cmd /c start "" /b` 让 cmd 通过 `start` 创建真正独立的更新助手，
 * cmd 自身立即退出；主进程稍后退出时更新助手不会再被连带杀掉。
 */
export function buildUpdateHelperCommand(opts: {
  powershellPath: string
  scriptPath: string
  /** 可选的 VBScript 启动器路径；提供时通过 GUI 子系统的 wscript 启动，彻底避免控制台窗口 */
  launcherPath?: string
  /** 命令解释器路径，默认取 ComSpec，便于测试注入 */
  command?: string
}): UpdateHelperCommand {
  if (opts.launcherPath) {
    return {
      command: opts.command || process.env.ComSpec || 'cmd.exe',
      args: [
        '/d',
        '/c',
        'start',
        '""',
        '/b',
        'wscript.exe',
        '//B',
        '//Nologo',
        opts.launcherPath,
        opts.powershellPath,
        opts.scriptPath
      ]
    }
  }
  return {
    command: opts.command || process.env.ComSpec || 'cmd.exe',
    args: [
      '/d',
      '/c',
      'start',
      '""',
      '/b',
      opts.powershellPath,
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle',
      'Hidden',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      opts.scriptPath
    ]
  }
}

function psQuote(value: string): string {
  return `'${String(value).replace(/'/g, "''")}'`
}

function psRelative(value: string): string {
  return value.replace(/\//g, '\\')
}

/**
 * 生成重启助手 PowerShell 脚本（UTF-8 BOM 文件）。
 * 助手等待当前进程退出后，把暂存目录中校验通过的文件复制到安装目录并删除废弃文件，
 * 最后重新启动应用（应用启动时读取一次性自动登录标记直接进入主界面）。
 */
export function buildApplyUpdateScript(opts: ApplyUpdateScriptOptions): string {
  const files = Array.from(new Set(opts.files.map(psRelative))).filter(Boolean)
  const deleted = Array.from(new Set((opts.deleted || []).map(psRelative))).filter(Boolean)
  const lines = [
    'param([switch]$Elevated)',
    "$ErrorActionPreference = 'Stop'",
    `$log = ${psQuote(opts.logPath)}`,
    "function Write-Log([string]$m) { try { Add-Content -LiteralPath $log -Value ('[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m) -Encoding UTF8 } catch {} }",
    `$stage = ${psQuote(opts.stageDir)}`,
    `$root = ${psQuote(opts.installRoot)}`,
    `$exe = ${psQuote(opts.executablePath)}`,
    `$files = @(${files.map(psQuote).join(', ')})`,
    `$deleted = @(${deleted.map(psQuote).join(', ')})`,
    "Write-Log 'update helper started'",
    'try {',
    '  if (-not $Elevated) {',
    `    try { Wait-Process -Id ${Math.max(0, Math.floor(opts.waitPid))} -Timeout 45 -ErrorAction SilentlyContinue } catch {}`,
    '    Start-Sleep -Milliseconds 900',
    '    $writable = $false',
    '    try {',
    "      $probe = Join-Path -Path $root -ChildPath ('.qs-write-test-' + [guid]::NewGuid().ToString('N'))",
    "      [System.IO.File]::WriteAllText($probe, '')",
    '      Remove-Item -LiteralPath $probe -Force -ErrorAction SilentlyContinue',
    '      $writable = $true',
    '    } catch { $writable = $false }',
    '    if (-not $writable) {',
    "      Write-Log 'install directory requires elevation'",
    '      try {',
    "        $vbs = Join-Path (Split-Path -Parent $PSCommandPath) 'elevate-apply-update.vbs'",
    "        $vbsContent = @'",
    'Set sh = CreateObject("WScript.Shell")',
    'cmd = "powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File """ & WScript.Arguments(0) & """ -Elevated"',
    'WScript.Quit sh.Run(cmd, 0, True)',
    "'@",
    '        [System.IO.File]::WriteAllText($vbs, $vbsContent, (New-Object System.Text.ASCIIEncoding))',
    "        $wscript = Join-Path $env:SystemRoot 'System32\\wscript.exe'",
    "        $elev = Start-Process -FilePath $wscript -Verb RunAs -ArgumentList ('\"' + $vbs + '\"'), ('\"' + $PSCommandPath + '\"') -Wait -PassThru -WindowStyle Hidden",
    '        Remove-Item -LiteralPath $vbs -Force -ErrorAction SilentlyContinue',
    '        if ($elev -and $elev.ExitCode -eq 0) { exit 0 }',
    "        Write-Log 'hidden elevation helper failed; trying direct elevation'",
    "        $argLine = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File \"' + $PSCommandPath + '\" -Elevated'",
    "        $elev2 = Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList $argLine -Wait -PassThru -WindowStyle Hidden",
    '        if ($elev2 -and $elev2.ExitCode -eq 0) { exit 0 }',
    "        Write-Log 'elevation not completed'",
    '      } catch {',
    "        Write-Log ('elevation failed: ' + $_.Exception.Message)",
    '      }',
    '    }',
    '  }',
    '  foreach ($rel in $files) {',
    '    $from = Join-Path -Path $stage -ChildPath $rel',
    '    $to = Join-Path -Path $root -ChildPath $rel',
    '    $dir = Split-Path -Parent $to',
    '    if ($dir) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }',
    '    $copied = $false',
    '    for ($i = 0; $i -lt 40; $i++) {',
    '      try { Copy-Item -LiteralPath $from -Destination $to -Force -ErrorAction Stop; $copied = $true; break }',
    '      catch { Start-Sleep -Milliseconds 250 }',
    '    }',
    '    if (-not $copied) { throw "copy failed: $rel" }',
    '    Write-Log ("copied " + $rel)',
    '  }',
    '  foreach ($rel in $deleted) {',
    '    $to = Join-Path -Path $root -ChildPath $rel',
    '    if (Test-Path -LiteralPath $to) {',
    '      Remove-Item -LiteralPath $to -Force -ErrorAction SilentlyContinue',
    '      Write-Log ("deleted " + $rel)',
    '    }',
    '  }',
    "  Write-Log 'launching app'",
    '  Start-Process -FilePath $exe -WorkingDirectory $root',
    "  Write-Log 'done'",
    '} catch {',
    '  Write-Log ("ERROR: " + $_.Exception.Message)',
    '  try { Start-Process -FilePath $exe -WorkingDirectory $root } catch {}',
    '} finally {',
    '  try { Start-Sleep -Milliseconds 500; Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue } catch {}',
    '}'
  ]
  return '\uFEFF' + lines.join('\r\n') + '\r\n'
}
