#!/usr/bin/env bash
# Deploy to the DNS-resolved computers listed in a tab-separated CSV.
set -uo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
CSV="${CSV:-$SCRIPT_DIR/allsys.csv}"
SRC="${SRC:-$SCRIPT_DIR}"
DOMAIN="${DOMAIN:-PAK}"
USER_NAME="${USER_NAME:-mor}"
DNS_SUFFIX="${DNS_SUFFIX:-pak.com}"

for cmd in wmiexec.py smbclient sha256sum iconv base64 getent awk grep; do
  command -v "$cmd" >/dev/null 2>&1 || { echo "Missing command: $cmd" >&2; exit 1; }
done
[ -f "$CSV" ] || { echo "Missing CSV: $CSV" >&2; exit 1; }
for f in pak-monitor-agent.exe pak-monitor-updater.exe agent.toml release-root.pub; do
  [ -f "$SRC/$f" ] || { echo "Missing local file: $SRC/$f" >&2; exit 1; }
done

read -rsp "Password for $DOMAIN\\$USER_NAME: " PASS; echo
[ -n "$PASS" ] || { echo "No password given" >&2; exit 1; }

AGENT_HASH=$(sha256sum "$SRC/pak-monitor-agent.exe" | awk '{print toupper($1)}')
UPDATER_HASH=$(sha256sum "$SRC/pak-monitor-updater.exe" | awk '{print toupper($1)}')
CONFIG_HASH=$(sha256sum "$SRC/agent.toml" | awk '{print toupper($1)}')
ROOT_HASH=$(sha256sum "$SRC/release-root.pub" | awk '{print toupper($1)}')

LOG_DIR="./pakmonitor-logs/$(date +%Y%m%d-%H%M%S)-$$"
mkdir -p "$LOG_DIR"
SUMMARY="$LOG_DIR/summary.csv"
echo "computer,fqdn,ip,result,detail" > "$SUMMARY"

TMP_DIR=$(mktemp -d)
trap 'rm -f -- "$TMP_DIR/deploy-windows.ps1"; rmdir -- "$TMP_DIR"' EXIT

cat > "$TMP_DIR/deploy-windows.ps1" <<'REMOTE_POWERSHELL'
param(
    [Parameter(Mandatory=$true)][string]$AgentHash,
    [Parameter(Mandatory=$true)][string]$UpdaterHash,
    [Parameter(Mandatory=$true)][string]$ConfigHash,
    [Parameter(Mandatory=$true)][string]$RootHash
)

$ErrorActionPreference = 'Stop'
$source = Split-Path -Parent $MyInvocation.MyCommand.Path
$dir = 'C:\ProgramData\PakMonitor'
$agentName = 'PakMonitorAgent'
$updaterName = 'PakMonitorUpdater'
$agentPath = Join-Path $dir 'pak-monitor-agent.exe'
$updaterPath = Join-Path $dir 'pak-monitor-updater.exe'
$configPath = Join-Path $dir 'agent.toml'
$rootPath = Join-Path $dir 'release-root.pub'
$statePath = Join-Path $dir 'signing-state.json'
$journalPath = Join-Path $dir 'update-journal.json'
$agentBackup = Join-Path $source 'agent-before.bak'
$configBackup = Join-Path $source 'config-before.bak'
$agentWasRunning = $false
$updaterWasRunning = $false
$agentChanged = $false
$configChanged = $false
$agentExisted = $false
$configExisted = $false
$servicesTouched = $false

function Assert-PlainFile($path) {
    if ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "Reparse point is not allowed: $path"
    }
}

function New-ProtectedAcl($isDirectory) {
    $system = New-Object Security.Principal.SecurityIdentifier('S-1-5-18')
    $admins = New-Object Security.Principal.SecurityIdentifier('S-1-5-32-544')
    if ($isDirectory) {
        $acl = New-Object Security.AccessControl.DirectorySecurity
        $inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    } else {
        $acl = New-Object Security.AccessControl.FileSecurity
        $inherit = [Security.AccessControl.InheritanceFlags]::None
    }
    $acl.SetOwner($admins)
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($sid in @($system, $admins)) {
        $rule = New-Object Security.AccessControl.FileSystemAccessRule(
            $sid, [Security.AccessControl.FileSystemRights]::FullControl,
            $inherit, [Security.AccessControl.PropagationFlags]::None,
            [Security.AccessControl.AccessControlType]::Allow)
        $acl.AddAccessRule($rule)
    }
    return $acl
}

function Protect-Item($path, $isDirectory) {
    Assert-PlainFile $path
    & takeown.exe /F $path /A | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Cannot take ownership: $path" }
    Set-Acl -LiteralPath $path -AclObject (New-ProtectedAcl $isDirectory)
}

function Test-ProtectedItem($path, $isDirectory) {
    Assert-PlainFile $path
    $acl = Get-Acl -LiteralPath $path
    $trusted = @('S-1-5-18', 'S-1-5-32-544')
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted) { return $false }
    $fullControl = @{}
    foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow) { continue }
        $sid = $rule.IdentityReference.Value
        if ($sid -notin $trusted) { return $false }
        $full = ($rule.FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -eq
                [Security.AccessControl.FileSystemRights]::FullControl
        $inherits = -not $isDirectory -or
                    ($rule.InheritanceFlags -band [Security.AccessControl.InheritanceFlags]::ObjectInherit)
        if ($full -and $inherits) { $fullControl[$sid] = $true }
    }
    return [bool]($fullControl['S-1-5-18'] -and $fullControl['S-1-5-32-544'])
}

function Stop-IfRunning($name) {
    $service = Get-Service -Name $name -ErrorAction SilentlyContinue
    if ($service -and $service.Status -ne 'Stopped') {
        Stop-Service -Name $name
        $service.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(330))
    }
}

function Assert-ServiceConfig($name, $path) {
    $config = Get-CimInstance Win32_Service -Filter "Name='$name'"
    if ($config.StartName -notin @('LocalSystem', 'NT AUTHORITY\SYSTEM') -or
        $config.PathName.Trim('"') -ine $path) {
        throw "$name must run as LocalSystem using $path"
    }
}

function Ensure-Service($name, $path, $displayName) {
    $service = Get-Service -Name $name -ErrorAction SilentlyContinue
    if (-not $service) {
        New-Service -Name $name -BinaryPathName "`"$path`"" `
            -DisplayName $displayName -StartupType Automatic | Out-Null
        return
    }
    Assert-ServiceConfig $name $path
}

try {
    $expected = @{
        'pak-monitor-agent.exe' = $AgentHash
        'pak-monitor-updater.exe' = $UpdaterHash
        'agent.toml' = $ConfigHash
        'release-root.pub' = $RootHash
    }
    foreach ($name in $expected.Keys) {
        $path = Join-Path $source $name
        Assert-PlainFile $path
        if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $expected[$name]) {
            throw "Staged file hash mismatch: $name"
        }
    }
    $sourceRoot = [IO.File]::ReadAllText((Join-Path $source 'release-root.pub')).Trim()
    if ($sourceRoot -notmatch '\A[0-9a-fA-F]{64}\z') {
        throw 'release-root.pub must contain exactly 64 hexadecimal characters'
    }

    $agentService = Get-Service -Name $agentName -ErrorAction SilentlyContinue
    $updaterService = Get-Service -Name $updaterName -ErrorAction SilentlyContinue
    $agentWasRunning = $agentService -and $agentService.Status -ne 'Stopped'
    $updaterWasRunning = $updaterService -and $updaterService.Status -ne 'Stopped'
    $updaterExisted = Test-Path -LiteralPath $updaterPath -PathType Leaf
    $signingExisted = Test-Path -LiteralPath $statePath -PathType Leaf

    if (($updaterService -or $updaterExisted) -and -not $signingExisted) {
        throw 'Existing updater has no signing state; manual recovery is required'
    }
    if ($signingExisted -and -not (Test-Path -LiteralPath $rootPath -PathType Leaf)) {
        throw 'Signing state exists without a root key; manual recovery is required'
    }
    if (Test-Path -LiteralPath $dir) {
        Assert-PlainFile $dir
        foreach ($name in @('pak-monitor-agent.exe', 'pak-monitor-updater.exe', 'agent.toml',
                'release-root.pub', 'state.json', 'signing-state.json', 'agent-ready.json',
                'updater.log', 'updater.lock', 'update-journal.json')) {
            $path = Join-Path $dir $name
            if (Test-Path -LiteralPath $path) { Assert-PlainFile $path }
        }
    }
    if (Test-Path -LiteralPath $rootPath -PathType Leaf) {
        if ([IO.File]::ReadAllText($rootPath).Trim() -ine $sourceRoot) {
            throw 'Existing release root does not match the deployment root'
        }
    }
    if ($updaterExisted -and
        (Get-FileHash -LiteralPath $updaterPath -Algorithm SHA256).Hash -ne $UpdaterHash) {
        throw 'Existing updater differs from the supplied binary; update it manually'
    }

    $canSkip = $agentService -and $updaterService -and
        $agentService.Status -eq 'Running' -and $updaterService.Status -eq 'Running' -and
        $updaterExisted -and $signingExisted -and
        (Test-Path -LiteralPath $agentPath -PathType Leaf) -and
        (Test-Path -LiteralPath $configPath -PathType Leaf) -and
        (Test-Path -LiteralPath $rootPath -PathType Leaf) -and
        (Test-Path -LiteralPath (Join-Path $dir 'state.json') -PathType Leaf) -and
        -not (Test-Path -LiteralPath $journalPath) -and
        (Get-FileHash -LiteralPath $agentPath -Algorithm SHA256).Hash -eq $AgentHash -and
        (Get-FileHash -LiteralPath $configPath -Algorithm SHA256).Hash -eq $ConfigHash
    if ($canSkip) {
        Assert-ServiceConfig $agentName $agentPath
        Assert-ServiceConfig $updaterName $updaterPath
        $canSkip = Test-ProtectedItem $dir $true
        foreach ($name in @('pak-monitor-agent.exe', 'pak-monitor-updater.exe', 'agent.toml',
                'release-root.pub', 'state.json', 'signing-state.json', 'agent-ready.json',
                'updater.log', 'updater.lock')) {
            $path = Join-Path $dir $name
            if ((Test-Path -LiteralPath $path -PathType Leaf) -and
                -not (Test-ProtectedItem $path $false)) { $canSkip = $false }
        }
        if ($canSkip) {
            Write-Output 'PAK_DEPLOY_RESULT_OK'
            return
        }
    }

    $servicesTouched = $true
    Stop-IfRunning $updaterName
    if (Test-Path -LiteralPath $journalPath) {
        throw 'Update recovery journal exists; resolve the update before deploying'
    }
    Stop-IfRunning $agentName

    if (-not (Test-Path -LiteralPath $dir)) {
        [IO.Directory]::CreateDirectory($dir, (New-ProtectedAcl $true)) | Out-Null
        if (Get-ChildItem -LiteralPath $dir -Force | Select-Object -First 1) {
            throw 'New installation directory is not empty'
        }
    }
    Protect-Item $dir $true
    foreach ($name in @('pak-monitor-agent.exe', 'pak-monitor-updater.exe', 'agent.toml',
            'release-root.pub', 'state.json', 'signing-state.json', 'agent-ready.json',
            'updater.log', 'updater.lock')) {
        $path = Join-Path $dir $name
        if (Test-Path -LiteralPath $path -PathType Leaf) { Protect-Item $path $false }
    }

    $agentExisted = Test-Path -LiteralPath $agentPath -PathType Leaf
    $configExisted = Test-Path -LiteralPath $configPath -PathType Leaf
    if (-not $agentExisted -or (Get-FileHash -LiteralPath $agentPath -Algorithm SHA256).Hash -ne $AgentHash) {
        if ($agentExisted) { Copy-Item -LiteralPath $agentPath -Destination $agentBackup }
        $agentChanged = $true
        Copy-Item -LiteralPath (Join-Path $source 'pak-monitor-agent.exe') -Destination $agentPath -Force
        Protect-Item $agentPath $false
    }
    if (-not $configExisted -or (Get-FileHash -LiteralPath $configPath -Algorithm SHA256).Hash -ne $ConfigHash) {
        if ($configExisted) { Copy-Item -LiteralPath $configPath -Destination $configBackup }
        $configChanged = $true
        Copy-Item -LiteralPath (Join-Path $source 'agent.toml') -Destination $configPath -Force
        Protect-Item $configPath $false
    }
    if (-not $updaterExisted) {
        Copy-Item -LiteralPath (Join-Path $source 'pak-monitor-updater.exe') -Destination $updaterPath
        Protect-Item $updaterPath $false
    }
    if (-not (Test-Path -LiteralPath $rootPath -PathType Leaf)) {
        Copy-Item -LiteralPath (Join-Path $source 'release-root.pub') -Destination $rootPath
        Protect-Item $rootPath $false
    }
    if ((Get-FileHash -LiteralPath $agentPath -Algorithm SHA256).Hash -ne $AgentHash -or
        (Get-FileHash -LiteralPath $configPath -Algorithm SHA256).Hash -ne $ConfigHash -or
        (Get-FileHash -LiteralPath $updaterPath -Algorithm SHA256).Hash -ne $UpdaterHash -or
        [IO.File]::ReadAllText($rootPath).Trim() -ine $sourceRoot) {
        throw 'Installed file verification failed'
    }
    if (-not $signingExisted) {
        & $updaterPath --init-signing-state
        if ($LASTEXITCODE -ne 0) { throw 'Signing state initialization failed; investigate before retrying' }
    }

    Ensure-Service $agentName $agentPath 'PAK Monitor Agent'
    Ensure-Service $updaterName $updaterPath 'PAK Monitor Updater'
    Start-Service -Name $agentName
    (Get-Service -Name $agentName).WaitForStatus('Running', [TimeSpan]::FromSeconds(60))
    Start-Service -Name $updaterName
    (Get-Service -Name $updaterName).WaitForStatus('Running', [TimeSpan]::FromSeconds(60))
    if ($agentChanged -or $configChanged -or -not $updaterService) {
        Write-Output 'PAK_DEPLOY_RESULT_UPDATED'
    } else {
        Write-Output 'PAK_DEPLOY_RESULT_OK'
    }
} catch {
    $failure = $_
    if ($servicesTouched) {
        try {
            if ($agentChanged -or $configChanged) {
                Stop-IfRunning $updaterName
                Stop-IfRunning $agentName
                if ($agentChanged -and $agentExisted -and (Test-Path -LiteralPath $agentBackup)) {
                    Copy-Item -LiteralPath $agentBackup -Destination $agentPath -Force
                    Protect-Item $agentPath $false
                }
                if ($configChanged -and $configExisted -and (Test-Path -LiteralPath $configBackup)) {
                    Copy-Item -LiteralPath $configBackup -Destination $configPath -Force
                    Protect-Item $configPath $false
                }
            }
            if ($agentWasRunning -and (Get-Service -Name $agentName).Status -eq 'Stopped') {
                Start-Service -Name $agentName
            }
            if ($updaterWasRunning -and (Get-Service -Name $updaterName).Status -eq 'Stopped') {
                Start-Service -Name $updaterName
            }
        } catch {
            Write-Output "PAK_DEPLOY_ROLLBACK_ERROR $($_.Exception.Message)"
        }
    }
    Write-Output "PAK_DEPLOY_ERROR $($failure.Exception.Message)"
    exit 1
}
REMOTE_POWERSHELL

encode_ps() {
  printf '%s' "$1" | iconv -f UTF-8 -t UTF-16LE | base64 | tr -d '\n'
}

wm() {
  wmiexec.py "$DOMAIN/$USER_NAME:$PASS@$1" "$2" </dev/null 2>>"$LOG_DIR/wmi-errors.log" | tr -d '\r'
}

remote_ps() {
  local encoded
  encoded=$(encode_ps "$2") || return 1
  wm "$1" "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand $encoded"
}

record() {
  printf '%s,%s,%s,%s,%s\n' "$1" "$2" "$3" "$4" "$5" >> "$SUMMARY"
  printf '    -> %s%s\n' "$4" "${5:+ ($5)}"
}

cleanup_remote() {
  local target="$1" stage="$2"
  local ps
  ps="\$d='$stage'; foreach (\$n in @('pak-monitor-agent.exe','pak-monitor-updater.exe','agent.toml','release-root.pub','deploy-windows.ps1','agent-before.bak','config-before.bak')) { \$p=Join-Path \$d \$n; if (Test-Path -LiteralPath \$p) { Remove-Item -LiteralPath \$p -Force -ErrorAction Stop } }; Remove-Item -LiteralPath \$d -ErrorAction Stop; 'PAK_CLEANUP_OK'"
  remote_ps "$target" "$ps"
}

deploy_host() {
  local name="$1" fqdn ip stage stage_rel out result detail ps id smb_ok
  fqdn="$name.$DNS_SUFFIX"
  if [[ ! "$name" =~ ^[A-Za-z0-9][A-Za-z0-9-]*$ ]]; then
    record "$name" "$fqdn" "-" INVALID_NAME "invalid computer name"
    return
  fi
  ip=$(getent ahostsv4 "$fqdn" | awk 'NR==1 {print $1}')
  if [ -z "$ip" ]; then
    record "$name" "$fqdn" "-" NO_DNS "no IPv4 DNS record"
    return
  fi

  id="$(date +%s)-$$-$i"
  stage="C:\\Windows\\Temp\\pak-monitor-$id"
  stage_rel="Windows/Temp/pak-monitor-$id"
  ps="\$ErrorActionPreference='Stop'; \$d='$stage'; if (Test-Path -LiteralPath \$d) { throw 'Staging directory already exists' }; \$a=New-Object Security.AccessControl.DirectorySecurity; \$admins=New-Object Security.Principal.SecurityIdentifier('S-1-5-32-544'); \$system=New-Object Security.Principal.SecurityIdentifier('S-1-5-18'); \$a.SetOwner(\$admins); \$a.SetAccessRuleProtection(\$true,\$false); foreach (\$s in @(\$system,\$admins)) { \$r=New-Object Security.AccessControl.FileSystemAccessRule(\$s,[Security.AccessControl.FileSystemRights]::FullControl,[Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit',[Security.AccessControl.PropagationFlags]::None,[Security.AccessControl.AccessControlType]::Allow); \$a.AddAccessRule(\$r) }; [IO.Directory]::CreateDirectory(\$d,\$a) | Out-Null; \$item=Get-Item -LiteralPath \$d -Force; if (\$item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unsafe staging directory' }; \$actual=Get-Acl -LiteralPath \$d; if (\$actual.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access) -ne \$a.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access) -or \$actual.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne 'S-1-5-32-544' -or (Get-ChildItem -LiteralPath \$d -Force | Select-Object -First 1)) { throw 'Unsafe or nonempty staging directory' }; 'PAK_STAGE_OK'"
  out=$(remote_ps "$ip" "$ps")
  if ! grep -q '^PAK_STAGE_OK$' <<< "$out"; then
    record "$name" "$fqdn" "$ip" STAGE_FAILED "WMI or secure staging failed"
    return
  fi

  smb_ok=true
  out=$(cd "$SRC" && smbclient "//$ip/C\$" -U "$DOMAIN\\$USER_NAME%$PASS" \
    -c "put pak-monitor-agent.exe $stage_rel/pak-monitor-agent.exe; put pak-monitor-updater.exe $stage_rel/pak-monitor-updater.exe; put agent.toml $stage_rel/agent.toml; put release-root.pub $stage_rel/release-root.pub; put $TMP_DIR/deploy-windows.ps1 $stage_rel/deploy-windows.ps1" 2>&1 </dev/null) || smb_ok=false
  printf '%s\n%s\n' "--- $fqdn" "$out" >> "$LOG_DIR/smb.log"
  if [ "$smb_ok" = false ] || grep -qE 'NT_STATUS_[A-Z_]+|ERRDOS' <<< "$out"; then
    result=COPY_FAILED
    detail="SMB transfer failed"
  else
    ps="& '$stage\\deploy-windows.ps1' -AgentHash '$AGENT_HASH' -UpdaterHash '$UPDATER_HASH' -ConfigHash '$CONFIG_HASH' -RootHash '$ROOT_HASH'"
    out=$(remote_ps "$ip" "$ps")
    printf '%s\n%s\n' "--- $fqdn" "$out" >> "$LOG_DIR/deploy.log"
    if grep -q '^PAK_DEPLOY_RESULT_UPDATED$' <<< "$out"; then
      result=UPDATED; detail="agent and updater services running"
    elif grep -q '^PAK_DEPLOY_RESULT_OK$' <<< "$out"; then
      result=UP_TO_DATE; detail="agent and updater services running"
    else
      result=DEPLOY_FAILED
      detail=$(grep '^PAK_DEPLOY_ERROR ' <<< "$out" | head -1 | tr ',' ';')
      detail=${detail:-"deployment failed; check deploy.log and wmi-errors.log"}
    fi
  fi
  if [ "$result" = DEPLOY_FAILED ]; then
    detail="$detail; protected staging retained: $stage"
  else
    out=$(cleanup_remote "$ip" "$stage")
    if ! grep -q '^PAK_CLEANUP_OK$' <<< "$out"; then
      detail="$detail; staging cleanup failed: $stage"
    fi
  fi
  record "$name" "$fqdn" "$ip" "$result" "$detail"
}

total=$(tail -n +2 "$CSV" | tr -d '\r' | awk -F'\t' 'NF' | wc -l)
echo "Processing $total hosts from $CSV. Logs: $LOG_DIR"
i=0
while IFS= read -r line <&3; do
  name=$(printf '%s' "${line%%$'\t'*}" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
  [ -z "$name" ] && continue
  i=$((i + 1))
  echo "[$i/$total] $name"
  deploy_host "$name"
done 3< <(tail -n +2 "$CSV" | tr -d '\r')

echo
echo "Summary:"
awk -F, 'NR>1 {c[$4]++} END {for (k in c) printf "  %-14s %d\n", k, c[k]}' "$SUMMARY"
echo "Full report: $SUMMARY"
echo "Details: $LOG_DIR/deploy.log"
