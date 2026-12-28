#Requires -Version 7.2

<#
.SYNOPSIS
Runs release/checklist.md: starts the release image, fills test channels, watches Discord and writes the results.

.DESCRIPTION
Discord takes commands and button presses only from a person, so those stay yours. For each step the script makes the
channels, prints what to do, watches the server until it has happened, and writes "pass" or "fail" into the checklist.
What only eyes can judge is recorded afterwards with -Seen or -Fail. It never asks a question: stop it at any time and
run it again, and steps that already say "pass" are left out.

It reads DISCORD_TOKEN from .env and prints it nowhere. It writes into channels it makes itself and into the one you
name with -OldChannelId. Use a server kept only for testing.

.PARAMETER GuildId
The test server.
.PARAMETER SecondUserId
Your second account, an ordinary member. Without it the steps that need one are left out.
.PARAMETER OldChannelId
A channel with messages older than 14 days that may be emptied. A bot cannot make old messages.
.PARAMETER BulkChannelId
The same for step 7.1, which needs 100 of them. Without this it is -OldChannelId, emptied once for both.
.PARAMETER Only
Run only these steps, such as -Only 2.1,9.2.
.PARAMETER Skip
Leave these steps out.
.PARAMETER Seen
Record that you saw what these steps expect. It runs nothing.
.PARAMETER Fail
Record these steps as failed. It runs nothing.
.PARAMETER Cleanup
Delete the channels and roles this script made. Needs -Force.

.EXAMPLE
./release/run-checklist.ps1 -GuildId 123 -SecondUserId 456
.EXAMPLE
./release/run-checklist.ps1 -Seen 2.2,9.1
#>
[CmdletBinding()]
param(
    [string]$GuildId,
    [string]$SecondUserId,
    [string]$OldChannelId,
    [string]$BulkChannelId,
    [string[]]$Only,
    [string[]]$Skip,
    [string[]]$Seen,
    [string[]]$Fail,
    [switch]$Cleanup,
    [switch]$Force,
    [int]$Bulk = 3000,
    [int]$Large = 1500,
    [int]$TimeoutMinutes = 15,
    [string]$TimeZoneId = 'UTC',
    [switch]$SkipBuild,
    [switch]$NoDocker,
    # The rest is for testing this script.
    [string]$ApiBase = 'https://discord.com/api/v10',
    [string]$Root,
    [double]$PollSeconds = 5,
    [double]$SettleSeconds = 10
)

Set-StrictMode -Version 1
$ErrorActionPreference = 'Stop'
if (-not $Root) { $Root = Split-Path $PSScriptRoot -Parent }
Set-Location $Root
[Environment]::CurrentDirectory = (Get-Location).Path
$checklist = Join-Path $Root 'release/checklist.md'
$work = Join-Path $Root 'release/.run'
$stateFile = Join-Path $work 'state.json'
New-Item -ItemType Directory -Force $work | Out-Null

# `pwsh -File` hands a list over as one text.
$Only = @($Only -split ',' | Where-Object { $_ })
$Skip = @($Skip -split ',' | Where-Object { $_ })
$Seen = @($Seen -split ',' | Where-Object { $_ })
$Fail = @($Fail -split ',' | Where-Object { $_ })

$state = @{ done = @{}; channels = @(); roles = @() }
if (Test-Path $stateFile) { $state = Get-Content $stateFile -Raw | ConvertFrom-Json -AsHashtable }
function Save-State { $state | ConvertTo-Json -Depth 5 | Set-Content $stateFile }
# What ran through was for one version of the bot.
$version = if (Test-Path package.json) { (Get-Content package.json -Raw | ConvertFrom-Json).version }
if ($state.version -ne $version) { $state.done = @{}; $state.bulkDone = $null; $state.sentence = $null; $state.goodbyeSeen = $null; $state.version = $version }
if (-not $GuildId) { $GuildId = $state.guild }
if (-not $SecondUserId) { $SecondUserId = $state.second }
if (-not $OldChannelId) { $OldChannelId = $state.old }
if (-not $BulkChannelId) { $BulkChannelId = $state.bulk ?? $OldChannelId }

#region The checklist
function Get-Rows {
    foreach ($line in Get-Content $checklist) {
        if ($line -match '^\| (\d+\.\d+) \|(.*)\|(.*)\|(.*)\|\s*$') {
            [pscustomobject]@{ Id = $Matches[1]; Do = $Matches[2].Trim(); Expect = $Matches[3].Trim(); Result = $Matches[4].Trim() }
        }
    }
}

function Set-Result([string]$Id, [string]$Word) {
    $cell = "| $Word $([DateTime]::UtcNow.ToString('yyyy-MM-dd')) |"
    $lines = foreach ($line in Get-Content $checklist) {
        if ($line.StartsWith("| $Id |")) { $line -replace '\|[^|]*\|\s*$', $cell } else { $line }
    }
    [IO.File]::WriteAllText($checklist, ($lines -join "`n") + "`n")
    Write-Host "  $Id $Word" -ForegroundColor ($Word -eq 'pass' ? 'Green' : 'Red')
}
#endregion

#region Discord
$token = $null
function Get-Setting([string]$Name) {
    $line = Get-Content (Join-Path $Root '.env') | Where-Object { $_ -match "^\s*$Name\s*=" } | Select-Object -Last 1
    if ($line) { ($line -split '=', 2)[1].Trim().Trim('"', "'") }
}

# Waits out Discord's rate limits, and a passing fault of its own where asking twice changes nothing. Any other
# answer is returned, or with -Must has to be a success.
function Invoke-Discord([string]$Method, [string]$Path, $Body, [switch]$Must, [switch]$Once) {
    $send = @{
        Method = $Method; Uri = "$ApiBase$Path"; SkipHttpErrorCheck = $true; TimeoutSec = 60
        Headers = @{ Authorization = "Bot $token" }; UserAgent = 'DiscordBot (https://github.com/The-Running-Dev/SubZeroDev.DiscordBot, 1.0)'
    }
    if ($null -ne $Body) { $send.Body = ($Body | ConvertTo-Json -Depth 8 -Compress); $send.ContentType = 'application/json' }
    $tries = 0
    while ($true) {
        try { $answer = Invoke-WebRequest @send } catch {
            # No network, or Discord unreachable: the same as a wait, but not forever.
            if (++$tries -ge 12) { throw }
            Start-Sleep -Seconds ([Math]::Min(30, 2 * $tries))
            continue
        }
        $status = [int]$answer.StatusCode
        if ($status -ge 500 -and $Method -eq 'GET' -and ++$tries -lt 12) { Start-Sleep -Seconds ([Math]::Min(30, 2 * $tries)); continue }
        $json = if ($answer.Content) { $answer.Content | ConvertFrom-Json -NoEnumerate }
        $wait = 0.0
        if ($answer.Headers['X-RateLimit-Remaining'] -and "$($answer.Headers['X-RateLimit-Remaining'])" -eq '0') {
            $wait = [double]::Parse("$($answer.Headers['X-RateLimit-Reset-After'])", [cultureinfo]::InvariantCulture)
        }
        if ($status -eq 429) {
            $wait = [double]$json.retry_after
            if (-not $Once) { Start-Sleep -Seconds ($wait + 0.05); continue }
        }
        if ($Must -and $status -ge 300) { throw "Discord answered $status to $Method $Path`: $($answer.Content)" }
        return [pscustomobject]@{ Status = $status; Body = $json; Wait = $wait }
    }
}

# The ID a message sent at this moment would have, which is how Discord orders them.
function Get-Snowflake([DateTime]$At = [DateTime]::UtcNow) {
    $since2015 = ([DateTimeOffset]$At).ToUnixTimeMilliseconds() - 1420070400000
    [string]($since2015 -shl 22)
}

function Get-Messages([string]$Channel, [string]$Query = 'limit=100') {
    $found = (Invoke-Discord GET "/channels/$Channel/messages?$Query" -Must).Body
    foreach ($one in $found) { $one }
}

function Test-Message([string]$Channel, [string]$Message) {
    (Invoke-Discord GET "/channels/$Channel/messages/$Message").Status -eq 200
}

# Nothing left that is as old as $Marker or older. What the bot says about the clear comes after it.
function Test-Gone([string]$Channel, [string]$Marker) {
    @(Get-Messages $Channel "limit=1&before=$([long]$Marker + 1)").Count -eq 0
}

# The IDs of $Sent that are still there, oldest first. For at most 100.
function Get-Left([string]$Channel, [string[]]$Sent) {
    $there = @(Get-Messages $Channel | ForEach-Object id)
    foreach ($one in $Sent) { if ($there -contains $one) { $one } }
}

# Fills channels side by side, as each takes about one message a second. Returns the IDs sent to each, oldest first.
function Add-Messages([hashtable]$Want, [string]$Text = 'checklist') {
    $sent = @{}; $notBefore = @{}; $toGo = @{} + $Want; $total = ($Want.Values | Measure-Object -Sum).Sum; $count = 0
    foreach ($id in $Want.Keys) { $sent[$id] = [Collections.Generic.List[string]]::new() }
    while ($toGo.Count) {
        $now = [DateTime]::UtcNow
        $ready = @($toGo.Keys | Where-Object { -not $notBefore[$_] -or $notBefore[$_] -le $now })
        if (-not $ready.Count) { Start-Sleep -Milliseconds 50; continue }
        foreach ($id in $ready) {
            $answer = Invoke-Discord POST "/channels/$id/messages" @{ content = "$Text $($sent[$id].Count + 1)" } -Once
            $notBefore[$id] = [DateTime]::UtcNow.AddSeconds($answer.Wait)
            if ($answer.Status -eq 429) { continue }
            if ($answer.Status -ge 300) { throw "could not post to channel $id`: $($answer.Status)" }
            $sent[$id].Add($answer.Body.id)
            if (++$count % 250 -eq 0) { Write-Host "  posted $count of $total" }
            if (--$toGo[$id] -le 0) { $toGo.Remove($id) }
        }
    }
    $sent
}

function New-Sent([string]$Channel, [int]$Count) { @((Add-Messages @{ $Channel = $Count })[$Channel]) }

# Type 0 text, 2 voice, 4 category, 5 announcement, 15 forum.
function New-Channel([string]$Name, [int]$Type = 0, [string]$Parent, [hashtable]$Extra = @{}) {
    $body = @{ name = $Name; type = $Type } + $Extra
    if (-not $Parent -and $Type -ne 4) { $Parent = Get-Kept 'home' { (New-Channel 'checklist' 4).id } }
    if ($Parent) { $body.parent_id = $Parent }
    $answer = Invoke-Discord POST "/guilds/$GuildId/channels" $body
    if ($answer.Status -ge 300) {
        $hint = $Type -in 5, 15 ? ' Turn Community on in the server settings.' : ''
        throw "could not make #$Name (Discord answered $($answer.Status)).$hint"
    }
    $state.channels = @($state.channels) + $answer.Body.id
    Save-State
    $answer.Body
}

function New-Role([string]$Name, [string]$Permissions = '0') {
    $role = (Invoke-Discord POST "/guilds/$GuildId/roles" @{ name = $Name; permissions = $Permissions } -Must).Body
    $state.roles = @($state.roles) + $role.id
    Save-State
    $role.id
}

# A value made once and reused by later runs.
function Get-Kept([string]$Name, [scriptblock]$Make) {
    if (-not $state[$Name]) { $state[$Name] = & $Make; Save-State }
    $state[$Name]
}

function Get-LogChannel {
    $made = -not $state.log
    $id = Get-Kept 'log' { (New-Channel 'checklist-log').id }
    if ($made) { Write-Host "  On the dashboard, set the log channel to #checklist-log, now: $(Get-Link $id)" -ForegroundColor Yellow }
    $id
}

# The log entries since then that hold every part, newest first.
function Get-LogIds([string]$Since, [string[]]$Parts) {
    $log = Get-LogChannel
    foreach ($entry in Get-Messages $log) {
        if ([long]$entry.id -lt [long]$Since) { continue }
        $missing = @($Parts | Where-Object { -not $entry.content.Contains($_) })
        if (-not $missing) { $entry.id }
    }
}
function Test-Log([string]$Since, [string[]]$Parts) { @(Get-LogIds $Since $Parts).Count -gt 0 }

# Only an answer that says which it is: anything else must not read as "not there".
function Get-Found([string]$Path) {
    $found = Invoke-Discord GET $Path
    if ($found.Status -notin 200, 404) { throw "Discord answered $($found.Status) to GET $Path" }
    $found
}
function Get-Member { $found = Get-Found "/guilds/$GuildId/members/$SecondUserId"; if ($found.Status -eq 200) { $found.Body } }
function Test-Role([string]$Role) { $member = Get-Member; $member -and $member.roles -contains $Role }
function Test-TimedOut { $member = Get-Member; $member -and $member.communication_disabled_until -and [DateTimeOffset]$member.communication_disabled_until -gt [DateTimeOffset]::UtcNow }
# So that a warning rule left on does not keep the second account from the steps that follow.
function Remove-Timeout {
    if (Test-TimedOut) { Invoke-Discord PATCH "/guilds/$GuildId/members/$SecondUserId" @{ communication_disabled_until = $null } -Must | Out-Null }
}
function Test-Banned { (Get-Found "/guilds/$GuildId/bans/$SecondUserId").Status -eq 200 }
function Get-Link([string]$Channel) { "https://discord.com/channels/$GuildId/$Channel" }
function Show-Invite {
    $channel = Get-Kept 'invite' { (New-Channel 'checklist-invite').id }
    $answer = Invoke-Discord POST "/channels/$channel/invites" @{ max_age = 3600 }
    $link = $answer.Status -eq 200 ? "https://discord.gg/$($answer.Body.code)" : 'an invite link of your own'
    Write-Host "  Bring the second account back with $link"
}
#endregion

#region Steps
function Say([string]$Text) { Write-Host "  $Text" -ForegroundColor Cyan }
function Assert($Condition, [string]$Message) { if (-not $Condition) { throw "WRONG: $Message" } }

function Wait-For([string]$What, [scriptblock]$Until, [double]$Minutes = $TimeoutMinutes, [double]$Every = $PollSeconds) {
    Write-Host "  waiting for $What"
    $deadline = [DateTime]::UtcNow.AddMinutes($Minutes)
    while (-not (& $Until)) {
        if ([DateTime]::UtcNow -ge $deadline) { throw [TimeoutException]"gave up after $Minutes minutes waiting for $What" }
        Start-Sleep -Milliseconds ($Every * 1000)
    }
}

# A moment for the clear to finish, so that what stays is what it meant to keep.
function Wait-Settled { Start-Sleep -Milliseconds ($SettleSeconds * 1000) }

# A channel with messages, one command, and all of them gone.
function Test-Emptied([string]$Name, [string]$Command, [int]$Count = 3) {
    $channel = (New-Channel $Name).id
    $sent = New-Sent $channel $Count
    Say "In $(Get-Link $channel) run: $Command"
    Wait-For 'the channel to be empty' { Test-Gone $channel $sent[-1] }
    $channel
}

function New-Pinned([string]$Channel) {
    $sent = New-Sent $Channel 3
    $pin = Invoke-Discord PUT "/channels/$Channel/messages/pins/$($sent[0])"
    if ($pin.Status -ge 300) { Say "Pin the message 'checklist 1' yourself: $(Get-Link $Channel)/$($sent[0])" }
    Wait-For 'the pin' { @((Invoke-Discord GET "/channels/$Channel/messages/pins" -Must).Body.items | Where-Object { $_.message.id -eq $sent[0] }).Count }
    $sent
}

function Get-People([string]$Channel) {
    Get-Messages $Channel | Where-Object { -not ($_.author.PSObject.Properties['bot'] -and $_.author.bot) }
}

function Get-OldCount([string]$Channel) {
    @(Get-Messages $Channel "limit=100&before=$(Get-Snowflake ([DateTime]::UtcNow.AddDays(-14)))").Count
}

# Empties a channel that holds old messages, by the owner's own /clear.
function Clear-Old([string]$Channel, [int]$Post, [int]$Needed, [string]$Also) {
    $old = Get-OldCount $Channel
    if ($old -lt $Needed) { throw [TimeoutException]"NOT READY: $(Get-Link $Channel) has $old messages older than 14 days, and $Needed are needed" }
    $sent = New-Sent $Channel $Post
    Say "In $(Get-Link $Channel) run /clear and press Confirm$Also. THIS EMPTIES THAT CHANNEL."
    Wait-For 'the channel to be empty' { Test-Gone $Channel $sent[-1] } 600
}

function Invoke-Compose { Invoke-Program docker compose @args }
function Invoke-Program {
    $program = $args[0]
    # Kept a list, or a single argument would be handed over letter by letter.
    $rest = @($args | Select-Object -Skip 1)
    & $program @rest
    if ($LASTEXITCODE -ne 0) { throw "$program $($rest -join ' ') ended with $LASTEXITCODE" }
}

function Stop-Bot { if ($NoDocker) { Say 'Stop the bot.' } else { Invoke-Compose stop bot } }
function Start-Bot { if ($NoDocker) { Say 'Start the bot.' } else { Invoke-Compose start bot } }

function Get-Metrics {
    # From inside, which works while the container has no network.
    $script = "fetch('http://127.0.0.1:9100/metrics').then(r=>r.text()).then(t=>process.stdout.write(t))"
    $values = @{}
    foreach ($line in Invoke-Compose exec -T bot node -e $script) {
        if ($line -match '^([a-z_]+) ([\d.]+)$') { $values[$Matches[1]] = [double]$Matches[2] }
    }
    $values
}

# What a step needs, what runs for it, and what only you can judge. A step without Run is judged by you alone.
$steps = [ordered]@{
    '1.1'  = @{ Needs = 'old'; Look = 'The report says the channel is clean.'; Run = {
            if ($BulkChannelId -eq $OldChannelId -and (Get-OldCount $OldChannelId) -ge 100) {
                Clear-Old $OldChannelId $Bulk 100 ', then watch /clears'
                $state.bulkDone = $BulkChannelId
            } else { Clear-Old $OldChannelId 5 1 }
        }
    }
    '2.1'  = @{ Run = {
            $channel = Test-Emptied 'checklist-2-1' '/clear, then Confirm'
            Assert ((Invoke-Discord GET "/channels/$channel").Status -eq 200) 'the channel is gone'
        }
    }
    '2.2'  = @{ Look = 'A clear warning came before Confirm.'; Run = {
            $old = New-Channel 'checklist-2-2' -Extra @{ topic = 'checklist'; permission_overwrites = @(@{ id = $GuildId; type = 0; allow = '0'; deny = '64' }) }
            New-Sent $old.id 3 | Out-Null
            Say "In $(Get-Link $old.id) run: /clear method: recreate, then Confirm"
            Wait-For 'the old channel to be gone' { (Invoke-Discord GET "/channels/$($old.id)").Status -eq 404 }
            Wait-Settled
            $new = @((Invoke-Discord GET "/guilds/$GuildId/channels" -Must).Body | Where-Object { $_.name -eq $old.name -and $_.parent_id -eq $old.parent_id })
            Assert ($new.Count -eq 1) "$($new.Count) channels took its name and place"
            $state.channels = @($state.channels) + $new[0].id
            Assert ($new[0].position -eq $old.position) 'the position differs'
            $rules = { param($c) ($c.permission_overwrites | Sort-Object id | ForEach-Object { "$($_.id):$($_.allow):$($_.deny)" }) -join ' ' }
            Assert ((& $rules $new[0]) -eq (& $rules $old)) 'the permissions differ'
        }
    }
    '3.1'  = @{ Run = {
            $channel = (New-Channel 'checklist-3-1').id
            $sent = New-Sent $channel 6
            Say "In $(Get-Link $channel) run: /clear last: 3, then Confirm"
            Wait-For 'messages to go' { @(Get-Left $channel $sent).Count -lt 6 }
            Wait-Settled
            Assert ((@(Get-Left $channel $sent) -join ' ') -eq ($sent[0..2] -join ' ')) 'not exactly the newest 3 went'
        }
    }
    '3.2'  = @{ Run = {
            $channel = (New-Channel 'checklist-3-2').id
            Say "Write 2 messages from each of your two accounts in $(Get-Link $channel)"
            Wait-For 'messages from two people' { @(Get-People $channel | ForEach-Object { $_.author.id } | Sort-Object -Unique).Count -ge 2 }
            Wait-Settled
            $before = @(Get-People $channel)
            Say 'Run there: /clear user: <one of the two>, then Confirm'
            Wait-For 'messages to go' { @(Get-People $channel).Count -lt $before.Count }
            Wait-Settled
            $now = @(Get-People $channel)
            $gone = @($before | Where-Object { $now.id -notcontains $_.id } | ForEach-Object { $_.author.id } | Sort-Object -Unique)
            Assert ($gone.Count -eq 1) 'messages of both went'
            Assert (@($now | Where-Object { $_.author.id -eq $gone[0] }).Count -eq 0) 'some of theirs stayed'
        }
    }
    '3.3'  = @{ Run = {
            $first = (New-Channel 'checklist-3-3-before').id
            $second = (New-Channel 'checklist-3-3-after').id
            $old = Add-Messages @{ $first = 3; $second = 3 }
            $now = [DateTime]::UtcNow
            $line = [DateTime]::new($now.Year, $now.Month, $now.Day, $now.Hour, $now.Minute, 0, [DateTimeKind]::Utc).AddMinutes(1)
            Write-Host '  waiting for the next minute, so that a date can lie between old and new messages'
            Start-Sleep -Milliseconds ([Math]::Max(0, ($line.AddSeconds(5) - [DateTime]::UtcNow).TotalMilliseconds))
            $new = Add-Messages @{ $first = 3; $second = 3 }
            $date = $line.ToString('yyyy-MM-dd HH:mm')
            Say "In $(Get-Link $first) run: /clear before: $date, then Confirm"
            Say "In $(Get-Link $second) run: /clear after: $date, then Confirm"
            Wait-For 'both clears' { -not @(Get-Left $first $old[$first]) -and -not @(Get-Left $second $new[$second]) }
            Wait-Settled
            Assert (@(Get-Left $first $new[$first]).Count -eq 3) 'before: took newer messages'
            Assert (@(Get-Left $second $old[$second]).Count -eq 3) 'after: took older messages'
        }
    }
    '3.4'  = @{ Run = {
            $channel = (New-Channel 'checklist-3-4').id
            Say "Write 2 messages from your second account in $(Get-Link $channel)"
            Wait-For 'its messages' { @(Get-People $channel).Count -ge 2 }
            $people = @(Get-People $channel | ForEach-Object id)
            $bots = New-Sent $channel 3
            Say 'Run there: /clear from: bots, then Confirm'
            Wait-For "the bot's messages to go" { -not @(Get-Left $channel $bots) }
            Wait-Settled
            Assert (@(Get-Left $channel $people).Count -eq $people.Count) 'from: bots took messages of people'
            $bots = New-Sent $channel 3
            Say 'Run there: /clear from: people, then Confirm'
            Wait-For "the people's messages to go" { -not @(Get-Left $channel $people) }
            Wait-Settled
            Assert (@(Get-Left $channel $bots).Count -eq 3) 'from: people took messages of bots'
        }
    }
    '4.1'  = @{ Run = {
            $channel = Get-Kept 'aged' { (New-Channel 'checklist-4-1').id }
            # Only messages still there can show a run: an earlier one, or anything else, may have taken them.
            if (-not $state.agedSent -or @(Get-Left $channel $state.agedSent).Count -lt 3) {
                if ($state.agedSent) { Say 'The day-old messages are gone already, so new ones are posted. Remove any schedule on #checklist-4-1.' }
                $state.agedSent = New-Sent $channel 3; $state.agedAt = [DateTime]::UtcNow.ToString('o'); Save-State
            }
            $ready = ([DateTimeOffset]$state.agedAt).AddHours(25)
            if ([DateTimeOffset]::UtcNow -lt $ready) { throw [TimeoutException]"LATER: its messages have to be a day old. Run -Only 4.1 after $($ready.ToLocalTime().ToString('yyyy-MM-dd HH:mm'))" }
            $new = New-Sent $channel 2
            Say "Run: /schedule add channel: #checklist-4-1 every-hours: 1 older-than-days: 1, then Confirm"
            Wait-For 'the run, within the hour' { -not @(Get-Left $channel $state.agedSent) } 75
            Assert (@(Get-Left $channel $new).Count -eq 2) 'newer messages went too'
            Say 'Remove that schedule with /schedule remove.'
        }
    }
    '4.2'  = @{ Run = {
            $channel = (New-Channel 'checklist-4-2').id
            $sent = New-Sent $channel 3
            $due = [TimeZoneInfo]::ConvertTimeBySystemTimeZoneId([DateTimeOffset]::UtcNow.AddMinutes(5), $TimeZoneId)
            $day = $due.ToString('ddd', [cultureinfo]::InvariantCulture).ToLowerInvariant()
            Say "Now run: /schedule add channel: #checklist-4-2 weekdays: $day time: $($due.ToString('HH:mm')), then Confirm"
            Wait-For 'the run' { Test-Gone $channel $sent[-1] } 12
            Assert ([DateTimeOffset]::UtcNow -ge $due.AddMinutes(-1)) 'it ran before its time'
            Say 'Remove that schedule with /schedule remove.'
        }
    }
    '4.3'  = @{ Look = 'The setup warned that channels added later are cleared too.'; Run = {
            Get-LogChannel | Out-Null
            $category = (New-Channel 'checklist-4-3' 4).id
            $first = (New-Channel 'checklist-4-3-first' -Parent $category).id
            $sent = New-Sent $first 2
            $since = Get-Snowflake
            Say "Run: /schedule add channel: (the category checklist-4-3) every-hours: 1, then Confirm"
            Wait-For 'the first run, within the hour' { Test-Gone $first $sent[-1] } 75
            $added = (New-Channel 'checklist-4-3-added' -Parent $category).id
            $later = @(New-Sent $added 1)
            Wait-For 'the next run, which clears the added channel' { Test-Gone $added $later[-1] } 75
            Wait-For 'the log to name it' { Test-Log $since 'added to its category', "<#$added>" } 2
            Say 'Remove that schedule with /schedule remove.'
        }
    }
    '5.1'  = @{ Look = 'Both were listed before Confirm.'; Run = {
            $a = (New-Channel 'checklist-5-1-a').id
            $b = (New-Channel 'checklist-5-1-b').id
            $sent = Add-Messages @{ $a = 3; $b = 3 }
            Say "Run: /clear channels: #checklist-5-1-a #checklist-5-1-b, then Confirm"
            Wait-For 'both to be empty' { (Test-Gone $a $sent[$a][-1]) -and (Test-Gone $b $sent[$b][-1]) }
        }
    }
    '5.2'  = @{ Look = 'All channels of the category were listed before Confirm.'; Run = {
            $category = (New-Channel 'checklist-5-2' 4).id
            $a = (New-Channel 'checklist-5-2-a' -Parent $category).id
            $b = (New-Channel 'checklist-5-2-b' -Parent $category).id
            $sent = Add-Messages @{ $a = 3; $b = 3 }
            Say "Run: /clear channel: (the category checklist-5-2), then Confirm"
            Wait-For 'both to be empty' { (Test-Gone $a $sent[$a][-1]) -and (Test-Gone $b $sent[$b][-1]) }
        }
    }
    '6.1'  = @{ Run = {
            $category = (New-Channel 'checklist-6-1' 4).id
            $text = (New-Channel 'checklist-6-1-text' -Parent $category).id
            $news = (New-Channel 'checklist-6-1-news' 5 $category).id
            $forum = (New-Channel 'checklist-6-1-forum' 15 $category).id
            $voice = (New-Channel 'checklist-6-1-voice' 2 $category).id
            $thread = (Invoke-Discord POST "/channels/$text/threads" @{ name = 'checklist'; type = 11 } -Must).Body.id
            $posts = foreach ($n in 1..2) { (Invoke-Discord POST "/channels/$forum/threads" @{ name = "checklist $n"; message = @{ content = 'checklist' } } -Must).Body.id }
            $sent = Add-Messages @{ $text = 3; $news = 3; $voice = 3; $thread = 3 }
            Say "Run: /clear channel: (the category checklist-6-1), then Confirm"
            Wait-For 'the thread, the posts and the three channels to be empty' {
                -not @(@($thread) + $posts | Where-Object { (Invoke-Discord GET "/channels/$_").Status -ne 404 }) -and
                -not @($text, $news, $voice | Where-Object { -not (Test-Gone $_ $sent[$_][-1]) })
            }
        }
    }
    '6.2'  = @{ Run = {
            $channel = (New-Channel 'checklist-6-2').id
            $outside = New-Sent $channel 2
            $thread = (Invoke-Discord POST "/channels/$channel/threads" @{ name = 'checklist'; type = 11 } -Must).Body.id
            $sent = New-Pinned $thread
            Say "In $(Get-Link $channel) run: /clear keep-pinned: True, then Confirm"
            Wait-For 'the clear' { (Test-Gone $channel $outside[-1]) -and @(Get-Left $thread $sent).Count -le 1 }
            Wait-Settled
            Assert ((@(Get-Left $thread $sent) -join ' ') -eq $sent[0]) 'the thread did not keep just the pin'
        }
    }
    '6.3'  = @{ Run = {
            $forum = (New-Channel 'checklist-6-3' 15).id
            Write-Host '  making 40 posts'
            $posts = @(foreach ($n in 1..40) { (Invoke-Discord POST "/channels/$forum/threads" @{ name = "checklist $n"; message = @{ content = 'checklist' } } -Must).Body.id })
            Say "Run: /clear channel: #checklist-6-3, then Confirm"
            $alive = { @((Invoke-Discord GET "/guilds/$GuildId/threads/active" -Must).Body.threads | ForEach-Object id | Where-Object { $posts -contains $_ }) }
            $open = @()
            $deadline = [DateTime]::UtcNow.AddMinutes($TimeoutMinutes)
            while (($open = @(& $alive)).Count -eq $posts.Count) {
                if ([DateTime]::UtcNow -ge $deadline) { throw [TimeoutException]'gave up waiting for the clear to start' }
                Start-Sleep -Milliseconds 500
            }
            # Posts are taken newest first, so the oldest are the ones not reached yet.
            $replies = @{}
            foreach ($post in $open | Sort-Object { [long]$_ } | Select-Object -First 5) {
                $answer = Invoke-Discord POST "/channels/$post/messages" @{ content = 'a reply during the clear' }
                if ($answer.Status -eq 200) { $replies[$post] = $answer.Body.id }
            }
            Wait-For 'the clear to end' { -not @(& $alive | Where-Object { -not $replies[$_] }) }
            Wait-Settled
            $kept = @(& $alive | Where-Object { $replies[$_] -and (@(Get-Messages $_ | ForEach-Object id) -join ' ') -eq $replies[$_] })
            if (-not $kept) { throw [TimeoutException]'NOT SHOWN: every post went before a reply reached it. Run -Only 6.3 again' }
        }
    }
    '7.1'  = @{ Needs = 'old'; Look = '/clears showed progress rising and recreating was pointed out as faster.'; Run = {
            if ($state.bulkDone -ne $BulkChannelId -or $Only -contains '7.1') { Clear-Old $BulkChannelId $Bulk 100 ', then watch /clears' }
        }
    }
    '8.1'  = @{ Run = {
            $channel = (New-Channel 'checklist-8-1').id
            $sent = New-Pinned $channel
            Say "In $(Get-Link $channel) run /clear and press Confirm"
            Wait-For 'the channel to be empty' { Test-Gone $channel $sent[-1] }
        }
    }
    '8.2'  = @{ Run = {
            $channel = (New-Channel 'checklist-8-2').id
            $sent = New-Pinned $channel
            Say "In $(Get-Link $channel) run: /clear keep-pinned: True, then Confirm"
            Wait-For 'the other messages to go' { @(Get-Left $channel $sent).Count -le 1 }
            Wait-Settled
            Assert ((@(Get-Left $channel $sent) -join ' ') -eq $sent[0]) 'the pinned message went'
        }
    }
    '8.3'  = @{ Look = 'The warning said that pins are lost.'; Run = {
            $old = New-Channel 'checklist-8-3'
            $channel = $old.id
            New-Pinned $channel | Out-Null
            Say "In $(Get-Link $channel) run: /clear method: recreate, then Confirm"
            Wait-For 'the old channel to be gone' { (Invoke-Discord GET "/channels/$channel").Status -eq 404 }
            # So that -Cleanup takes the one made in its place too.
            Wait-Settled
            $state.channels = @($state.channels) + @((Invoke-Discord GET "/guilds/$GuildId/channels" -Must).Body | Where-Object { $_.name -eq $old.name -and $_.parent_id -eq $old.parent_id } | ForEach-Object id)
        }
    }
    '9.1'  = @{ Look = 'Command and dashboard both showed channels, method, rough count and Confirm, and nothing was deleted.'; Run = {
            $channel = (New-Channel 'checklist-9-1').id
            New-Sent $channel 3 | Out-Null
            Say "In $(Get-Link $channel) run /clear, and start a clear of it on the dashboard. Press no Confirm."
        }
    }
    '9.2'  = @{ Look = 'It started at once, without a Confirm button.'; Run = { Test-Emptied 'checklist-9-2' '/clear skip-confirmation: True' | Out-Null } }
    '9.3'  = @{ Look = 'It started at once, without a Confirm button.'; Run = { Test-Emptied 'checklist-9-3' 'nothing here: on the dashboard, hold Shift and press Clear for #checklist-9-3' | Out-Null } }
    '10.1' = @{ Look = 'The bot asked no question when it came back.'; Run = {
            $channel = (New-Channel 'checklist-10-1').id
            $sent = New-Sent $channel 2
            Say "Run: /schedule add channel: #checklist-10-1 every-hours: 1, then Confirm. Then leave it: about 5 hours, unattended."
            Wait-For 'the first run, within the hour' { Test-Gone $channel $sent[-1] } 75
            $usual = [DateTime]::UtcNow
            Stop-Bot
            $sent = New-Sent $channel 2
            # Half an hour past a usual time, so that keeping the times and counting an hour from the return differ.
            Write-Host '  stopped for three and a half hours'
            Start-Sleep -Seconds (3.5 * 3600)
            Start-Bot
            Wait-For 'the one late run' { Test-Gone $channel $sent[-1] } 10
            $sent = New-Sent $channel 2
            Start-Sleep -Seconds 300
            Assert (@(Get-Left $channel $sent).Count -eq 2) 'it ran again straight after the late run'
            Wait-For 'the next usual run' { Test-Gone $channel $sent[-1] } 75
            $off = ([DateTime]::UtcNow - $usual).TotalMinutes % 60
            Assert ([Math]::Min($off, 60 - $off) -le 5) 'the next run was not at the usual time'
            Say 'Remove that schedule with /schedule remove.'
        }
    }
    '11.1' = @{ Look = 'The report says that the fourth channel was cancelled.'; Run = {
            $names = 'a', 'b', 'c', 'd'
            $channels = @($names | ForEach-Object { (New-Channel "checklist-11-1-$_").id })
            $want = @{}; foreach ($one in $channels) { $want[$one] = $Large }
            $sent = Add-Messages $want
            $whole = { param($c) (Test-Message $c $sent[$c][0]) -and (Test-Message $c $sent[$c][-1]) }
            Say "Run: /clear channels: $(($names | ForEach-Object { "#checklist-11-1-$_" }) -join ' '), then Confirm. The bot is stopped at once; then about 65 minutes, unattended."
            Wait-For 'the clear to start' { @($channels | Where-Object { -not (& $whole $_) }).Count -ge 1 } -Every 0.5
            Stop-Bot
            Start-Sleep -Seconds (61 * 60)
            Start-Bot
            Wait-For 'three channels to be empty' { @($channels | Where-Object { Test-Gone $_ $sent[$_][-1] }).Count -ge 3 } 60
            Start-Sleep -Seconds 120
            $untouched = @($channels | Where-Object { & $whole $_ })
            if (-not $untouched -and -not @($channels | Where-Object { -not (Test-Gone $_ $sent[$_][-1]) })) {
                throw [TimeoutException]'NOT SHOWN: all four had started before the stop. Run -Only 11.1 -Large 3000'
            }
            Assert ($untouched.Count -eq 1) 'the fourth channel was not left alone'
        }
    }
    '12.1' = @{ Needs = 'user'; Look = '/history lists the warning, the timeout and the kick.'; Run = {
            Get-LogChannel | Out-Null
            $since = Get-Snowflake
            Say 'Run on the second account: /warn, then /timeout (10m), then /kick'
            Wait-For 'the timeout' { (Test-TimedOut) -or -not (Get-Member) }
            Wait-For 'the kick' { -not (Get-Member) }
            Wait-For 'the warning and the timeout in the log' { (Test-Log $since 'warned', "<@$SecondUserId>") -and (Test-Log $since 'A member was timed out', "<@$SecondUserId>") } 2
            Show-Invite
            Wait-For 'the second account to be back' { Get-Member }
        }
    }
    '12.2' = @{ Needs = 'user'; Run = {
            Say 'Run on the second account: /ban duration: 2m'
            Wait-For 'the ban' { Test-Banned }
            $since = [DateTime]::UtcNow
            Wait-For 'the ban to end by itself' { -not (Test-Banned) } 6
            Assert (([DateTime]::UtcNow - $since).TotalSeconds -gt 60) 'the ban ended too early'
            Show-Invite
            Wait-For 'the second account to be back' { Get-Member }
            Say 'Run on it: /ban with no duration'
            Wait-For 'the ban' { Test-Banned }
            Start-Sleep -Seconds 180
            Assert (Test-Banned) 'a ban with no duration ended'
            Invoke-Discord DELETE "/guilds/$GuildId/bans/$SecondUserId" -Must | Out-Null
            Show-Invite
            Wait-For 'the second account to be back' { Get-Member }
        }
    }
    '13.1' = @{ Needs = 'user'; Run = {
            Invoke-Discord PATCH "/guilds/$GuildId/members/$SecondUserId" @{ communication_disabled_until = [DateTime]::UtcNow.AddHours(1).ToString('o') } -Must | Out-Null
            Say 'The second account is now timed out. Run: /untimeout on it'
            Wait-For 'the timeout to end' { -not (Test-TimedOut) }
        }
    }
    '14.1' = @{ Run = {
            $channel = (New-Channel 'checklist-14-1').id
            Say "In $(Get-Link $channel) run: /slowmode seconds: 30"
            Wait-For 'slow mode' { (Invoke-Discord GET "/channels/$channel" -Must).Body.rate_limit_per_user -eq 30 }
        }
    }
    '15.1' = @{ Needs = 'user'; Run = {
            Get-LogChannel | Out-Null
            Remove-Timeout
            Say 'On the dashboard set a timeout after 3 warnings. Void earlier warnings of the second account with /history.'
            $since = Get-Snowflake
            $member = "<@$SecondUserId>"
            Say 'Then /warn it 3 times.'
            Wait-For 'the timeout from the third warning' { @(Get-LogIds $since 'A member was timed out', $member).Count }
            $out = [long]@(Get-LogIds $since 'A member was timed out', $member)[-1]
            $warned = @(Get-LogIds $since 'A member was warned', $member | Where-Object { [long]$_ -lt $out }).Count
            if ($warned -lt 3) { throw [TimeoutException]"NOT SHOWN: timed out after $warned new warnings. Void the earlier ones and run -Only 15.1" }
            Assert ($warned -eq 3) "it took $warned warnings"
            Assert (Test-TimedOut) 'the log names a timeout, but the account is not timed out'
            Remove-Timeout
            Say 'The script ends that timeout. Remove the warning rule on the dashboard once 15.2 no longer needs it.'
        }
    }
    '15.2' = @{ Look = 'A moderator who may not time out gave 3 warnings: they counted, and the log channel asked someone who can.' }
    '16.1' = @{ Needs = 'user'; Run = {
            Get-LogChannel | Out-Null
            $since = Get-Snowflake
            $channel = Test-Emptied 'checklist-16-1' '/clear, then Confirm'
            Say 'Then /warn the second account.'
            Wait-For 'both in the log channel' { (Test-Log $since "<#$channel>") -and (Test-Log $since 'warned', "<@$SecondUserId>") }
            Wait-Settled
            Remove-Timeout
        }
    }
    '17.1' = @{ Look = "The dashboard lists the member's earlier warnings and actions." }
    '18.1' = @{ Needs = 'user'; Run = {
            $channel = Get-Kept 'welcome' { (New-Channel 'checklist-welcome').id }
            $name = (Invoke-Discord GET "/guilds/$GuildId" -Must).Body.name
            Say 'On the dashboard turn welcome on, channel #checklist-welcome, text: Welcome {member} to {server}, you make {count}'
            Say 'Then let the second account leave the server and join again.'
            $since = Get-Snowflake
            Show-Invite
            Wait-For 'the welcome with all three filled in' {
                @(Get-Messages $channel | Where-Object { [long]$_.id -gt [long]$since -and $_.content -match "<@!?$SecondUserId>" -and $_.content.Contains($name) -and $_.content -match 'make [\d,]+' }).Count
            }
        }
    }
    '19.1' = @{ Needs = 'user'; Run = {
            $channel = Get-Kept 'goodbye' { (New-Channel 'checklist-goodbye').id }
            $state.goodbyeSeen = $null
            Say 'On the dashboard turn goodbye on, channel #checklist-goodbye. Then let the second account leave.'
            $since = Get-Snowflake
            Wait-For 'the second account to leave' { -not (Get-Member) }
            Wait-For 'the goodbye' { @(Get-Messages $channel | Where-Object { [long]$_.id -gt [long]$since }).Count } 2
            $state.goodbyeSeen = $true
            Show-Invite
            Wait-For 'the second account to be back' { Get-Member }
        }
    }
    '19.2' = @{ Needs = 'user'; Run = {
            $channel = Get-Kept 'goodbye' { (New-Channel 'checklist-goodbye').id }
            if (-not $state.goodbyeSeen) { throw [TimeoutException]'NOT READY: run step 19.1 first' }
            Say 'On the dashboard turn goodbye off. Then let the second account leave and join again.'
            $since = Get-Snowflake
            Wait-For 'it to leave' { -not (Get-Member) }
            Show-Invite
            Wait-For 'it to be back' { Get-Member }
            Wait-Settled
            Assert (-not @(Get-Messages $channel | Where-Object { [long]$_.id -gt [long]$since }).Count) 'a goodbye was posted'
        }
    }
    '20.1' = @{ Needs = 'user'; Run = {
            $role = Get-Kept 'autoRole' { New-Role 'checklist-auto' }
            Say 'On the dashboard set checklist-auto as automatic role. Then let the second account leave and join again.'
            Wait-For 'it to leave' { -not (Get-Member) }
            Show-Invite
            Wait-For 'it to have the role' { Test-Role $role }
        }
    }
    '21.1' = @{ Needs = 'user'; Run = {
            $roles = 'buttons', 'menu', 'reactions' | ForEach-Object { Get-Kept "pick-$_" { New-Role "checklist-$_" } }
            Say 'On the dashboard make three self-role messages: buttons with checklist-buttons, a menu with checklist-menu, reactions with checklist-reactions.'
            Say 'With the second account, pick each role and unpick it again.'
            $had = @{}; $dropped = @{}
            Wait-For 'each of the three roles to come and go' {
                $member = Get-Member
                foreach ($role in $roles) {
                    if ($member.roles -contains $role) { $had[$role] = $true } elseif ($had[$role]) { $dropped[$role] = $true }
                }
                $dropped.Count -eq 3
            }
        }
    }
    '21.2' = @{ Needs = 'user'; Run = {
            $a = Get-Kept 'one-a' { New-Role 'checklist-one-a' }
            $b = Get-Kept 'one-b' { New-Role 'checklist-one-b' }
            Say 'On the dashboard make a self-role message with checklist-one-a and checklist-one-b, limited to one pick.'
            Say 'With the second account pick a, wait 10 seconds, then pick b.'
            Wait-For 'the first pick' { Test-Role $a }
            Wait-For 'the second pick' { Test-Role $b }
            Wait-Settled
            Assert (-not (Test-Role $a)) 'both roles are kept'
        }
    }
    '22.1' = @{ Look = 'After a few minutes of chat, /rank and /leaderboard show the member and more XP.' }
    '23.1' = @{ Needs = 'user'; Run = {
            $role = Get-Kept 'levelRole' { New-Role 'checklist-level' }
            Say 'On the dashboard set checklist-level as the role for level 1, then chat with the second account until it reaches it. If it is at level 1 or higher already, first take its XP away with /xp.'
            Wait-For 'the role' { Test-Role $role } 60
        }
    }
    '24.1' = @{ Look = 'A higher rate gives more XP per message, an excluded channel none, and time in voice with another person counts.' }
    '25.1' = @{ Needs = 'user'; Run = {
            Get-LogChannel | Out-Null
            $since = Get-Snowflake
            Say 'Run: /xp member: (the second account) change: 100 reason: test'
            Wait-For 'the correction in the log' { Test-Log $since 'XP was corrected', "<@$SecondUserId>" }
        }
    }
    '26.1' = @{ Look = '/about, /feature and /settings each answer; a feature turned off stops working until turned on.' }
    '27.1' = @{ Look = 'On the dashboard a setting changes and applies, and the log, warnings and leaderboard can be read.' }
    '27.2' = @{ Needs = 'user'; Look = 'The clear started on the dashboard was cancelled there.'; Run = {
            $channel = (New-Channel 'checklist-27-2').id
            $sent = New-Sent $channel $Large
            Remove-Timeout
            Say 'On the dashboard start a clear of #checklist-27-2 and cancel it at once. Then time out the second account there.'
            Wait-For 'the timeout' { Test-TimedOut }
            Remove-Timeout
            Wait-Settled
            if (Test-Gone $channel $sent[-1]) { throw [TimeoutException]'NOT SHOWN: the clear ended before it was cancelled. Run -Only 27.2 -Large 5000' }
        }
    }
    '28.1' = @{ Look = 'The permissions page names Manage Messages and #checklist-28-1.'; Run = {
            $channel = (New-Channel 'checklist-28-1').id
            $bot = (Invoke-Discord GET '/users/@me' -Must).Body.id
            Invoke-Discord PUT "/channels/$channel/permissions/$bot" @{ type = 1; allow = '0'; deny = '8192' } -Must | Out-Null
            Say 'The bot may no longer manage messages in #checklist-28-1. Open the permissions page on the dashboard.'
        }
    }
    '29.1' = @{ Look = 'With the second account without rights, /clear, /kick and the dashboard settings are all refused.' }
    '29.2' = @{ Needs = 'user'; Look = 'With only Manage Messages the second account can clear, and nothing more.'; Run = {
            $role = Get-Kept 'manager' { New-Role 'checklist-manager' '8192' }
            Invoke-Discord PUT "/guilds/$GuildId/members/$SecondUserId/roles/$role" -Must | Out-Null
            Say 'The second account now has Manage Messages through checklist-manager. Try /clear, /kick and the dashboard with it.'
        }
    }
    '30.1' = @{ Needs = 'user', 'docker'; Run = {
            Get-LogChannel | Out-Null
            $sentence = $state.sentence ?? "the heron counted $([guid]::NewGuid().ToString('N').Substring(0, 8)) lanterns"
            $name = (Invoke-Discord GET '/users/@me' -Must).Body.username
            $channel = (New-Channel 'checklist-30-1').id
            $since = Get-Snowflake
            Say "With the second account write in $(Get-Link $channel): a mention of the bot $name (the account, not its role), then exactly: $sentence"
            Say 'Without the mention Discord hides the text from the bot. Then /warn that account.'
            Wait-For 'the sentence' { @(Get-People $channel | Where-Object { $_.content.Contains($sentence) }).Count }
            $state.sentence = $sentence
            Save-State
            Wait-For 'the warning in the log' { Test-Log $since 'warned', "<@$SecondUserId>" }
            $copy = Join-Path $work 'backup.sqlite'
            Remove-Item $copy -ErrorAction Ignore
            Invoke-Compose run --rm --entrypoint rm bot -f /data/backup.sqlite
            Invoke-Compose run --rm bot backup /data/backup.sqlite
            Invoke-Compose cp bot:/data/backup.sqlite $copy
            Invoke-Compose run --rm --entrypoint rm bot /data/backup.sqlite
            node tools/find-secrets.ts --text $sentence $copy | Write-Host
            Assert ($LASTEXITCODE -eq 0) 'the sentence is in the backup, or the search failed'
            Remove-Timeout
        }
    }
    '31.1' = @{ Look = 'After removing the bot and inviting it again, settings, warnings and XP are still there.' }
    '31.2' = @{ Run = { Invoke-Program npm test } }
    '32.1' = @{ Look = '/my-data shows what is held, and after /my-data delete it is gone (second account).' }
    '32.2' = @{ Look = 'After leaving the server, the second account can delete from the dashboard.' }
    '33.1' = @{ Look = 'On a machine with none of your accounts, following the README from source gives a working /clear and sign-in.' }
    '34.1' = @{ Needs = 'docker'; Run = {
            $parts = Invoke-Compose run --rm -T --entrypoint cat bot /app/parts.txt
            $rows = @($parts | Where-Object { $_ -and -not $_.StartsWith('#') })
            $rows | Set-Content (Join-Path $work 'parts.txt')
            Assert ($rows.Count -gt 0) 'the list is empty'
            $bad = @($rows | Where-Object { @($_ -split "`t" | Where-Object { $_ -and $_ -ne '?' }).Count -lt 3 })
            Assert (-not $bad) "no version or licence: $($bad -join '; ')"
        }
    }
    '35.1' = @{ Needs = 'docker'; Run = {
            Invoke-Compose logs bot | Set-Content (Join-Path $work 'bot-1.log')
            $port = (Get-Setting 'PORT') ?? '8080'
            Assert ((Invoke-RestMethod "http://127.0.0.1:$port/healthz").healthy) '/healthz is not healthy'
            Assert ((Invoke-RestMethod 'http://127.0.0.1:9100/metrics') -match 'bot_servers') '/metrics does not answer'
        }
    }
    '35.2' = @{ Needs = 'docker'; Run = {
            $channel = (New-Channel 'checklist-35-2').id
            New-Sent $channel 2 | Out-Null
            $due = [TimeZoneInfo]::ConvertTimeBySystemTimeZoneId([DateTimeOffset]::UtcNow.AddMinutes(5), $TimeZoneId)
            $day = $due.ToString('ddd', [cultureinfo]::InvariantCulture).ToLowerInvariant()
            Say "Now run: /schedule add channel: #checklist-35-2 weekdays: $day time: $($due.ToString('HH:mm')), then Confirm"
            $cut = $due.AddSeconds(-120) - [DateTimeOffset]::UtcNow
            Start-Sleep -Milliseconds ([Math]::Max(0, $cut.TotalMilliseconds))
            $container = Invoke-Compose ps -q bot
            $network = Invoke-Program docker inspect -f '{{range $name, $value := .NetworkSettings.Networks}}{{$name}}{{end}}' $container
            Say "The bot's network is cut for 8 minutes. This computer stays online."
            Invoke-Program docker network disconnect $network $container
            try {
                Start-Sleep -Seconds 480
                $during = Get-Metrics
            } finally {
                Invoke-Program docker network connect $network $container
            }
            if ($during.bot_schedules_late -lt 1) { throw [TimeoutException]"NOT SHOWN: no schedule was late during the cut. Was it entered in time, and is -TimeZoneId $TimeZoneId the server's? Run -Only 35.2 again" }
            $big = (New-Channel 'checklist-35-2-large').id
            $sent = New-Sent $big $Large
            Say "In $(Get-Link $big) run /clear and press Confirm"
            Wait-For 'the large clear' { Test-Gone $big $sent[-1] } 60
            $after = Get-Metrics
            Write-Host "  reconnects $($after.bot_reconnects_total), fresh starts $($after.bot_fresh_starts_total), rate limit waits $($after.bot_rate_limit_waits_total), deleted $($after.bot_messages_deleted_total)"
            Assert ($after.bot_reconnects_total + $after.bot_fresh_starts_total -ge 1) 'no reconnect is counted'
            Assert ($after.bot_messages_deleted_total -ge $Large) 'the clear is not counted'
            if ($after.bot_rate_limit_waits_total -lt 1) { throw [TimeoutException]'NOT SHOWN: no rate limit was met. Run -Only 35.2 -Large 3000' }
            Say 'Remove that schedule with /schedule remove.'
        }
    }
    '36.1' = @{ Run = {
            $open = @(Get-Rows | Where-Object { [version]$_.Id -lt [version]'36.0' -and -not $_.Result.StartsWith('pass') } | ForEach-Object Id)
            if ($open) { throw [TimeoutException]"NOT READY: still without pass: $($open -join ', ')" }
        }
    }
    '37.1' = @{ Look = 'LICENSE is AGPL-3.0 and no page of the bot offers anything paid or locked.'; Run = {
            $repo = Invoke-RestMethod 'https://api.github.com/repos/The-Running-Dev/SubZeroDev.DiscordBot'
            Assert (-not $repo.private -and $repo.license.spdx_id -eq 'AGPL-3.0') 'the repository is not public under AGPL-3.0'
        }
    }
    '38.1' = @{ Look = 'Every reply and page met above was in English.' }
    '39.1' = @{ Needs = 'docker'; Run = {
            if (-not $state.sentence) { throw [TimeoutException]'NOT READY: run step 30.1 first' }
            $log1 = Join-Path $work 'bot-1.log'
            $log2 = Join-Path $work 'bot-2.log'
            if (-not (Test-Path $log1)) { throw [TimeoutException]'NOT READY: run step 35.1 first' }
            Invoke-Compose logs bot | Set-Content $log2
            $version = (Get-Content package.json -Raw | ConvertFrom-Json).version
            node tools/find-secrets.ts --env .env --text $state.sentence --history --image "subzerodev-discordbot:$version-amd64" $log1 $log2 | Write-Host
            $first = $LASTEXITCODE
            node tools/find-secrets.ts --env .env --image "subzerodev-discordbot:$version-arm64" | Write-Host
            Assert ($first -eq 0 -and $LASTEXITCODE -eq 0) 'something was found, or the search failed'
        }
    }
    '40.1' = @{ Run = {
            $version = (Get-Content package.json -Raw | ConvertFrom-Json).version
            foreach ($file in 'compose.yaml', 'env.example') {
                $answer = Invoke-WebRequest "https://github.com/The-Running-Dev/SubZeroDev.DiscordBot/releases/download/v$version/$file" -SkipHttpErrorCheck
                if ([int]$answer.StatusCode -eq 404) { throw [TimeoutException]'NOT READY: nothing is published yet' }
                Assert ([int]$answer.StatusCode -eq 200) "$file does not download"
            }
        }
    }
    '40.2' = @{ Look = 'On a machine with none of your accounts, "From a published release" in the README works: /clear and sign-in.' }
}
#endregion

#region Recording and cleaning up
$rows = @{}; foreach ($row in Get-Rows) { $rows[$row.Id] = $row }
$unknown = @($Only + $Skip + $Seen + $Fail | Where-Object { -not $rows[$_] })
if ($unknown) { throw "the checklist has no step $($unknown -join ', ')" }

if ($Seen -or $Fail) {
    foreach ($id in $Fail) { Set-Result $id 'fail' }
    foreach ($id in $Seen) {
        if ($steps[$id].Run -and -not $state.done[$id]) { Write-Warning "$id has not run through yet. Run it first with -Only $id." } else { Set-Result $id 'pass' }
    }
    return
}

if (-not (Test-Path '.env')) {
    Copy-Item '.env.example' '.env'
    throw "Fill in $(Join-Path $Root '.env') with the test application's token and client secret, then run this again."
}
$token = Get-Setting 'DISCORD_TOKEN'
if (-not $token) { throw 'DISCORD_TOKEN is empty in .env' }

if ($Cleanup) {
    if (-not $Force) { throw "-Cleanup deletes the $(@($state.channels).Count) channels and $(@($state.roles).Count) roles this script made. Add -Force." }
    foreach ($id in @($state.channels)) { Invoke-Discord DELETE "/channels/$id" | Out-Null }
    foreach ($id in @($state.roles)) { Invoke-Discord DELETE "/guilds/$GuildId/roles/$id" | Out-Null }
    Remove-Item $stateFile
    Write-Host 'Removed.'
    return
}
if (-not $GuildId) { throw 'Give the test server: -GuildId <id>' }
if ($state.guild -and $state.guild -ne $GuildId) { throw "release/.run belongs to another server. Remove $stateFile to start over." }
$state.guild = $GuildId; $state.second = $SecondUserId; $state.old = $OldChannelId
if ($PSBoundParameters.ContainsKey('BulkChannelId')) { $state.bulk = $BulkChannelId }
Save-State
#endregion

#region The bot
if (-not $NoDocker) {
    foreach ($program in 'docker', 'node', 'npm', 'git') {
        if (-not (Get-Command $program -ErrorAction Ignore)) { throw "$program is not installed, or not on PATH" }
    }
    $arch = [Runtime.InteropServices.RuntimeInformation]::OSArchitecture -eq 'Arm64' ? 'arm64' : 'amd64'
    $extra = Join-Path $work 'metrics.yaml'
    "services:`n  bot:`n    environment:`n      METRICS_PORT: '9100'`n    ports:`n      - '127.0.0.1:9100:9100'" | Set-Content $extra
    $env:COMPOSE_FILE = (Join-Path $Root 'compose.release.yaml'), $extra -join [IO.Path]::PathSeparator
    $env:BOT_IMAGE = "subzerodev-discordbot:$version-$arch"
    # Its own name, so that it starts with an empty data volume and touches no other copy.
    $env:COMPOSE_PROJECT_NAME = 'release-checklist'
    if (-not $SkipBuild) {
        Invoke-Program npm ci
        Invoke-Program npm run build:release
    }
    Invoke-Compose run --rm bot check
    Invoke-Compose up -d
    $port = (Get-Setting 'PORT') ?? '8080'
    Wait-For 'the bot to be healthy' { try { (Invoke-RestMethod "http://127.0.0.1:$port/healthz").healthy } catch { $false } } 3
}
#endregion

#region The steps
$server = Invoke-Discord GET "/guilds/$GuildId/channels"
if ($server.Status -ne 200) { throw "the bot cannot see server $GuildId (Discord answered $($server.Status)). Invite it, or check the ID." }

$left = [Collections.Generic.List[string]]::new()
foreach ($row in Get-Rows) {
    $id = $row.Id
    $step = $steps[$id]
    if ($Only) { if ($Only -notcontains $id) { continue } }
    elseif ($Skip -contains $id -or $row.Result.StartsWith('pass')) { continue }
    elseif ($id.StartsWith('40.')) { continue }
    elseif ($state.done[$id] -and $step.Look) { $left.Add("$id has run; if you saw it, -Seen $id  ($($step.Look))"); continue }
    Write-Host "`n$id  $($row.Do)"
    Write-Host "     expected: $($row.Expect)"
    $missing = if ($step.Needs -contains 'user' -and -not $SecondUserId) { '-SecondUserId' }
    elseif ($step.Needs -contains 'old' -and -not $OldChannelId) { '-OldChannelId' }
    elseif ($step.Needs -contains 'docker' -and $NoDocker) { 'Docker' }
    if ($missing) { $left.Add("$id needs $missing"); Write-Host "  left out: needs $missing"; continue }
    if (-not $step.Run) {
        Say $step.Look
        $left.Add("$id judge it, then -Seen $id  ($($step.Look))")
        continue
    }
    # A run that fails leaves nothing for -Seen to pass.
    $state.done.Remove($id)
    Save-State
    try {
        & $step.Run
        $state.done[$id] = $true
        Save-State
        if ($step.Look) { $left.Add("$id if you saw it, -Seen $id  ($($step.Look))") } else { Set-Result $id 'pass' }
    } catch [TimeoutException] {
        $message = $_.Exception.Message
        $left.Add("$id $message")
        Write-Warning "$id $message"
        # Nobody is doing the steps: waiting out each of them in turn would help nobody.
        if ($message.StartsWith('gave up')) { break }
    } catch {
        if ($_.Exception.Message.StartsWith('WRONG: ')) { Set-Result $id 'fail' }
        $left.Add("$id $($_.Exception.Message)")
        Write-Warning "$id $($_.Exception.Message)"
    }
}
if ($left.Count) { Write-Host "`nStill open:"; $left | ForEach-Object { Write-Host "  $_" } }
else { Write-Host "`nNothing left open." }
#endregion
