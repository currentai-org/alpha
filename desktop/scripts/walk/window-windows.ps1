# Uses another program's window the way a person does, through Windows' accessibility interface.
# scripts/walk/windows.mjs calls it.
#
#   window-windows.ps1 <process id> tree
#   window-windows.ps1 <process id> press <button name>
#   window-windows.ps1 <process id> focus <button|field|secret> [name]
#   window-windows.ps1 <process id> keys <keys, as SendKeys writes them>
param([int]$Id, [string]$Do, [string]$What = '', [string]$Name = '')
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms
$Element = [System.Windows.Automation.AutomationElement]
$Type = [System.Windows.Automation.ControlType]

if ($Do -eq 'keys') {
	[System.Windows.Forms.SendKeys]::SendWait($What)
	exit
}

$ofProcess = New-Object System.Windows.Automation.PropertyCondition($Element::ProcessIdProperty, $Id)
$window = $Element::RootElement.FindFirst('Children', $ofProcess)
if (-not $window) { throw "process $Id has no window" }
$all = @($window) + @($window.FindAll('Descendants', [System.Windows.Automation.Condition]::TrueCondition))

function Find-Named([string]$Kind, [string]$Named) {
	foreach ($one in $all) {
		$now = $one.Current
		$is = switch ($Kind) {
			'button' { $now.ControlType -eq $Type::Button -or $now.ControlType -eq $Type::ComboBox }
			'field' { $now.ControlType -eq $Type::Edit -and -not $now.IsPassword }
			'secret' { $now.ControlType -eq $Type::Edit -and $now.IsPassword }
		}
		if ($is -and $now.Name -like "*$Named*") { return $one }
	}
	throw "no $Kind '$Named' in the window"
}

switch ($Do) {
	'tree' {
		foreach ($one in $all) { "$($one.Current.ControlType.ProgrammaticName) | $($one.Current.Name)" }
	}
	'press' {
		$button = Find-Named 'button' $What
		$button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
	}
	'focus' { (Find-Named $What $Name).SetFocus() }
	default { throw "no such command: $Do" }
}
