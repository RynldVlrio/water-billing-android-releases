# gradlew.ps1 — PowerShell Gradle wrapper (handles paths with & and spaces)
# Usage: .\gradlew.ps1 assembleDebug
#        .\gradlew.ps1 clean assembleRelease

$ErrorActionPreference = "Stop"

$projectRoot  = $PSScriptRoot
$wrapperJar   = Join-Path $projectRoot "gradle\wrapper\gradle-wrapper.jar"
$wrapperProps = Join-Path $projectRoot "gradle\wrapper\gradle-wrapper.properties"

if (-not (Test-Path $wrapperJar)) {
    Write-Error "gradle-wrapper.jar not found at: $wrapperJar"
    exit 1
}

# Locate java
$javaExe = "java"
if ($env:JAVA_HOME) {
    $candidate = Join-Path $env:JAVA_HOME "bin\java.exe"
    if (Test-Path $candidate) { $javaExe = $candidate }
}

$jvmArgs = @(
    "-Xmx2048m",
    "-Xms256m",
    "-Dfile.encoding=UTF-8",
    "-Dorg.gradle.appname=gradlew"
)

$gradleArgs = $args

Write-Host "Running Gradle with: $gradleArgs" -ForegroundColor Cyan

& $javaExe @jvmArgs -classpath $wrapperJar org.gradle.wrapper.GradleWrapperMain @gradleArgs
exit $LASTEXITCODE
