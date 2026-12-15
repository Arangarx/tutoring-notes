# Generate tests/fixtures/preview-speech.wav for the real-preview Playwright run.
# This script owns the spoken sentence. It writes tests/fixtures/preview-speech.json
# (sentence, keywords, canary, sentenceSha256) and then speaks that sentence.
# The specs assert the json sentence equals the $sentence line below and that
# sentenceSha256 is sha256(sentence). Editing the sentence without re-running
# this script leaves a stale wav and fails that check.
#
# Silence guards (src/lib/whisper-guardrails.ts) drop a chunk only when it is
# empty or made entirely of hallucination material. This sentence has
# substantive words (quadratics, homework, Friday, Zanzibar), so it is kept.
# The recorder will not cut on silence before 25s
# (src/lib/recording/segment-policy.ts VAD_MIN_SEGMENT_SECONDS). Short breaks
# below VAD_SILENCE_HOLD_MS (1500) stay inside one utterance.
# Chrome fake capture loops the file; the lesson lets that loop run ~60s.

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Speech

$root = Split-Path -Parent $PSScriptRoot
$jsonPath = Join-Path $root "tests\fixtures\preview-speech.json"
$outPath = Join-Path $root "tests\fixtures\preview-speech.wav"

# Spoken text. The preview spec matches this assignment literally.
$sentence = "Today we practiced quadratics on page forty two, and the homework is due Friday in Zanzibar."
$keywords = @("quadratic", "friday", "homework")
$canary = "Zanzibar"
if ([string]::IsNullOrWhiteSpace($sentence)) { throw "preview speech sentence is empty." }
if ([string]::IsNullOrWhiteSpace($canary)) { throw "preview speech canary is empty." }
if (-not $sentence.ToLowerInvariant().Contains($canary.ToLowerInvariant())) {
  throw "The spoken sentence must contain the canary word '$canary'."
}
foreach ($keyword in @($keywords)) {
  if (-not $sentence.ToLowerInvariant().Contains(([string]$keyword).ToLowerInvariant())) {
    throw "Keyword '$keyword' is not in the spoken sentence."
  }
}

$sha = [System.Security.Cryptography.SHA256]::Create()
try {
  $hashBytes = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($sentence))
  $sentenceSha256 = ([System.BitConverter]::ToString($hashBytes)).Replace("-", "").ToLowerInvariant()
} finally {
  $sha.Dispose()
}

$payload = [ordered]@{
  sentence = $sentence
  keywords = @($keywords)
  canary = $canary
  sentenceSha256 = $sentenceSha256
}
$json = $payload | ConvertTo-Json -Compress -Depth 3
[System.IO.File]::WriteAllText($jsonPath, $json + "`n", (New-Object System.Text.UTF8Encoding $false))

$format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(
  48000,
  [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,
  [System.Speech.AudioFormat.AudioChannel]::Mono
)

function ConvertTo-SsmlText([string]$text) {
  return [System.Security.SecurityElement]::Escape($text)
}

function Write-SpeechWav([string]$path, [int]$repeats, [int]$rate) {
  $synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
  try {
    $synth.Rate = $rate
    $synth.SetOutputToWaveFile($path, $format)
    $pieces = New-Object System.Collections.Generic.List[string]
    $escaped = ConvertTo-SsmlText $sentence
    for ($i = 0; $i -lt $repeats; $i++) {
      [void]$pieces.Add($escaped)
      if ($i -lt $repeats - 1) { [void]$pieces.Add('<break time="400ms"/>') }
    }
    $body = ($pieces -join " ")
    $ssml = "<speak version=`"1.0`" xmlns=`"http://www.w3.org/2001/10/synthesis`" xml:lang=`"en-US`">$body</speak>"
    $synth.SpeakSsml($ssml)
  } finally {
    $synth.Dispose()
  }
}

function Read-WavInfo([string]$path) {
  $fs = [System.IO.File]::OpenRead($path)
  try {
    $br = New-Object System.IO.BinaryReader($fs)
    $riff = [System.Text.Encoding]::ASCII.GetString($br.ReadBytes(4))
    if ($riff -ne "RIFF") { throw "Not a RIFF wav: $path" }
    [void]$br.ReadInt32()
    $wave = [System.Text.Encoding]::ASCII.GetString($br.ReadBytes(4))
    if ($wave -ne "WAVE") { throw "Not a WAVE file: $path" }
    $audioFormat = 0
    $channels = 0
    $rate = 0
    $bits = 0
    $dataLen = 0
    while ($fs.Position -lt ($fs.Length - 8)) {
      $id = [System.Text.Encoding]::ASCII.GetString($br.ReadBytes(4))
      $len = $br.ReadInt32()
      if ($id -eq "fmt ") {
        $audioFormat = $br.ReadInt16()
        $channels = $br.ReadInt16()
        $rate = $br.ReadInt32()
        [void]$br.ReadInt32()
        [void]$br.ReadInt16()
        $bits = $br.ReadInt16()
        $rest = $len - 16
        if ($rest -gt 0) { [void]$br.ReadBytes($rest) }
      } elseif ($id -eq "data") {
        $dataLen = $len
        break
      } else {
        if ($len -gt 0) { [void]$br.ReadBytes($len) }
      }
    }
    if ($audioFormat -ne 1 -or $channels -ne 1 -or $rate -ne 48000 -or $bits -ne 16) {
      throw "Expected mono 16-bit PCM at 48000 Hz. Got format=$audioFormat channels=$channels rate=$rate bits=$bits."
    }
    if ($dataLen -le 0) { throw "Wav data chunk is empty." }
    return $dataLen / ($rate * $channels * ($bits / 8.0))
  } finally {
    $fs.Dispose()
  }
}

$chosen = $null
foreach ($attempt in @(
  @{ repeats = 3; rate = -1 },
  @{ repeats = 2; rate = -2 },
  @{ repeats = 4; rate = 0 },
  @{ repeats = 3; rate = -2 },
  @{ repeats = 2; rate = -1 }
)) {
  Write-SpeechWav $outPath $attempt.repeats $attempt.rate
  $seconds = Read-WavInfo $outPath
  if ($seconds -ge 20 -and $seconds -le 30) {
    $chosen = $seconds
    break
  }
}

if ($null -eq $chosen) {
  $last = Read-WavInfo $outPath
  throw "Could not land preview-speech.wav in 20-30s (last attempt ${last}s)."
}

Write-Host ("preview-speech.wav {0:N1}s mono 16-bit 48000 Hz" -f $chosen)
