param([string]$Scenario)

$scriptPath = Join-Path (Split-Path -Parent $PSScriptRoot) 'deploy-agent.ps1'

if ($Scenario) {
    $global:deploymentScenario = $Scenario
    function global:Get-Service {
        [CmdletBinding()]
        param([string]$Name)
        if ($Name -eq 'PakMonitorUpdater' -and
            $global:deploymentScenario -in @('installed', 'installed-missing-state')) {
            return [pscustomobject]@{ Name = $Name }
        }
    }
    function global:Join-Path {
        [CmdletBinding()]
        param([string]$Path, [string]$ChildPath)
        return "/mock/$ChildPath"
    }
    function global:Test-Path {
        [CmdletBinding()]
        param([string]$LiteralPath, [string]$PathType)
        $name = $LiteralPath.Split('/')[-1]
        switch ($global:deploymentScenario) {
            'installed' { return $true }
            'installed-missing-state' { return $name -ne 'signing-state.json' }
            'updater-without-state' { return $name -eq 'pak-monitor-updater.exe' }
            'state-without-root' { return $name -eq 'signing-state.json' }
            'recovery-journal' { return $name -eq 'update-journal.json' }
        }
        throw "Unexpected test scenario: $global:deploymentScenario"
    }
    function global:Copy-Item { throw 'Unexpected copy' }
    function global:Set-Acl { throw 'Unexpected ACL change' }
    function global:Start-Service { throw 'Unexpected service start' }

    & $scriptPath
    exit 0
}

$executable = (Get-Process -Id $PID).Path
$cases = @(
    @{ Name = 'installed'; Exit = 0; Message = 'Updater already installed' },
    @{ Name = 'installed-missing-state'; Exit = 1; Message = 'manual repair' },
    @{ Name = 'updater-without-state'; Exit = 1; Message = 'Updater exists without signing state' },
    @{ Name = 'state-without-root'; Exit = 1; Message = 'Signing state exists without' },
    @{ Name = 'recovery-journal'; Exit = 1; Message = 'update recovery journal exists' }
)

foreach ($case in $cases) {
    $output = & $executable -NoProfile -File $PSCommandPath -Scenario $case.Name 2>&1 | Out-String
    if ($LASTEXITCODE -ne $case.Exit -or $output -notlike "*$($case.Message)*") {
        throw "Scenario $($case.Name) failed (exit $LASTEXITCODE): $output"
    }
    Write-Output "PASS $($case.Name)"
}

$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($scriptPath, [ref]$tokens, [ref]$errors)
if ($errors) { throw "Deployment script has syntax errors: $errors" }
$validator = $ast.Find({
    param($node)
    $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
        $node.Name -eq 'Assert-ProtectedItem'
}, $true)
if (-not $validator) { throw 'ACL validator not found' }
Invoke-Expression $validator.Extent.Text

function Assert-NotReparsePoint($path) {}
function Get-Acl {
    param([string]$LiteralPath)
    $acl = [pscustomobject]@{}
    $acl | Add-Member ScriptMethod GetOwner { param($type) [pscustomobject]@{ Value = $global:mockOwner } }
    $acl | Add-Member ScriptMethod GetAccessRules { param($explicit, $inherited, $type) return $global:mockRules }
    return $acl
}
function New-MockRule($sid, $inheritance) {
    return [pscustomobject]@{
        AccessControlType = [Security.AccessControl.AccessControlType]::Allow
        IdentityReference = [pscustomobject]@{ Value = $sid }
        FileSystemRights = [Security.AccessControl.FileSystemRights]::FullControl
        InheritanceFlags = $inheritance
    }
}
function Test-Acl($name, $shouldPass) {
    $passed = $true
    try { Assert-ProtectedItem '/mock/install' $true } catch { $passed = $false }
    if ($passed -ne $shouldPass) { throw "ACL scenario $name failed" }
    Write-Output "PASS $name"
}

$global:mockOwner = 'S-1-5-32-544'
$inheritance = [Security.AccessControl.InheritanceFlags]::ObjectInherit
$systemRule = New-MockRule 'S-1-5-18' $inheritance
$adminRule = New-MockRule 'S-1-5-32-544' $inheritance
$global:mockRules = @($systemRule, $adminRule)
Test-Acl 'trusted ACL' $true
$global:mockRules += New-MockRule 'S-1-5-21-1' $inheritance
Test-Acl 'reject untrusted access' $false
$global:mockRules = @($systemRule)
Test-Acl 'require both principals' $false
$global:mockRules = @($systemRule, $adminRule)
$global:mockOwner = 'S-1-5-21-1'
Test-Acl 'reject untrusted owner' $false
