# The pull-the-plug test (Windows PowerShell 5.1: no &&, ||, ternaries or ??).
#   powershell -ExecutionPolicy Bypass -File scripts\plug-test.ps1
#
# Starts the crew in local mode with the stub Fixer, kills it (taskkill /T /F) while a job is in
# FIXING, starts it again, and checks that the job resumes at FIXING and ends LOCAL_DONE exactly once.
# It uses its own scratch config and folders (.night\plug-test, ..\wt-plug, branches plug/*) and never
# touches the night's own state (.night\*.sqlite, ..\wt, night/* branches).
# Prints "PLUG TEST: PASS" and exits 0, or "PLUG TEST: FAIL <reason>" and exits 1.

$ErrorActionPreference = "Continue"
$repo = Split-Path -Parent $PSScriptRoot
Set-Location $repo
$parent = Split-Path -Parent $repo
$target = Join-Path $parent "target"
$wtPlug = Join-Path $parent "wt-plug"
$scratch = Join-Path $repo ".night\plug-test"
$configPath = Join-Path $scratch "night.config.json"
$node = (Get-Command node).Source
$branchPrefix = "plug/"
$script:crew = $null
$script:failure = $null

function Say($text) { Write-Host $text }

function Remove-PlugWorktrees {
  if (Test-Path $wtPlug) {
    foreach ($dir in (Get-ChildItem $wtPlug -Directory -ErrorAction SilentlyContinue)) {
      $link = Join-Path $dir.FullName "node_modules"
      if (Test-Path $link) { cmd /c rmdir "$link" | Out-Null }
      if (-not (Test-Path $link)) {
        git -C $target worktree remove --force $dir.FullName 2>&1 | Out-Null
        if (Test-Path $dir.FullName) { Remove-Item $dir.FullName -Recurse -Force -ErrorAction SilentlyContinue }
      }
    }
    git -C $target worktree prune 2>&1 | Out-Null
    if (-not (Get-ChildItem $wtPlug -Directory -ErrorAction SilentlyContinue)) {
      Remove-Item $wtPlug -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
  $branches = git -C $target branch --list "$branchPrefix*" --format "%(refname:short)" 2>$null
  foreach ($branch in $branches) {
    if ($branch -and $branch.StartsWith($branchPrefix)) { git -C $target branch -D $branch 2>&1 | Out-Null }
  }
}

function Stop-Crew {
  if ($script:crew -ne $null) {
    if (-not $script:crew.HasExited) { taskkill /T /F /PID $script:crew.Id 2>&1 | Out-Null }
    $script:crew = $null
  }
}

function New-ScratchConfig {
  if (Test-Path $scratch) { Remove-Item $scratch -Recurse -Force }
  New-Item -ItemType Directory -Force $scratch | Out-Null
  $cfg = Get-Content (Join-Path $repo "config\night.config.json") -Raw -Encoding UTF8 | ConvertFrom-Json
  $cfg.nightDir = ".night/plug-test"
  $cfg.runsDir = ".night/plug-test/runs"
  $cfg.worktreeDir = "../wt-plug"
  $cfg.branchPrefix = $branchPrefix
  $cfg.mode = "local"
  $cfg.fixer = "stub"
  $cfg.allowlist = @("typescript:S7773")
  $cfg.maxQueued = 1
  $cfg.maxConcurrentJobs = 1
  $cfg.stub.delayMs = 30000
  $json = $cfg | ConvertTo-Json -Depth 10
  # JSON.parse rejects a BOM, and Windows PowerShell 5.1 writes one for -Encoding UTF8.
  [IO.File]::WriteAllText($configPath, $json, (New-Object System.Text.UTF8Encoding($false)))
}

function Start-Crew($tag) {
  $out = Join-Path $scratch "crew-$tag.out.txt"
  $err = Join-Path $scratch "crew-$tag.err.txt"
  $arguments = "src/main.ts --config `"$configPath`""
  $script:crew = Start-Process -FilePath $node -ArgumentList $arguments -WorkingDirectory $repo -PassThru -NoNewWindow -RedirectStandardOutput $out -RedirectStandardError $err
  Say "started crew '$tag' (pid $($script:crew.Id))"
}

function Get-RunDir {
  $runs = Join-Path $scratch "runs"
  if (-not (Test-Path $runs)) { return $null }
  $dir = Get-ChildItem $runs -Directory | Sort-Object Name | Select-Object -First 1
  if ($dir -eq $null) { return $null }
  return $dir.FullName
}

function Get-Events {
  $dir = Get-RunDir
  if ($dir -eq $null) { return @() }
  $path = Join-Path $dir "run.jsonl"
  if (-not (Test-Path $path)) { return @() }
  $events = @()
  foreach ($line in (Get-Content $path -Encoding UTF8)) {
    if ($line.Trim() -eq "") { continue }
    try { $events += ($line | ConvertFrom-Json) } catch { }
  }
  return $events
}

function Wait-ForEvent($label, $match, $timeoutSec) {
  $deadline = (Get-Date).AddSeconds($timeoutSec)
  while ((Get-Date) -lt $deadline) {
    $found = Get-Events | Where-Object { & $match $_ } | Select-Object -First 1
    if ($found -ne $null) { return $found }
    if ($script:crew -ne $null -and $script:crew.HasExited) {
      Start-Sleep -Seconds 1
      $found = Get-Events | Where-Object { & $match $_ } | Select-Object -First 1
      if ($found -ne $null) { return $found }
      throw "the crew exited (code $($script:crew.ExitCode)) while waiting for $label"
    }
    Start-Sleep -Milliseconds 500
  }
  throw "timed out after $timeoutSec s waiting for $label"
}

function Show-Tail($tag) {
  foreach ($kind in @("out", "err")) {
    $file = Join-Path $scratch "crew-$tag.$kind.txt"
    if ((Test-Path $file) -and ((Get-Item $file).Length -gt 0)) {
      Say "--- crew-$tag.$kind.txt (tail) ---"
      Get-Content $file -Tail 15 -Encoding UTF8 | ForEach-Object { Say $_ }
    }
  }
}

function Test-Evidence($key) {
  $events = Get-Events
  $dir = Get-RunDir
  $problems = @()

  # (a) a crash line and a resume line
  $crash = $events | Where-Object { $_.agent -eq "crew" -and $_.step -eq "crash" -and $_.msg -like "previous crew*" } | Select-Object -First 1
  $resume = $events | Where-Object { $_.step -eq "resume" -and $_.msg -eq "resume $key at FIXING" } | Select-Object -First 1
  if ($crash -eq $null) { $problems += "(a) no 'previous crew ... died' line" } else { Say "(a) crash:  $($crash.msg)" }
  if ($resume -eq $null) { $problems += "(a) no 'resume $key at FIXING' line" } else { Say "(a) resume: $($resume.msg)" }

  # (b) no key reaches LOCAL_DONE twice
  $done = @($events | Where-Object { $_.step -eq "LOCAL_DONE" })
  $twice = @($done | Group-Object job | Where-Object { $_.Count -gt 1 })
  if ($twice.Count -gt 0) { $problems += "(b) $($twice[0].Name) reached LOCAL_DONE $($twice[0].Count) times" }
  Say "(b) LOCAL_DONE events: $($done.Count) ($(@($done | ForEach-Object { $_.job }) -join ', ')); none twice: $($twice.Count -eq 0)"

  # (c) no journal warning anywhere, and the journal is explicit
  $absent = 0
  $files = @(Get-ChildItem $scratch -Recurse -File -Include "*.txt", "run.log", "run.jsonl" -ErrorAction SilentlyContinue)
  foreach ($file in $files) {
    $hits = Select-String -Path $file.FullName -Pattern "OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT" -SimpleMatch -Encoding UTF8
    if ($hits) { $absent += @($hits).Count }
  }
  $sources = @($events | Where-Object { $_.step -eq "start" } | ForEach-Object { $_.data.toolJournalSource })
  $badSource = @($sources | Where-Object { $_ -ne "explicit" })
  if ($absent -gt 0) { $problems += "(c) OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT appears $absent time(s)" }
  if ($sources.Count -eq 0 -or $badSource.Count -gt 0) { $problems += "(c) toolJournalSource is not explicit (got: $($sources -join ', '))" }
  Say "(c) OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT hits: $absent; toolJournalSource: $($sources -join ', ')"

  # (d) nothing was pushed
  $remote = git -C $target ls-remote origin "refs/heads/$branchPrefix*" 2>&1
  if ($LASTEXITCODE -ne 0) { $problems += "(d) git ls-remote failed: $remote" }
  elseif ($remote) { $problems += "(d) the remote has $branchPrefix branches: $remote" }
  Say "(d) git ls-remote origin '$branchPrefix*': $(if ($remote) { $remote } else { '(empty)' })"

  # (e) the worktree's diff is the one-line Number.parseInt fix
  $wt = Get-ChildItem $wtPlug -Directory -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($wt -eq $null) { $problems += "(e) no worktree is left in $wtPlug" }
  else {
    $stat = git -C $wt.FullName diff HEAD~1 HEAD --numstat 2>&1
    $patch = git -C $wt.FullName diff HEAD~1 HEAD -U0 2>&1
    $added = @($patch | Where-Object { $_ -match '^\+[^+]' })
    $removed = @($patch | Where-Object { $_ -match '^-[^-]' })
    $isFix = ($added.Count -eq 1) -and ($removed.Count -eq 1) -and ($added[0] -match 'Number\.parse(Int|Float)\(')
    if (-not $isFix) { $problems += "(e) the diff is not the 1-line Number.parse fix: $stat" }
    Say "(e) worktree $($wt.FullName)"
    Say "    $stat"
    Say "    $($removed -join ' ')"
    Say "    $($added -join ' ')"
  }
  return $problems
}

try {
  Remove-PlugWorktrees
  New-ScratchConfig

  Start-Crew "first"
  $fixing = Wait-ForEvent "a job in FIXING" { param($e) $e.step -eq "FIXING" } 600
  $key = $fixing.job
  Say "job $key is in FIXING: killing the crew (taskkill /T /F /PID $($script:crew.Id))"
  Stop-Crew
  Start-Sleep -Seconds 2

  Start-Crew "second"
  $ended = Wait-ForEvent "$key to end" { param($e) $e.job -eq $key -and ($e.step -eq "LOCAL_DONE" -or $e.step -eq "ABANDONED") } 900
  if ($ended.step -ne "LOCAL_DONE") { throw "job $key ended $($ended.step): $($ended.msg)" }
  Say "job $key reached LOCAL_DONE after the restart"
  Stop-Crew

  $problems = @(Test-Evidence $key)
  if ($problems.Count -gt 0) { $script:failure = ($problems -join "; ") }
}
catch {
  $script:failure = $_.Exception.Message
  Show-Tail "first"
  Show-Tail "second"
}
finally {
  Stop-Crew
  Start-Sleep -Seconds 1
  Remove-PlugWorktrees
}

if ($script:failure -ne $null) {
  Write-Host "PLUG TEST: FAIL $($script:failure)"
  exit 1
}
Write-Host "PLUG TEST: PASS"
exit 0
