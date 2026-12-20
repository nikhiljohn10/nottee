"""nottee engine (v2): local recording, Whisper transcription, speaker recognition.

Started by the hub as:  python -m nottee_engine --port 4318 --data <data folder>
It listens on 127.0.0.1 only and answers only requests that carry the token
the hub gave it. v1 (caption capture) never imports or needs this package.
"""

__version__ = "2.0.0"
