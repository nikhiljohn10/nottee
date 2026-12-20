# Writes spoken test sentences as WAV files with the voices Windows ships.
# Used by the v2 tests to build a fake meeting with known words and speakers.
# The tests pass this text to powershell -Command, so it runs under any
# execution policy. Keep it free of double quotes for that reason.
# By hand: set NOTTEE_SPEECH_OUT to the output folder, then run this file.
$Out = $env:NOTTEE_SPEECH_OUT
if (-not $Out) { throw 'Set NOTTEE_SPEECH_OUT to the output folder.' }
Add-Type -AssemblyName System.Speech
New-Item -ItemType Directory -Force -Path $Out | Out-Null
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
$voices = @($synth.GetInstalledVoices() | Where-Object { $_.Enabled } | ForEach-Object { $_.VoiceInfo.Name })
$format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$lines = @(
  @{ file = 'remote-a-1'; voice = 0; rate = 0;  text = 'Good morning everyone. The quarterly budget review is scheduled for Thursday afternoon.' },
  @{ file = 'remote-b-1'; voice = 1; rate = 0;  text = 'Thank you. I finished the supplier contract and sent the invoice to accounting yesterday.' },
  @{ file = 'remote-a-2'; voice = 0; rate = 0;  text = 'Excellent. We also need to order twelve new laptops before the end of November.' },
  @{ file = 'remote-b-2'; voice = 1; rate = 0;  text = 'I will prepare the purchase request and share the spreadsheet with the whole team.' },
  @{ file = 'owner-1';    voice = 2; rate = -1; text = 'Please remember that the warehouse inspection happens on Monday at nine.' },
  @{ file = 'owner-2';    voice = 2; rate = -1; text = 'I agree. The diamond shipment from Antwerp should arrive next Wednesday.' },
  @{ file = 'remote-a-3'; voice = 0; rate = 0;  text = 'Before we finish, does anybody have questions about the travel policy or the holiday calendar?' },
  @{ file = 'remote-b-3'; voice = 1; rate = 0;  text = 'No questions from my side. The marketing presentation is ready for the customer visit.' },
  # A second meeting: the same voices saying other things.
  @{ file = 'next-a-1';   voice = 0; rate = 0;  text = 'Welcome back. Today we discuss the insurance renewal and the new office lease.' },
  @{ file = 'next-b-1';   voice = 1; rate = 0;  text = 'I compared three insurance offers and the second one is the cheapest.' },
  @{ file = 'next-owner-1'; voice = 2; rate = -1; text = 'Good. Let us also check the delivery schedule for the Dubai exhibition.' },
  @{ file = 'next-a-2';   voice = 0; rate = 0;  text = 'The landlord wants an answer by Friday, so please read the document tonight.' },
  @{ file = 'next-b-2';   voice = 1; rate = 0;  text = 'I can call the broker tomorrow morning and ask for a written confirmation.' },
  @{ file = 'next-a-3';   voice = 0; rate = 0;  text = 'That covers everything from my side. Thank you both for your time.' }
)
foreach ($line in $lines) {
  $synth.SelectVoice($voices[$line.voice % $voices.Count])
  $synth.Rate = $line.rate
  $synth.SetOutputToWaveFile((Join-Path $Out ($line.file + '.wav')), $format)
  $synth.Speak($line.text)
}
$synth.SetOutputToNull()
$synth.Dispose()
$lines | ForEach-Object { [pscustomobject]@{ file = $_.file; voice = $voices[$_.voice % $voices.Count]; text = $_.text } } | ConvertTo-Json | Set-Content -Encoding utf8 (Join-Path $Out 'lines.json')
Write-Output ('voices: ' + ($voices -join ', '))
