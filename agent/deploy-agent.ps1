$ErrorActionPreference = 'Stop'

$srcDir = '\\pak.com\NETLOGON\pak-monitor'
$installDir = 'C:\ProgramData\PakMonitor'
$agentServiceName = 'PakMonitorAgent'
$updaterServiceName = 'PakMonitorUpdater'
$agentWasRunning = $false

function Assert-NotReparsePoint($path) {
    $item = Get-Item -LiteralPath $path -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "Reparse point is not allowed: $path"
    }
}

function Assert-ProtectedItem($path, $isDirectory) {
    Assert-NotReparsePoint $path
    $acl = Get-Acl -LiteralPath $path
    $trusted = @('S-1-5-18', 'S-1-5-32-544')
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted) {
        throw "Untrusted owner on $path; verify and secure the existing installation manually."
    }

    $fullControl = @{}
    foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow) { continue }
        $sid = $rule.IdentityReference.Value
        if ($sid -notin $trusted) {
            throw "Untrusted access on $path; verify and secure the existing installation manually."
        }
        $full = ($rule.FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -eq
                [Security.AccessControl.FileSystemRights]::FullControl
        $inherits = -not $isDirectory -or
                    ($rule.InheritanceFlags -band [Security.AccessControl.InheritanceFlags]::ObjectInherit)
        if ($full -and $inherits) { $fullControl[$sid] = $true }
    }
    if (-not $fullControl['S-1-5-18'] -or -not $fullControl['S-1-5-32-544']) {
        throw "SYSTEM and Administrators require full control on $path."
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
            [Security.AccessControl.AccessControlType]::Allow
        )
        $acl.AddAccessRule($rule)
    }
    return $acl
}

function Protect-Item($path, $isDirectory) {
    Assert-NotReparsePoint $path
    & takeown.exe /F $path /A | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Cannot take ownership of $path" }
    Set-Acl -LiteralPath $path -AclObject (New-ProtectedAcl $isDirectory)
}

function Require-SourceIfMissing($name) {
    $destination = Join-Path $installDir $name
    if (-not (Test-Path -LiteralPath $destination -PathType Leaf)) {
        $source = Join-Path $srcDir $name
        if (-not (Test-Path -LiteralPath $source -PathType Leaf)) {
            throw "Required source file is unavailable: $source"
        }
    }
}

function Install-IfMissing($name) {
    $destination = Join-Path $installDir $name
    if (-not (Test-Path -LiteralPath $destination -PathType Leaf)) {
        Copy-Item -LiteralPath (Join-Path $srcDir $name) -Destination $destination
    }
    Assert-NotReparsePoint $destination
    Protect-Item $destination $false
}

try {
    $updaterService = Get-Service -Name $updaterServiceName -ErrorAction SilentlyContinue
    $updaterPath = Join-Path $installDir 'pak-monitor-updater.exe'
    $signingState = Join-Path $installDir 'signing-state.json'
    $rootPath = Join-Path $installDir 'release-root.pub'

    # Existing updater installations and their recovery state are never modified.
    if ($updaterService) {
        foreach ($name in @('pak-monitor-agent.exe', 'pak-monitor-updater.exe',
                'agent.toml', 'release-root.pub', 'signing-state.json')) {
            $path = Join-Path $installDir $name
            if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
                throw "Existing updater installation requires manual repair: missing $path"
            }
        }
        Write-Output 'Updater already installed; existing files and services were not changed.'
        return
    }

    if ((Test-Path -LiteralPath $updaterPath) -and -not (Test-Path -LiteralPath $signingState)) {
        throw 'Updater exists without signing state; investigate and initialize manually if appropriate.'
    }
    if ((Test-Path -LiteralPath $signingState) -and -not (Test-Path -LiteralPath $rootPath)) {
        throw 'Signing state exists without a trust anchor; manual trust recovery is required.'
    }
    if (Test-Path -LiteralPath (Join-Path $installDir 'update-journal.json')) {
        throw 'An update recovery journal exists; do not bootstrap until recovery is resolved.'
    }

    foreach ($name in @('pak-monitor-agent.exe', 'pak-monitor-updater.exe', 'agent.toml', 'release-root.pub')) {
        Require-SourceIfMissing $name
    }

    $directoryExists = Test-Path -LiteralPath $installDir
    if ($directoryExists) {
        # Never elevate files from an installation writable by untrusted users.
        Assert-ProtectedItem $installDir $true
        foreach ($name in @('pak-monitor-agent.exe', 'pak-monitor-updater.exe', 'agent.toml',
                'state.json', 'release-root.pub', 'signing-state.json', 'agent-ready.json')) {
            $path = Join-Path $installDir $name
            if (Test-Path -LiteralPath $path) { Assert-ProtectedItem $path $false }
        }
    }
    $sourceRoot = Join-Path $srcDir 'release-root.pub'
    $keyToCheck = if (Test-Path -LiteralPath $rootPath -PathType Leaf) { $rootPath } else { $sourceRoot }
    $keyText = [IO.File]::ReadAllText($keyToCheck).Trim()
    if ($keyText -notmatch '\A[0-9a-fA-F]{64}\z') {
        throw 'Release root must contain exactly 64 hexadecimal characters.'
    }
    if ((Test-Path -LiteralPath $rootPath -PathType Leaf) -and
        (Test-Path -LiteralPath $sourceRoot -PathType Leaf)) {
        $sourceKey = [IO.File]::ReadAllText($sourceRoot).Trim()
        if ($keyText -ine $sourceKey) {
            throw 'The existing release root differs from the deployment source; manual trust recovery is required.'
        }
    }

    $agentService = Get-Service -Name $agentServiceName -ErrorAction SilentlyContinue
    if ($agentService) {
        $serviceConfig = Get-CimInstance Win32_Service -Filter "Name='$agentServiceName'"
        $agentPath = Join-Path $installDir 'pak-monitor-agent.exe'
        if ($serviceConfig.StartName -notin @('LocalSystem', 'NT AUTHORITY\SYSTEM') -or
            $serviceConfig.PathName.Trim('"') -ine $agentPath) {
            throw 'The existing agent service must use LocalSystem and the protected agent executable path.'
        }
    }
    if ($agentService -and $agentService.Status -ne 'Stopped') {
        $agentWasRunning = $true
        Stop-Service -Name $agentServiceName
        $agentService.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(60))
    }

    if (-not $directoryExists) {
        [IO.Directory]::CreateDirectory($installDir, (New-ProtectedAcl $true)) | Out-Null
        Assert-ProtectedItem $installDir $true
        if (Get-ChildItem -LiteralPath $installDir -Force | Select-Object -First 1) {
            throw 'New installation directory is not empty; investigate before continuing.'
        }
    }

    foreach ($name in @('pak-monitor-agent.exe', 'pak-monitor-updater.exe', 'agent.toml', 'release-root.pub')) {
        Install-IfMissing $name
    }
    if ([IO.File]::ReadAllText($rootPath).Trim() -ine $keyText) {
        throw 'Release root changed during bootstrap; investigate before continuing.'
    }

    if (-not (Test-Path -LiteralPath $signingState -PathType Leaf)) {
        & $updaterPath --init-signing-state
        if ($LASTEXITCODE -ne 0) { throw 'Signing state initialization failed; investigate before retrying.' }
    }

    if (-not $agentService) {
        $agentPath = Join-Path $installDir 'pak-monitor-agent.exe'
        New-Service -Name $agentServiceName -BinaryPathName "`"$agentPath`"" `
            -DisplayName 'PAK Monitor Agent' -StartupType Automatic | Out-Null
        & sc.exe failure $agentServiceName reset= 86400 actions= restart/60000/restart/60000/restart/60000 | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Configuring agent service recovery failed.' }
    }
    New-Service -Name $updaterServiceName -BinaryPathName "`"$updaterPath`"" `
        -DisplayName 'PAK Monitor Updater' -StartupType Automatic | Out-Null

    Start-Service -Name $updaterServiceName
    Start-Service -Name $agentServiceName
    "$(Get-Date -Format s) updater bootstrap completed" | Add-Content (Join-Path $installDir 'deploy.log')
} catch {
    $failure = $_
    if ($agentWasRunning) {
        try {
            Start-Service -Name $agentServiceName -ErrorAction Stop
        } catch {
            Write-Warning "Could not restart the previously running agent: $_"
        }
    }
    Write-Error "PAK Monitor bootstrap failed: $failure"
    exit 1
}
