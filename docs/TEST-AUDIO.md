# Audio on the web for testing nottee

Found by a web search on 24 December 2026. Nothing was downloaded and
nothing was listened to: language, number of speakers and quality come from
the text of each page. "Unverified" marks what the page did not show.

All of these are single mixed tracks, except AMI and ICSI, which also have
one file per person. nottee records two tracks, so a test needs the tracks to
be built first, as `test/v2/make_meeting.py` does for the simulated meetings.

## Where to start

| # | What | Size | Licence | What it tests |
| --- | --- | --- | --- | --- |
| 1 | DISPLACE 2023 development set, https://zenodo.org/records/8375161 | 1.6 GB zip | CC BY 4.0, no registration | The closest to real use: conversations of 3 to 5 people in Indian English mixed with Indian languages, with speaker references. How much of it is Malayalam is unverified. Recorded with one microphone in a room, so harder than a call |
| 2 | AMI Meeting Corpus, one group's four meetings (ES2002a to ES2002d), https://groups.inf.ed.ac.uk/ami/download/ | about 30 MB per meeting for the mix, 120 MB with one file per person; annotations 22 MB | CC BY 4.0 | Speaker splitting and words against a reference; the same four people across four recordings; the per-person files can be combined into nottee's two tracks |
| 3 | Earnings-22, the five calls of Indian companies (ids 4479944, 4481221, 4481552, 4482569, 4482613), https://github.com/revdotcom/speech-datasets/tree/main/earnings22 | about an hour each | CC BY-SA 4.0 | Indian-accented English in long recordings, with reference transcripts |
| 4 | LINUX Unplugged, three or four episodes in a row, feed https://feeds.jupiterbroadcasting.com/lup | about 80 MB each, 75 to 100 minutes | CC BY-SA 4.0 (stated on the show page) | Long recordings; the same three voices in every episode; subtitle files as a rough reference |
| 5 | Joseph Thomas interviews on archive.org (13 items, for example https://archive.org/details/Interview-SreevalsanJMenon) | 28 to 76 MB each | CC BY-NC-ND 2.5 India: local testing only, no altered copies passed on | The only free Malayalam interview series found; probably one interviewer throughout. Spoken language unverified. No reference: judged by ear |
| 6 | NASA "Houston We Have a Podcast", one episode, https://www.nasa.gov/podcasts/houston-we-have-a-podcast/ | not stated | NASA media guidelines: generally not under copyright in the United States | Clean studio sound with three speakers and a transcript with speaker names: a quick baseline |
| 7 | Hacker Public Radio "Community News", https://hackerpublicradio.org/series/0047.html | 1.5 hours each | CC BY-SA 4.0 | Amateur microphones and recurring hosts: closer to the sound of a real call |
| 8 | SPRING-INX Malayalam release 2, https://huggingface.co/datasets/SPRINGLab/SPRING_INX_Malayalam_R2 | 8.68 GB | CC BY 4.0 (stated only on the AIKosh mirror) | Malayalam with English words plus reference text, for the translate task only. Cut into single utterances, so not for speaker splitting |

## Main finding

English material and research sets are plentiful and clearly licensed.
Free Malayalam conversation is scarce. Apart from DISPLACE and the interview
series above, Malayalam audio on the web is read speech, one speaker, behind
a login, or under a licence that forbids altered copies.

## Other sources looked at

- **ICSI Meeting Corpus** (https://groups.inf.ed.ac.uk/ami/icsi/download/):
  75 real research meetings, about an hour each, CC BY 4.0, with transcripts.
- **VoxConverse** (https://github.com/joonson/voxconverse): debates and news,
  speaker references only, no transcripts, CC BY 4.0. The audio links come
  from GitHub and were not tried.
- **Earnings-21** (https://github.com/revdotcom/speech-datasets/tree/main/earnings21):
  44 calls of about an hour with transcripts and speaker references.
- **A podcast episode on Wikimedia Commons** with one Kenyan and one Indian
  speaker, 49 minutes 46 seconds, 33.71 MB, CC BY-SA 4.0, full text in the
  description:
  https://commons.wikimedia.org/wiki/File:Rachel_Kagoiya_%26_Anasuya_Sengupta_on_the_journey_to_DTI-EA_and_beyond.ogg
- **A Malayalam lecture on Wikimedia Commons**, one speaker, 46 minutes
  48 seconds, 24.91 MB, CC BY-SA 3.0:
  https://commons.wikimedia.org/wiki/File:Satheesh.ogg
- **Needs an account:** IndicVoices and Svarah (AI4Bharat, Hugging Face,
  CC BY 4.0), DISPLACE 2024 (signed terms).
- **Low value here (read speech, one speaker per clip):** OpenSLR 63
  Malayalam, IMaSC, Kathbath, Common Voice Malayalam. Common Voice also asks
  users not to determine who the speakers are, which a voice-recognition
  test would do.
- **Too large or too far off:** CHiME-6 (10 GB and more, dinner parties),
  MUCS 2021 (Hindi and Bengali with English, lectures, no Malayalam).

Not found: a podcast in Indian-accented English with a stated free licence
and a direct file, and a ready-made short conversational clip of 2 to
10 minutes. Excerpts can be cut from the long items.
