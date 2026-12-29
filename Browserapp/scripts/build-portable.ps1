param(
  [ValidateSet('without-kernel')]
  [string]$Variant = 'without-kernel'
)

$ErrorActionPreference = 'Stop'
$appRoot = Split-Path -Parent $PSScriptRoot

Push-Location $appRoot
try {
  $env:OPENBROWSER_PACKAGE_VARIANT = $Variant
  $env:OPENBROWSER_BUNDLE_KERNEL = 'false'
  & node (Join-Path $PSScriptRoot 'package-portable.js')
  if ($LASTEXITCODE -ne 0) {
    throw "便携版打包失败，退出码：$LASTEXITCODE"
  }
}
finally {
  Remove-Item Env:OPENBROWSER_PACKAGE_VARIANT -ErrorAction SilentlyContinue
  Remove-Item Env:OPENBROWSER_BUNDLE_KERNEL -ErrorAction SilentlyContinue
  Pop-Location
}
