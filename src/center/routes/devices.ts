import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TLSSocket } from "node:tls";
import { z } from "zod";
import type { CenterStore } from "../store.js";
import { DeviceRegistry, NOTE_MAX_CHARS, validInstallCode, type DeviceOptions } from "../devices.js";
import { decodeSegment, json, readBody } from "../http-helpers.js";
import { PRODUCT_NAME } from "../../shared/product.js";
import { declaredWorkspaces, type SessionIndex, type SessionSync } from "../sessions.js";
import { readWorkerRelease, sendWorkerRelease } from "../worker-release.js";
import type { WorkerUpdates } from "../worker-updates.js";
import type { WorkerRelease, WorkerUpdateResultBody } from "../../protocol/worker-ws.js";

/**
 * One-click device deployment.
 *
 * Console (web session or CLI token):
 *   POST /console/devices/enroll                {deviceName, autoPlugins, allowProfile, allowBrief}
 *   POST /console/devices/:id/summaries/refresh {workspace?}; (re)build project summaries
 *   POST /console/devices/:id/note              {note}; empty clears it
 *   POST /console/devices/:id/sessions/sync     sync the session lists now
 *   POST /console/devices/:id/sessions/settings {autoSync?, indexNewProjects?}
 *   POST /console/devices/:id/worker/check      compare the Worker with the center's release
 *   POST /console/devices/:id/worker/settings   {autoCheck}
 *   POST /console/devices/:id/worker/update     replace the Worker with the center's release
 *   DELETE /console/devices/:id                 remove a device and revoke its token
 *   POST /console/devices/:id/delete            same (for browsers/clients that prefer POST)
 *
 * Public, gated by a valid one-time install code (never by a session):
 *   GET  /install/:code             POSIX install script
 *   GET  /install/:code/ps1         Windows PowerShell install script
 *   GET  /install/:code/worker      the Worker release bundle (one file for every OS, run with Node.js 24+)
 *   POST /install/:code/redeem      consumes the code, returns the worker env file (or JSON with ?format=json)
 */

const enrollSchema = z.strictObject({
  deviceName: z.string().trim().min(1).max(80),
  autoPlugins: z.boolean(),
  allowProfile: z.boolean(),
  allowBrief: z.boolean(),
});

const noteSchema = z.strictObject({ note: z.string().max(NOTE_MAX_CHARS) });
const syncSettingsSchema = z.strictObject({ autoSync: z.boolean().optional(), indexNewProjects: z.boolean().optional() });
const updateSettingsSchema = z.strictObject({ autoCheck: z.boolean() });
const refreshSchema = z.strictObject({ workspace: z.string().min(1).max(4096).optional() });

export function defaultReleaseDir(): string {
  return path.resolve(fileURLToPath(new URL("../../release/", import.meta.url)));
}

function trustProxy(): boolean {
  const raw = process.env.SUPERAGENT_TRUST_PROXY?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

function validHost(raw: string): string | null {
  const candidate = raw.trim();
  if (!candidate || !/^(?:[a-zA-Z0-9.-]+|\[[0-9a-fA-F:]+\])(?::\d{1,5})?$/.test(candidate)) return null;
  try {
    const parsed = new URL(`http://${candidate}`);
    if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== "/") return null;
    const portMatch = /:(\d+)$/.exec(candidate);
    if (portMatch) {
      const port = Number(portMatch[1]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    }
    return candidate;
  } catch {
    return null;
  }
}

/** The URL a remote device should use to reach this center. */
export function publicOrigin(req: IncomingMessage): string {
  const configured = process.env.SUPERAGENT_PUBLIC_URL?.trim();
  if (configured) {
    let parsed: URL;
    try {
      parsed = new URL(configured);
    } catch {
      throw new Error("SUPERAGENT_PUBLIC_URL must be a valid http: or https: URL");
    }
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password ||
        parsed.search || parsed.hash) {
      throw new Error("SUPERAGENT_PUBLIC_URL must be an http: or https: origin without credentials, query or fragment");
    }
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  }
  const trusted = trustProxy();
  const forwardedProto = trusted ? String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim() : "";
  const proto = forwardedProto === "https" || forwardedProto === "http"
    ? forwardedProto
    : req.socket instanceof TLSSocket ? "https" : "http";
  const forwardedHost = trusted ? String(req.headers["x-forwarded-host"] ?? "").split(",")[0] : "";
  const directHost = String(req.headers.host ?? "").split(",")[0];
  const host = (trusted ? validHost(forwardedHost) : null) ?? validHost(directHost) ?? "127.0.0.1";
  return `${proto}://${host}`;
}

/** Single-quote for POSIX sh. Values here are server-generated, but quote anyway. */
function sq(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Single-quote for PowerShell. */
function psq(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function installCommand(origin: string, code: string): string {
  return `curl -fsSL ${sq(`${origin}/install/${code}`)} | sh`;
}

export function installPs1Command(origin: string, code: string): string {
  return `powershell -ExecutionPolicy Bypass -Command "irm ${psq(`${origin}/install/${code}/ps1`)} | iex"`;
}

/**
 * The same install as a request to hand to a coding agent already running on
 * the device (Claude Code, Codex, …). It names the platform install commands,
 * says what they do so the agent can explain it, and asks the agent to stop
 * rather than improvise when something fails.
 */
export function installAgentPrompt(origin: string, code: string, deviceName: string, options: DeviceOptions, productName = PRODUCT_NAME): string {
  const quotedUrl = sq(`${origin}/install/${code}`);
  const psUrl = psq(`${origin}/install/${code}/ps1`);
  const posixCmd = installCommand(origin, code);
  const winCmd = installPs1Command(origin, code);
  const lines = [
    `请帮我把这台电脑接入「${productName}」，设备名称是「${deviceName.replace(/[\r\n]/g, " ")}」。`,
    "",
    "步骤（Linux / macOS）：",
    `1. 先下载并阅读安装脚本，确认它只做下面说的事：curl -fsSL ${quotedUrl}`,
    `2. 确认无误后执行安装（这一步会消耗一次性安装码，只能运行一次）：${posixCmd}`,
    "3. 把脚本最后几行输出告诉我；如果装成了后台服务，再用脚本提示的命令确认它在运行。",
    "",
    "步骤（Windows PowerShell）：",
    `1. 先下载并阅读安装脚本：irm ${psUrl}`,
    `2. 确认无误后执行安装（会消耗一次性安装码）：${winCmd}`,
    "3. 把最后几行输出告诉我。",
    "",
    "脚本需要本机已装 Node.js 24 或更高版本；没有的话停下来告诉我。" +
      "脚本会做的事：在 ~/.superagent-worker（Windows 为 %USERPROFILE%\\.superagent-worker）下载 Worker 程序、领取这台设备的凭据（保存在 worker.env / worker.env.json），" +
      "注册为开机自启的用户服务（Linux 用 systemd，macOS 用 launchd，Windows 用交互式登录任务计划程序，都不可用时在后台运行），不需要 sudo / 管理员权限。",
  ];
  if (!options.autoPlugins) {
    lines.push("用户关闭了自动发现已有项目：安装后请提醒我在设备设置中手动安装插件，并在 worker.env（Windows 为 worker.env.json）里按需设置 SUPERAGENT_WORKSPACES（允许使用的项目目录）和 SUPERAGENT_CLAUDE_BIN（如果 claude 不在 PATH 中），然后重启服务。");
  }
  lines.push(
    "",
    "注意：",
    "- 只运行上面这个地址的脚本，不要改写它，也不要换用别的安装方式。",
    "- 安装码 15 分钟内有效。如果提示安装码无效或已过期，停下来告诉我，我会重新生成，不要重试或绕过。",
    "- 不要把 worker.env / worker.env.json 的内容（设备凭据）贴到对话里。",
  );
  return lines.join("\n");
}

export function installPs1Script(origin: string, code: string, deviceName: string, options: DeviceOptions): string {
  const safeName = deviceName.replace(/[\r\n]/g, " ");
  const manualNote = options.autoPlugins
    ? ""
    : "Write-Host '提示：你关闭了自动发现已有项目。插件请在工作台「设备设置」中手动安装；如需指定目录，可在 $SaHome\\worker.env.json 中设置 SUPERAGENT_WORKSPACES 与 SUPERAGENT_CLAUDE_BIN，然后重启任务 SuperagentWorker。'";
  const lines = [
    `# Superagent worker installer for ${safeName}.`,
    "# One-time: the install code is consumed when this script redeems it.",
    "$ErrorActionPreference = 'Stop'",
    `$Center = ${psq(origin)}`,
    `$Code = ${psq(code)}`,
    "$SaHome = if ($env:SUPERAGENT_HOME) { $env:SUPERAGENT_HOME } else { Join-Path $HOME '.superagent-worker' }",
    "$Workspace = if ($env:SUPERAGENT_WORKSPACE) { $env:SUPERAGENT_WORKSPACE } else { $HOME }",
    "$BinDir = Join-Path $SaHome 'bin'",
    "$StateDir = Join-Path $SaHome 'state'",
    "$Bin = Join-Path $BinDir 'superagent-worker.mjs'",
    "$EnvFile = Join-Path $SaHome 'worker.env.json'",
    "$StartScript = Join-Path $BinDir 'start.ps1'",
    "$LaunchVbs = Join-Path $BinDir 'launch.vbs'",
    "",
    "$NodeCmd = Get-Command node -ErrorAction SilentlyContinue",
    "if (-not $NodeCmd) { throw '需要 Node.js 24 或更高版本，未找到 node。' }",
    "$Node = $NodeCmd.Source",
    "$NodeVerText = (& $Node --version).Trim().TrimStart('v')",
    "$NodeMajor = [int]($NodeVerText.Split('.')[0])",
    "if ($NodeMajor -lt 24) { throw \"需要 Node.js 24 或更高版本，当前为 v$NodeVerText。\" }",
    "",
    "Write-Host \"==> 使用 Node v$NodeVerText ($Node)\"",
    "New-Item -ItemType Directory -Force -Path $SaHome, $BinDir, $StateDir | Out-Null",
    "",
    "Write-Host '==> 下载 Worker 程序'",
    "$TmpBin = \"$Bin.tmp\"",
    "Invoke-WebRequest -UseBasicParsing -Uri \"$Center/install/$Code/worker\" -OutFile $TmpBin",
    "Move-Item -Force -Path $TmpBin -Destination $Bin",
    "",
    "Write-Host '==> 领取设备凭据'",
    "$Creds = Invoke-RestMethod -Method Post -Uri \"$Center/install/$Code/redeem?format=json\"",
    "try {",
    "  Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and ($_.CommandLine -like \"*$Bin*\" -or $_.CommandLine -like \"*$StartScript*\" -or $_.CommandLine -like \"*$LaunchVbs*\") } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
    "} catch { }",
    "Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path $StateDir 'worker-journal.db'), (Join-Path $StateDir 'worker-journal.db-wal'), (Join-Path $StateDir 'worker-journal.db-shm')",
    "$Config = [ordered]@{",
    "  SUPERAGENT_URL = [string]$Creds.url",
    "  SUPERAGENT_WORKER_ID = [string]$Creds.workerId",
    "  SUPERAGENT_WORKER_TOKEN = [string]$Creds.workerToken",
    "  SUPERAGENT_AUTO_PLUGINS = if ($Creds.autoPlugins) { '1' } else { '0' }",
    "  SUPERAGENT_ALLOW_BRIEF = if ($Creds.allowBrief) { '1' } else { '0' }",
    "  SUPERAGENT_WORKSPACE = $Workspace",
    "  SUPERAGENT_STATE_DIR = $StateDir",
    "}",
    "$Json = $Config | ConvertTo-Json -Depth 4",
    "[System.IO.File]::WriteAllText($EnvFile, $Json + \"`n\", (New-Object System.Text.UTF8Encoding($false)))",
    "try {",
    "  $Who = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name",
    "  & icacls $EnvFile /inheritance:r /grant:r \"${Who}:(R,W)\" | Out-Null",
    "} catch { }",
    "",
    "$StartLines = @(",
    "  \"`$ErrorActionPreference = 'Continue'\",",
    "  \"`$SaHome = Split-Path -Parent `$PSScriptRoot\",",
    "  \"`$Bin = Join-Path `$PSScriptRoot 'superagent-worker.mjs'\",",
    "  \"`$EnvFile = Join-Path `$SaHome 'worker.env.json'\",",
    "  \"`$LogFile = Join-Path `$SaHome 'worker.log'\",",
    "  \"`$Node = (Get-Command node).Source\",",
    "  \"`$env:SUPERAGENT_SERVICE_MANAGED = '1'\",",
    "  \"while (`$true) {\",",
    "  \"  try {\",",
    "  \"    `$Cfg = Get-Content -Raw -Path `$EnvFile | ConvertFrom-Json\",",
    "  \"    foreach (`$p in `$Cfg.PSObject.Properties) { [System.Environment]::SetEnvironmentVariable(`$p.Name, [string]`$p.Value, 'Process') }\",",
    "  \"  } catch { Add-Content -Path `$LogFile -Value ('Failed to read worker.env.json: ' + `$_) }\",",
    "  \"  & `$Node --use-system-ca `$Bin run 2>&1 | ForEach-Object { Add-Content -Path `$LogFile -Value ([string]`$_) -Encoding UTF8 }\",",
    "  \"  `$code = `$LASTEXITCODE\",",
    "  \"  if (`$code -eq 0) { break }\",",
    "  \"  if (`$code -eq 75) { Start-Sleep -Seconds 1 } else { Start-Sleep -Seconds 5 }\",",
    "  \"}\"",
    ")",
    "[System.IO.File]::WriteAllLines($StartScript, $StartLines, (New-Object System.Text.UTF8Encoding($false)))",
    "$VbsLines = @(",
    "  'Set fso = CreateObject(\"Scripting.FileSystemObject\")',",
    "  'dir = fso.GetParentFolderName(WScript.ScriptFullName)',",
    "  'cmd = \"powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File \"\"\" & dir & \"\\start.ps1\"\"\"',",
    "  'CreateObject(\"WScript.Shell\").Run cmd, 0, False'",
    ")",
    "[System.IO.File]::WriteAllLines($LaunchVbs, $VbsLines, (New-Object System.Text.UTF8Encoding($false)))",
    "",
    "if ($env:SUPERAGENT_NO_SERVICE -eq '1') {",
    "  Write-Host \"==> 已跳过任务计划注册；运行 wscript.exe //B //NoLogo `\"$LaunchVbs`\" 静默启动 Worker\"",
    "} else {",
    "  $WscriptArgs = \"//B //NoLogo `\"$LaunchVbs`\"\"",
    "  try {",
    "    $TaskName = 'SuperagentWorker'",
    "    $Action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument $WscriptArgs",
    "    $Trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME",
    "    $Principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited",
    "    $Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)",
    "    try { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue } catch { }",
    "    Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Principal $Principal -Settings $Settings -Force | Out-Null",
    "    Start-ScheduledTask -TaskName $TaskName",
    "    Write-Host \"==> 已注册后台任务计划 SuperagentWorker 并启动（日志：$SaHome\\worker.log）\"",
    "  } catch {",
    "    $RunKey = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'",
    "    $AutoStartOk = $false",
    "    try {",
    "      if (-not (Test-Path $RunKey)) { New-Item -Path $RunKey -Force | Out-Null }",
    "      Set-ItemProperty -Path $RunKey -Name 'SuperagentWorker' -Value \"wscript.exe $WscriptArgs\"",
    "      $AutoStartOk = $true",
    "    } catch { }",
    "    Start-Process -FilePath 'wscript.exe' -ArgumentList $WscriptArgs",
    "    if ($AutoStartOk) {",
    "      Write-Host \"==> 非管理员模式：已注册当前用户登录静默自启（HKCU\\...\\Run）并后台启动（日志：$SaHome\\worker.log）\"",
    "    } else {",
    "      Write-Host \"==> 任务计划与用户自启注册均失败，已改为静默后台启动（日志：$SaHome\\worker.log）\"",
    "    }",
    "  }",
    "}",
    ...(manualNote ? [manualNote] : []),
    "Write-Host '==> 完成！回到工作台即可看到这台设备上线。'",
  ];
  return lines.join("\n") + "\n";
}

export function installScript(origin: string, code: string, deviceName: string, options: DeviceOptions): string {
  const manualNote = options.autoPlugins
    ? ""
    : `echo "提示：你关闭了自动发现已有项目。插件请在工作台「设备设置」中手动安装；如需指定目录，可在 \$SA_HOME/worker.env 中按需设置 SUPERAGENT_WORKSPACES 与 SUPERAGENT_CLAUDE_BIN，然后重启服务。"`;
  return `#!/bin/sh
# Superagent worker installer for ${deviceName.replace(/[\r\n]/g, " ")}.
# One-time: the install code is consumed when this script redeems it.
set -eu
CENTER=${sq(origin)}
CODE=${sq(code)}
SA_HOME="\${SUPERAGENT_HOME:-$HOME/.superagent-worker}"
WORKSPACE="\${SUPERAGENT_WORKSPACE:-$HOME}"

q() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\\\\\''/g")"; }
say() { printf '\\033[1m==>\\033[0m %s\\n' "$*"; }
die() { printf '\\033[31m错误：\\033[0m %s\\n' "$*" >&2; exit 1; }
command -v curl >/dev/null 2>&1 || die "需要 curl"

case "$(uname -s)" in
  Linux) OS=linux ;;
  Darwin) OS=darwin ;;
  *) OS=other ;;
esac
NODE=$(command -v node 2>/dev/null) || die "需要 Node.js 24 或更高版本，请先安装：https://nodejs.org"
NODE_MAJOR=$("$NODE" -p 'process.versions.node.split(".")[0]')
[ "$NODE_MAJOR" -ge 24 ] || die "需要 Node.js 24 或更高版本（当前 $("$NODE" -v)）"

mkdir -p "$SA_HOME/bin" "$SA_HOME/state"
chmod 700 "$SA_HOME"
BIN="$SA_HOME/bin/superagent-worker.mjs"

say "下载 Worker"
curl -fsSL "$CENTER/install/$CODE/worker" -o "$BIN.tmp" || die "下载 Worker 失败"
chmod 755 "$BIN.tmp"
mv "$BIN.tmp" "$BIN"
RUN="\\"$NODE\\" --use-system-ca \\"$BIN\\""

say "领取设备凭据"
curl -fsS -X POST "$CENTER/install/$CODE/redeem" -o "$SA_HOME/worker.env.tmp" || die "安装码无效或已过期，请在工作台重新生成"
{
  cat "$SA_HOME/worker.env.tmp"
  echo "SUPERAGENT_WORKSPACE=$(q "$WORKSPACE")"
  echo "SUPERAGENT_STATE_DIR=$(q "$SA_HOME/state")"
  echo "PATH=$(q "$PATH")"
  if CLAUDE_BIN=$(command -v claude 2>/dev/null); then echo "SUPERAGENT_CLAUDE_BIN=$(q "$CLAUDE_BIN")"; fi
} > "$SA_HOME/worker.env"
rm -f "$SA_HOME/worker.env.tmp"
chmod 600 "$SA_HOME/worker.env"
rm -f "$SA_HOME/state/worker-journal.db" "$SA_HOME/state/worker-journal.db-wal" "$SA_HOME/state/worker-journal.db-shm"

cat > "$SA_HOME/bin/start" <<EOF
#!/bin/sh
set -a
. "$SA_HOME/worker.env"
set +a
exec $RUN run
EOF
chmod 755 "$SA_HOME/bin/start"

if [ "\${SUPERAGENT_NO_SERVICE:-0}" = 1 ]; then
  say "已跳过服务安装；运行 /bin/sh \"$SA_HOME/bin/start\" 启动 Worker"
elif [ "$OS" = linux ] && command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  UNIT_DIR="\${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
  mkdir -p "$UNIT_DIR"
  cat > "$UNIT_DIR/superagent-worker.service" <<EOF
[Unit]
Description=Superagent worker
After=network-online.target

[Service]
ExecStart=/bin/sh "$SA_HOME/bin/start"
Environment=SUPERAGENT_SERVICE_MANAGED=1
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable --now superagent-worker.service >/dev/null
  systemctl --user restart superagent-worker.service
  loginctl enable-linger "$(id -un)" >/dev/null 2>&1 || true
  say "已作为 systemd 用户服务启动（systemctl --user status superagent-worker）"
elif [ "$OS" = darwin ]; then
  PLIST="$HOME/Library/LaunchAgents/com.superagent.worker.plist"
  mkdir -p "$HOME/Library/LaunchAgents"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.superagent.worker</string>
  <key>ProgramArguments</key><array><string>/bin/sh</string><string>$SA_HOME/bin/start</string></array>
  <key>EnvironmentVariables</key><dict><key>SUPERAGENT_SERVICE_MANAGED</key><string>1</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$SA_HOME/worker.log</string>
  <key>StandardErrorPath</key><string>$SA_HOME/worker.log</string>
</dict></plist>
EOF
  launchctl unload "$PLIST" >/dev/null 2>&1 || true
  launchctl load -w "$PLIST"
  say "已作为 launchd 服务启动（日志：$SA_HOME/worker.log）"
else
  nohup /bin/sh "$SA_HOME/bin/start" >> "$SA_HOME/worker.log" 2>&1 &
  say "已在后台启动（日志：$SA_HOME/worker.log）；重启电脑后需重新运行 $SA_HOME/bin/start"
fi
${manualNote}
say "完成！回到工作台即可看到这台设备上线。"
`;
}

export interface DeviceRouteContext {
  store: CenterStore;
  devices: DeviceRegistry;
  releaseDir: string;
  refreshConsole(): void;
  /** Queue project summary builds (all declared projects by default); returns the ones queued. */
  requestSummaries(workerId: string, workspaces?: string[]): string[];
  /** A build of this project is queued or running. */
  summaryBusy(workerId: string, workspace: string): boolean;
  sessionIndex?: SessionIndex;
  /** Created after the worker hub, hence lazy. */
  sessionSync?: () => SessionSync;
  workerUpdates?: WorkerUpdates;
  /** Ask an online Worker to install a release (the worker hub). */
  updateWorker?(workerId: string, release: WorkerRelease): Promise<WorkerUpdateResultBody>;
  /** True for workers configured statically via environment variables. */
  isStaticWorker?(workerId: string): boolean;
  /** Disconnect a live worker socket after deletion. */
  disconnectWorker?(workerId: string): void;
  /** Clear in-memory caches for a deleted worker. */
  onWorkerDeleted?(workerId: string): void;
}

/** Console-side device endpoints (already authenticated by the caller). */
export async function handleDeviceConsoleRoute(
  ctx: DeviceRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  segments: string[],
): Promise<boolean> {
  if (method === "POST" && segments.length === 3 && segments[1] === "devices" && segments[2] === "enroll") {
    const parsed = enrollSchema.safeParse(await readBody(req));
    if (!parsed.success) {
      json(res, 400, { error: "invalid enroll body" });
      return true;
    }
    const { deviceName, ...options } = parsed.data;
    const enrollment = ctx.devices.createEnrollment({ deviceName, options });
    const origin = publicOrigin(req);
    json(res, 201, {
      workerId: enrollment.workerId,
      deviceName: enrollment.deviceName,
      options: enrollment.options,
      expiresAt: enrollment.expiresAt,
      command: installCommand(origin, enrollment.code),
      windowsCommand: installPs1Command(origin, enrollment.code),
      agentPrompt: installAgentPrompt(origin, enrollment.code, enrollment.deviceName, enrollment.options),
      release: (release => release && { version: release.release.version })(readWorkerRelease(ctx.releaseDir)),
    });
    return true;
  }
  const isDelete = (method === "DELETE" && segments.length === 3 && segments[1] === "devices") ||
    (method === "POST" && segments.length === 4 && segments[1] === "devices" && segments[3] === "delete");
  if (isDelete) {
    if (method === "POST") await readBody(req);
    const workerId = decodeSegment(segments[2]);
    if (!ctx.store.getWorker(workerId)) {
      json(res, 404, { error: `unknown worker ${workerId}` });
      return true;
    }
    if (ctx.isStaticWorker?.(workerId)) {
      json(res, 409, { error: "此设备通过环境变量静态配置，无法从工作台删除" });
      return true;
    }
    if (ctx.store.hasActiveDispatchesForWorker(workerId)) {
      json(res, 409, { error: "设备上有正在运行的任务，请先取消任务后再删除" });
      return true;
    }
    ctx.store.deleteWorker(workerId);
    ctx.disconnectWorker?.(workerId);
    ctx.onWorkerDeleted?.(workerId);
    ctx.refreshConsole();
    json(res, 200, { workerId, deleted: true });
    return true;
  }
  if (method === "POST" && segments.length === 4 && segments[1] === "devices" && segments[3] === "note") {
    const workerId = decodeSegment(segments[2]);
    if (!ctx.store.getWorker(workerId)) {
      json(res, 404, { error: `unknown worker ${workerId}` });
      return true;
    }
    const parsed = noteSchema.safeParse(await readBody(req));
    if (!parsed.success) {
      json(res, 400, { error: `note must be text up to ${NOTE_MAX_CHARS} characters` });
      return true;
    }
    const note = ctx.devices.setNote(workerId, parsed.data.note);
    ctx.refreshConsole();
    json(res, 200, { workerId, note });
    return true;
  }
  const sync = ctx.sessionSync?.();
  if (ctx.workerUpdates && method === "POST" && segments.length === 5 && segments[1] === "devices" && segments[3] === "worker") {
    const updates = ctx.workerUpdates;
    const workerId = decodeSegment(segments[2]);
    const worker = ctx.store.getWorker(workerId);
    if (!worker) {
      json(res, 404, { error: `unknown worker ${workerId}` });
      return true;
    }
    if (segments[4] === "settings") {
      const parsed = updateSettingsSchema.safeParse(await readBody(req));
      if (!parsed.success) {
        json(res, 400, { error: "invalid update settings" });
        return true;
      }
      updates.setSettings(workerId, parsed.data);
      ctx.refreshConsole();
      json(res, 200, { workerId, ...updates.state(workerId) });
      return true;
    }
    if (segments[4] === "check") {
      await readBody(req);
      const state = updates.check(workerId);
      ctx.refreshConsole();
      json(res, 200, { workerId, ...state });
      return true;
    }
    if (segments[4] === "update" && ctx.updateWorker) {
      await readBody(req);
      const release = updates.release();
      if (!release) {
        json(res, 409, { error: "center has no Worker release; run npm run build:worker" });
        return true;
      }
      if (!ctx.store.workerOnline(workerId)) {
        json(res, 503, { error: `worker ${workerId} is offline` });
        return true;
      }
      if (!worker.runtime?.updatable) {
        json(res, 409, { error: `worker cannot update itself: ${worker.runtime?.reason ?? "unknown Worker build"}` });
        return true;
      }
      if (worker.runtime.build === release.sha256) {
        json(res, 409, { error: "worker already runs this release" });
        return true;
      }
      let body: WorkerUpdateResultBody;
      try {
        body = await ctx.updateWorker(workerId, release);
      } catch (err) {
        json(res, 503, { error: err instanceof Error ? err.message : String(err) });
        return true;
      }
      if (!body.ok) {
        json(res, 502, { error: body.error });
        return true;
      }
      json(res, 200, { workerId, version: release.version, restarting: true });
      return true;
    }
  }
  if (sync && ctx.sessionIndex && method === "POST" && segments.length === 5 && segments[1] === "devices" && segments[3] === "sessions") {
    const workerId = decodeSegment(segments[2]);
    if (!ctx.store.getWorker(workerId)) {
      json(res, 404, { error: `unknown worker ${workerId}` });
      return true;
    }
    if (segments[4] === "settings") {
      const parsed = syncSettingsSchema.safeParse(await readBody(req));
      if (!parsed.success) {
        json(res, 400, { error: "invalid sync settings" });
        return true;
      }
      const settings = sync.setSettings(workerId, parsed.data);
      ctx.refreshConsole();
      json(res, 200, { workerId, ...settings });
      return true;
    }
    if (segments[4] === "sync") {
      await readBody(req);
      if (!ctx.store.workerOnline(workerId)) {
        json(res, 503, { error: `worker ${workerId} is offline` });
        return true;
      }
      json(res, 200, await sync.syncDevice(workerId));
      return true;
    }
  }
  if (method === "POST" && segments.length === 5 && segments[1] === "devices" && segments[3] === "summaries" && segments[4] === "refresh") {
    const workerId = decodeSegment(segments[2]);
    if (!ctx.store.getWorker(workerId)) {
      json(res, 404, { error: `unknown worker ${workerId}` });
      return true;
    }
    const parsed = refreshSchema.safeParse(await readBody(req));
    if (!parsed.success) {
      json(res, 400, { error: "invalid summary refresh body" });
      return true;
    }
    const { workspace } = parsed.data;
    const declared = declaredWorkspaces(ctx.store, workerId);
    if (workspace && !declared.includes(workspace)) {
      json(res, 404, { error: `workspace not declared by worker ${workerId}` });
      return true;
    }
    if (workspace && ctx.summaryBusy(workerId, workspace)) {
      json(res, 409, { error: "a summary build for this project is already running" });
      return true;
    }
    if (!ctx.store.workerOnline(workerId)) {
      json(res, 503, { error: "the device is offline" });
      return true;
    }
    const queued = ctx.requestSummaries(workerId, workspace ? [workspace] : declared);
    ctx.refreshConsole();
    json(res, 202, { workerId, queued });
    return true;
  }
  return false;
}

/** Public install endpoints; only a valid, unexpired install code opens them. */
export async function handleInstallRoute(
  ctx: DeviceRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  segments: string[],
  url: URL,
): Promise<boolean> {
  if (segments[0] !== "install" || segments.length < 2 || segments.length > 3) return false;
  const code = segments[1];
  const notFound = () => {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    res.end("install code is invalid or expired\n");
  };
  if (!validInstallCode(code)) {
    notFound();
    return true;
  }
  if (method === "GET" && segments.length === 2) {
    const enrollment = ctx.devices.peekEnrollment(code);
    if (!enrollment) return notFound(), true;
    const body = installScript(publicOrigin(req), code, enrollment.deviceName, enrollment.options);
    res.writeHead(200, {
      "content-type": "text/x-shellscript; charset=utf-8",
      "content-length": Buffer.byteLength(body),
      "cache-control": "no-store",
    });
    res.end(body);
    return true;
  }
  if (method === "GET" && segments[2] === "ps1") {
    const enrollment = ctx.devices.peekEnrollment(code);
    if (!enrollment) return notFound(), true;
    const body = installPs1Script(publicOrigin(req), code, enrollment.deviceName, enrollment.options);
    res.writeHead(200, {
      "content-type": "text/plain; charset=utf-8",
      "content-length": Buffer.byteLength(body),
      "cache-control": "no-store",
    });
    res.end(body);
    return true;
  }
  if (method === "GET" && segments[2] === "worker") {
    if (!ctx.devices.peekEnrollment(code)) return notFound(), true;
    const release = readWorkerRelease(ctx.releaseDir);
    if (!release) return notFound(), true;
    sendWorkerRelease(res, release);
    return true;
  }
  if (method === "POST" && segments[2] === "redeem") {
    const redeemed = ctx.devices.redeem(code);
    if (!redeemed) return notFound(), true;
    const origin = publicOrigin(req);
    if (url.searchParams.get("format") === "json") {
      res.setHeader("cache-control", "no-store");
      json(res, 200, {
        url: origin,
        workerId: redeemed.workerId,
        workerToken: redeemed.token,
        autoPlugins: redeemed.options.autoPlugins,
        allowBrief: redeemed.options.allowBrief,
      });
      ctx.refreshConsole();
      return true;
    }
    const lines = [
      `SUPERAGENT_URL=${sq(origin)}`,
      `SUPERAGENT_WORKER_ID=${sq(redeemed.workerId)}`,
      `SUPERAGENT_WORKER_TOKEN=${sq(redeemed.token)}`,
      `SUPERAGENT_AUTO_PLUGINS=${redeemed.options.autoPlugins ? "1" : "0"}`,
      `SUPERAGENT_ALLOW_BRIEF=${redeemed.options.allowBrief ? "1" : "0"}`,
    ];
    const body = lines.join("\n") + "\n";
    res.writeHead(200, {
      "content-type": "text/plain; charset=utf-8",
      "content-length": Buffer.byteLength(body),
      "cache-control": "no-store",
    });
    res.end(body);
    ctx.refreshConsole();
    return true;
  }
  notFound();
  return true;
}
