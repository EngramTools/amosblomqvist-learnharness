# Language coach

Community plugin for pronunciation coaching: speech-provider settings, a short clip
recorder, and scripted pronunciation assessment behind a provider-neutral judge interface.
Azure assesses both target languages; when a TonePerfect key is saved it assesses Mandarin
(`zh-CN`), adding per-syllable initial, final and tone decisions.

## Install from a release zip (no Node toolchain)

Download `language-coach-<version>.zip` from this repository's GitHub Releases (fork
releases use tags like `language-coach-v<version>`) or from
[EngramTools/learnharness-language-coach](https://github.com/EngramTools/learnharness-language-coach)
releases tagged `v<version>` for the community catalog. The archive contains a ready-made
`language-coach/dist/` tree — you do not build from source on the machine running
LearnHarness.

1. Open **Settings → Community plugins** and copy the plugins directory path shown there.
2. Unzip the download. Move or merge the extracted `language-coach` folder so the installed
   layout is:

   ```text
   <plugins-directory>/language-coach/dist/manifest.json
   ```

   If you already have `language-coach/data/` from an earlier install, leave that sibling
   `data/` folder in place and replace only `dist/`.
3. Return to **Settings → Community plugins**, click **Refresh**, then enable **Language
   coach**.
4. Restart LearnHarness if you updated a plugin that was already loaded.

No `npm`, compiler, or LearnHarness source checkout is required on this machine.

### macOS

The plugins directory is `~/Library/Application Support/LearnHarness/data/plugins`; unzip
the download in Finder.

### Windows

The plugins directory is `%APPDATA%\LearnHarness\data\plugins`; unzip the download in
File Explorer.

### Linux

The plugins directory is `~/.config/LearnHarness/data/plugins`; unzip the download in your
file manager.

Copy the path from Settings in step 1 rather than typing it: that path is authoritative.

## Azure and TonePerfect credentials

Open **Language coach** settings (gear on the plugin's page or **Settings → Community
plugins**).

- **Azure Speech key** — stored in this plugin's data directory and never handed to the
  frontend; the UI row only shows whether a key is saved. Create a key in the
  [Azure Speech resource](https://portal.azure.com) for your subscription. Recorded clips
  need it for an `en-US` target, and for a `zh-CN` target only when no TonePerfect key is
  saved. Reference audio always needs it, in either target language.
- **Azure Speech region** — the Azure region hosting that resource (for example `westus` or
  `eastus`). Recorded clips are sent to Azure for assessment when the target is `en-US`, or
  when the target is `zh-CN` and no TonePerfect key is saved. Reference audio is always sent
  to Azure, so it needs the region in either target language. The free-sentence clip in the
  passage speaking step is sent to Azure regardless of a saved TonePerfect key, because
  TonePerfect cannot assess unscripted speech; the single words in that step follow the usual
  routing.
- **TonePerfect key** — optional; stored like the Azure key. When it is set and the target
  language is `zh-CN`, Mandarin assessment uses TonePerfect instead of Azure. TonePerfect
  covers the assessment only: `zh-CN` reference audio is still synthesized by Azure, so the
  Azure Speech key and region stay required. A saved key can be replaced with a new one, or
  removed with **Remove TonePerfect key**; without it, Mandarin assessment goes to Azure
  again, so the Azure key and region are then required.
- **English and Mandarin reference voices** — Azure neural voice names, defaulting to
  `en-US-JennyNeural` and `zh-CN-XiaoxiaoNeural`. Saving a blank voice writes the default
  voice name to settings.
- **Target language** — `en-US` or `zh-CN`.
- **Learner first language** — saved with the coach profile (`coachProfile()` in
  `src/settings-store.ts`); teacher prompts that use it are planned but not implemented yet.

## Data and licence attributions

- **Plugin licence** — AGPL-3.0-only. The licence text ships inside the release zip at
  `language-coach/dist/LICENSE`, next to the bundles, and in the source repository as
  `plugins/language-coach/LICENSE`.
- **Bundled lexicons (reference audio)** — en-US reference TTS uses
  [cmu-pronouncing-dictionary](https://github.com/wooorm/cmu-pronouncing-dictionary),
  packaged under the ISC licence, whose data comes from the CMU Pronouncing Dictionary
  (CMUdict) under the BSD-style licence of
  [cmusphinx/cmudict](https://github.com/cmusphinx/cmudict). zh-CN reference TTS uses
  [pinyin-pro](https://github.com/zh-lx/pinyin-pro) under the MIT licence. See
  [Reference audio](#reference-audio) for how they are used.

The plugin build copies this README to `language-coach/dist/README.md`, and the release zip
packages the whole `dist/` tree, so the third-party notices below travel with the bundled
code.

### Third-party notices

- **HSK 2025 word list** — CC BY 4.0, [itsyujay/hsk3-vocabulary](https://github.com/itsyujay/hsk3-vocabulary)
  v2026.11.7. That is the dataset's release tag; the word list it carries is the 2025 HSK syllabus. The build
  downloads the pinned file (checksum-checked) and generates `dist/vocab/zh-CN.json` from it; neither is committed.

- **CC-CEDICT** — CC BY-SA 4.0. The build generates the glosses subset `dist/vocab/zh-CN-glosses.json` from the
  pinned CC-CEDICT download; that subset is licensed CC BY-SA 4.0, see `dist/vocab/zh-CN-glosses.NOTICE.txt`. The
  rest of the plugin stays AGPL-3.0-only.

- **CEFR-J Wordlist Version 1.6** — The CEFR-J Wordlist Version 1.6. Compiled by Yukio Tono, Tokyo University of
  Foreign Studies. Retrieved from <https://www.cefr-j.org/download.html> on 2026-12-10. The build downloads the
  pinned workbook (checksum-checked), which supplies the headwords, alias variants and CEFR-J levels
  in `dist/vocab/en-US.json`; neither the downloaded workbook nor `en-US.json` is committed. Used with a proper
  acknowledgement of the source, as the CEFR-J terms of use at <https://www.cefr-j.org/download.html> require.

- **ECDICT** — MIT License, Copyright (c) 2025 Linwei. The build generates the pronunciation, Chinese-gloss and inflected-form
  columns of `dist/vocab/en-US.json` from the pinned ECDICT download; neither the downloaded `ecdict.csv` nor
  `en-US.json` is committed. The rest of the plugin stays AGPL-3.0-only.

  Permission is hereby granted, free of charge, to any person obtaining a copy of this
  software and associated documentation files (the "Software"), to deal in the Software
  without restriction, including without limitation the rights to use, copy, modify, merge,
  publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons
  to whom the Software is furnished to do so, subject to the following conditions:

  The above copyright notice and this permission notice shall be included in all copies or
  substantial portions of the Software.

  THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED,
  INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A
  PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT
  HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
  OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
  SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

- **ts-fsrs** — MIT License, Copyright (c) 2025 Open Spaced Repetition. The plugin uses
  `ts-fsrs@5.2.3` for FSRS-6 review scheduling. The build copies the full MIT text to
  `language-coach/dist/FSRS-LICENSE.txt`; the source repository keeps it at
  `plugins/language-coach/FSRS-LICENSE.txt`.

- **pinyin-pro** — MIT License, Copyright (c) 2022-present zh-lx.

  Permission is hereby granted, free of charge, to any person obtaining a copy of this
  software and associated documentation files (the "Software"), to deal in the Software
  without restriction, including without limitation the rights to use, copy, modify, merge,
  publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons
  to whom the Software is furnished to do so, subject to the following conditions:

  The above copyright notice and this permission notice shall be included in all copies or
  substantial portions of the Software.

  THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED,
  INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR
  PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE
  FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
  OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
  DEALINGS IN THE SOFTWARE.

- **@pinyin-pro/data** — ISC License, from [chinese-data/pinyin-pro-data](https://github.com/chinese-data/pinyin-pro-data).
  The published package declares `"license": "ISC"` in its `package.json` and ships neither a `LICENSE` file
  nor a copyright line of its own. The ISC notice below applies to the pinned published package;
  the upstream repository separately supplies an MIT `LICENSE` naming
  `Copyright (c) 2024 Chinese-Data`. That copyright line is reproduced below with the ISC permission notice,
  so the notice the licence requires travels with every copy of the bundled dictionary: the build copies this
  README into `language-coach/dist/README.md` and the release zip packages the whole `dist/` tree. Only the
  `modern` segmentation dictionary (about 2 MB of the 55 MB unpacked package) is bundled, into the backend
  bundle, for the graded-passage coverage check.

  Copyright (c) 2024 Chinese-Data

  Permission to use, copy, modify, and/or distribute this software for any purpose with or
  without fee is hereby granted, provided that the above copyright notice and this
  permission notice appear in all copies.

  THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO
  THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT
  SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR
  ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION
  OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE
  USE OR PERFORMANCE OF THIS SOFTWARE.

- **cmu-pronouncing-dictionary** — ISC License, Copyright (c) 2015 Zeke Sikelianos.

  Permission to use, copy, modify, and/or distribute this software for any purpose with or
  without fee is hereby granted, provided that the above copyright notice and this
  permission notice appear in all copies.

  THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO
  THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT
  SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR
  ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION
  OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE
  USE OR PERFORMANCE OF THIS SOFTWARE.

- **CMU Pronouncing Dictionary data** — BSD-style licence, Copyright (C) 1993-2015 Carnegie
  Mellon University, from [cmusphinx/cmudict](https://github.com/cmusphinx/cmudict):

  Copyright (C) 1993-2015 Carnegie Mellon University. All rights reserved.

  Redistribution and use in source and binary forms, with or without modification, are
  permitted provided that the following conditions are met:

  1. Redistributions of source code must retain the above copyright notice, this list of
     conditions and the following disclaimer. The contents of this file are deemed to be
     source code.

  2. Redistributions in binary form must reproduce the above copyright notice, this list
     of conditions and the following disclaimer in the documentation and/or other
     materials provided with the distribution.

  This work was supported in part by funding from the Defense Advanced Research Projects
  Agency, the Office of Naval Research and the National Science Foundation of the United
  States of America, and by member companies of the Carnegie Mellon Sphinx Speech
  Consortium. We acknowledge the contributions of many volunteers to the expansion and
  improvement of this dictionary.

  THIS SOFTWARE IS PROVIDED BY CARNEGIE MELLON UNIVERSITY ``AS IS'' AND ANY EXPRESSED OR
  IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF
  MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL
  CARNEGIE MELLON UNIVERSITY NOR ITS EMPLOYEES BE LIABLE FOR ANY DIRECT, INDIRECT,
  INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO,
  PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
  INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT
  LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
  OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

Plugin recordings and assessment results stay in `<plugins-directory>/language-coach/data/`.
They are not sent except to the speech providers you configure (Azure and/or TonePerfect).
The learner profile is stored there too; it is not sent to those speech providers, but when
the teacher or practice agent calls `learner_profile`, the profile becomes tool output in
the conversation and is sent to the configured model provider like any other message.

## Settings reference

The credential rows are described under
[Azure and TonePerfect credentials](#azure-and-toneperfect-credentials); the **Learning
profile** rows are described under [Learning profile](#learning-profile).

## Learning profile

The **Learning profile** section of the settings view stores, per target language, the
learner's interests (up to 10) and working level. The working level is a **band**: one step
on that target language's proficiency scale. For `zh-CN` the bands are `HSK 1` to `HSK 6` on
the HSK (Hanyu Shuiping Kaoshi) scale, the Mandarin proficiency test whose syllabus this
plugin's word list follows (the bundled HSK word-list dataset, see
[Data and licence attributions](#data-and-licence-attributions)). For `en-US` they are `A1` to `B2` on the CEFR-J scale, the
Common European Framework of Reference for Languages as adapted for English learners in
Japan. Choose a band with the **Working level** select and select **Save**; the chosen level
is stored for that target language and selected again when the settings view reloads.
**Not set** clears the stored level.

Interests typed in the text field are separated by ASCII `,`, full-width `，` or enumeration
`、` commas, so text typed with a Chinese input method splits the same way. A saved interest
that itself contains a comma is kept whole when the learner adds another interest to the
field and saves.

Before choosing a passage topic, the teacher and practice agents call the `learner_profile`
tool to read the profile; they also use it before asking what the learner likes to read and
listen about. When `learner_profile` reports `needsInterests: true`, the teacher or practice
agent asks once what the learner likes to read and listen about, then stores the answer with
`save_interests`. The first `save_interests` call replaces the saved list, and every later
call replaces it too: there is no append, so the agent reads the profile first and sends the
complete updated list. After a list is saved they stop asking. `save_interests` rejects an
empty array (at least one interest is required); that rule applies to the tool only. Once a
list is saved, clearing the interests field and selecting **Save** stores an empty list.
That empty list counts as an answer, so
the agents stop asking the one-time interests question; on a profile whose interests were
never saved, saving a blank field leaves the question open.

The profile lives in `learner.json` in this plugin's data directory
(`<plugins-directory>/language-coach/data/`), beside the other plugin data. The same file
holds the learner's **word bank** — each banked word as `learning` or `known` — and the
graded-passage history.

### Placement check

The plugin registers a `placement-check` question type (tool `placement_check`). The teacher
poses it once when `learner_profile` shows no working level, and again only when the learner
asks to retake it; the payload is only `{ language }`.

A **placement run** is one pass through the bands of one language, from band 1 upward. The
question view draws the run's **seed** — a whole number from 0 to 4294967295 — once, when the
view mounts, and sends it with the answer; grading regenerates the items from that seed, so
the same seed always rebuilds the same items. A retake mounts a new view and therefore draws a
new seed.

The plugin builds every item from its word data: 8 meaning items per band. A `zh-CN` item
shows the Chinese headword with its pinyin reading as a hint and offers four English glosses
(CC-CEDICT) as the options; an `en-US` item shows the English headword with no hint and offers
four Chinese glosses (ECDICT) as the options. The headword's first gloss is the correct option,
and the four options are shuffled. Words of a band that share a first gloss are all left out.
The other three options are first glosses of band words that are not among the 8 items, taken in
turn from item to item, and never a meaning of the item's own word; where those words cannot give
three, the rest come from the other items of the band. Bands run from band 1 upward; a band
passes at 6 of 8, and the first band under 6 ends the run and becomes the working level (the
top band when every band passes). Grading regenerates the items from the run's seed and, in one
write of `learner.json`, sets the working level and banks the correctly answered words of the
working band as `known`. Words already in the bank are left unchanged, so a word banked as
`learning` stays `learning`.

## Graded passage

The teacher agent can pose a **graded passage** with the `graded_passage` tool: a short
reading text pitched at the learner's working band and written from their interests, plus
exactly three comprehension questions with four options each. The passage introduces 3 to 5
planned words that the word list places at or above that band, and each planned word appears
at least twice in the text.

Two terms carry the whole section. The **word list** is the vocabulary bundled for the target
language — the HSK list for `zh-CN` and the CEFR-J list for `en-US` (see
[Data and licence attributions](#data-and-licence-attributions)) — and the **working band**
is the learner's working level from the [Learning profile](#learning-profile), one step on
that language's proficiency scale. They denote the same stored numeric value: below means strictly less than
that value, and at or above means greater than or equal to it. Before posing it, the plugin checks the passage against
the word list:

- **Length**: 120 to 200 words for `en-US` (digit runs do not count, and each declared name
  counts as one word), or 100 to 200 Han characters for `zh-CN` (punctuation, digits and
  Latin letters do not count).
- **Coverage**: at least 95% of the passage's tokens must be known to the learner. Every
  word list word below the working band and every banked `known` headword enter the known
  set; then every banked `learning` headword is removed, including words below the working
  band. For example, at working level 2, band-1 `water` normally counts as known, but a
  `learning` entry for `water` makes its occurrences unknown for coverage. Declared proper
  names and numbers count as known; planned-word occurrences are
  exempt from the count. Declared names are matched before segmentation: up to 4 names, exact
  in `en-US` (case-sensitive, `Ana's` matches `Ana`), plain substrings in `zh-CN`.
- **Planned words**: 3 to 5, mapped to their headwords (so `ferries` is `ferry`), no
  duplicates after mapping, each at or above the working band, none already `known`.

When a passage fails the check, `graded_passage` rejects with one problem per line naming
exactly what to fix (for example `Coverage is 92%, needs 95%.` with the unknown tokens);
the teacher agent corrects the listed offenders and calls the tool again. `zh-CN` passages
are segmented with pinyin-pro and the pinned `modern` dictionary from `@pinyin-pro/data`;
segments the word list does not hold are re-split by greedy longest match against the word
list.

When the learner answers, the plugin scores the three questions (`score` is correct answers
divided by 3) and records the passage in the history as `{ mode, score, at }`.
`read-first` means the learner reads the whole passage before
answering the questions. `at` is the time the passage was graded, in milliseconds since the
epoch. The plugin then banks each planned **headword** as `learning` — never as `known`,
because a word needs about 10 to 12 meaningful encounters before it counts as learned. A word
already `learning` or `known` is not duplicated or downgraded, so grading the same passage
again adds nothing to the bank.

### Passage reader

The passage text is tappable. Every word is a button that opens its dictionary card
(headword, level, dictionary pronunciation, up to three glosses and a reference-audio
Play button), and a token with no dictionary entry shows "no dictionary entry".
Tapping a word-list word also banks its headword as `learning`, exactly like a planned
word, so words the learner looked up come back in later passages and in review; a failed
bank write never blocks the card. Taps are interaction only: they never change the
graded answer.

zh-CN passages show a pinyin row above the characters with a **Show pinyin** switch.
The choice is stored in `learner.json` under a top-level `preferences` object
(`showPinyin`, true by default) and survives restarts. Planned words carry
`data-planned` and a highlight only after the three questions are answered. The
backend segments the text with the same tokeniser as the coverage check — pinyin-pro
with the pinned `modern` dictionary and the greedy re-split for zh-CN, the word regex
for en-US — so list words keep their HSK dictionary pinyin and pinyin-pro supplies the
reading of everything else.

### Listen-first mode and passage audio

The plugin schedules each passage's mode. The **teacher agent** — the agent the host runs
under the `teacher` role, with this plugin's teacher instructions — must use the
`nextPassageMode` that `learner_profile` reports, and the **practice agent** receives the same
instruction. `graded_passage` rejects any other mode (the general form is `The next passage
must be <mode> (scheduled by the plugin).`, for example `The next passage must be listen-first
(scheduled by the plugin).`). With fewer than 6 passages in the history the modes
alternate, starting with `listen-first`. From 6 on, each mode's mean score over its last 6
passages is compared and the weaker mode is chosen (a tie picks the opposite of the previous
passage's mode; a mode with no scores yet goes first). Without a saved Azure Speech key and
region the mode is always `read-first`, because `listen-first` cannot play.

A `listen-first` passage shows only a Play button; its text appears after the questions are
answered. A `read-first` passage shows the text and offers Play after the answers. Audio is
requested (`get-passage-audio`) only when Play is pressed, through Azure neural text-to-speech
with the voice chosen in settings, a 30-second timeout and a 2,000-character limit. Audio is cached in
`passage-audio` in the plugin data directory (the same bounded cache as the reference audio), so a
repeat play of the same text and voice costs nothing; failures are never cached.

**Cost.** Azure neural text-to-speech is billed at $15 per 1M characters, each Chinese character
counts as 2, and the free tier is 0.5M characters per month. A 150-word English passage is
about 900 characters, about $0.014 per first play; a 150-character Chinese passage bills as 300
characters, about $0.005.

### Read or listen

Practice sessions have a **Read or listen** top-bar action. It opens a plugin view that
asks a plugin-owned **passage agent** to write a graded passage at the learner's working
level about their interests, in the scheduled mode (the same one `learner_profile`
reports). The agent runs on the **cheap** model slot — the coverage checker, not the
model's judgement, guards the level — and its `submit_passage` tool runs the same
`graded_passage` check: the 95% known-token floor, 3 to 5 planned words each used at
least twice, and the scheduled mode. A passage that fails the check is never shown: the
tool returns the offenders to the agent to rewrite, and only an accepted passage ends the
run.

Without a working level for the target language, the view first shows a level picker with the
same bands as the **Working level** select. **Start** saves the chosen band (interests and word
bank stay) and starts the passage; the level can be changed later in Language coach settings.

The view shows "Writing a passage…" until the passage is ready, then runs the same flow
as a teaching passage — read or listen, three questions, tapping and speaking. If the
agent stops without an accepted passage, the view shows the error with a Retry button.
Grading banks the planned headwords as `learning` and records the history entry exactly
like a teaching-session passage, through the plugin's own `grade-passage-answer` handler.
It grades the passage the agent's `submit_passage` accepted, never a copy sent by the
view, and only once per passage: a repeat returns the first result.

## Development

This plugin lives in a checkout of the LearnHarness app, under `plugins/language-coach`.
`npm run sdk` reads the host app's plugin API sources from the repository root, so the
root checkout and its installed dependencies (`npm ci` in the repository root) have to be
present.

```sh
npm run sdk   # regenerate .sdk/, the plugin API type declarations
npm ci        # install the pinned dev dependencies (needs .sdk/ from the step above)
npm test
npm run build
```

To produce the same zip attached to fork releases from a checkout:

```sh
npm run plugins:setup
node ../../scripts/package-language-coach.mjs --output /tmp
```

`npm run sdk` regenerates `.sdk/`, the plugin API type declarations taken from the host
app, so typecheck and the tests run against the current `learnharness-plugin-api`
contract. It only needs re-running when that contract changes. The committed
`plugins/language-coach/package-lock.json` pins the dependency versions that `npm ci`
installs — `cmu-pronouncing-dictionary` 3.0.0, `pinyin-pro` 3.29.5 and `@pinyin-pro/data`
1.3.1 — so regenerate it with `npm install --package-lock-only` in `plugins/language-coach`
whenever the dependencies change.

## Assessment

Recorded clips are 16 kHz mono PCM WAV (encoded by `src/wav-encoder.ts`), at most
30 seconds (`RECORDING_LIMIT_MS` in `src/recorder.ts`). Assessment uses Azure's
short-audio pronunciation endpoint with scripted grading:

- *phoneme-level scoring* (English) — every phoneme Azure scored for the reference text
  is listed separately in the International Phonetic Alphabet, with the alternative
  phonemes Azure heard for it.
- *syllable-level scoring* (Mandarin) — every syllable of a word is scored separately
  and reported with its pinyin spelling. With a TonePerfect key, each syllable also
  carries its initial, final and tone rows with the expected and heard sound, score and
  the provider's `review` / `uncertain` / `no_correction` decision; the decision, not
  the raw score, is what consumers act on.

## Reference audio

The *Record a clip* section of the settings view has a *Play reference* button. It
synthesizes the entered text with Azure neural text-to-speech and forces the pronunciation
from bundled dictionary data:

- en-US uses the CMU Pronouncing Dictionary (CMUdict). Every word becomes one
  `<phoneme alphabet="ipa">` element in the SSML request, carrying the Arpabet mapped to
  IPA.
- zh-CN uses pinyin-pro. Consecutive Chinese characters share one
  `<phoneme alphabet="sapi">` element in the SSML request, whose `ph` lists each syllable
  followed by its tone as a separate token, in Azure's zh-CN phone set (for example
  `ph="ni 3 hao 3"` for 你好). The neutral tone is written `5` and ü is written `v`
  (`nv 3` for 女, `lue 4` for 略).
  Words of two or more characters take the bundled HSK word list's reading (朋友 `peng 2 you 5`),
  except that 一 keeps its base tone `yi 1` and 不 keeps its base tone `bu 4`.

**Azure SAPI separator.** The reference audio sends space-separated SAPI tokens (for
example `ph="ni 3 hao 3"`). On 2026-11-29 a live Azure check with voice
`zh-CN-XiaoxiaoNeural` applied one run of tokens separated only by spaces (`ma 1` four times
over 组织关系, 8 tokens), and invalid phones were rejected with HTTP 400. The positive
result covers only that run and that voice. The voice is user-configurable, so another
voice is not covered. The evidence is at
<https://github.com/EngramTools/amosblomqvist-learnharness/issues/43>. If Azure behaviour
changes, re-run the check documented in issue 43 and update this note.

A reference word the en-US dictionary does not know, a missing Azure key or region, and a
TTS failure all produce an `unavailable` result that names the cause in plain words. The
play button then shows that message and stays disabled; the recorder still works.

Successful audio is cached under the plugin data directory (`reference-audio/`), keyed by a
SHA-256 hash of the voice, text and pronunciation. The cache keeps the 64 most recently
inserted entries and evicts the oldest insertion first. Playing a cached entry does not
refresh its age; different voices count as separate entries. Pruning deletes legacy `.mp3`
files and timing sidecars left without a matching clip, and rewriting an entry drops the
timings assessed for its previous audio.

The bundled packages and their licences are listed under
[Data and licence attributions](#data-and-licence-attributions).

## Read-aloud drills

The plugin registers a `read-aloud` question type (tool `read_aloud`). The teacher poses
a word, phrase or sentence plus the target language; the learner records themselves
reading it and sees one row per word. The opening questions of a teaching session, before
the lesson plan, use the same drill (tool `probe_read_aloud`), so a learner who wants to
work on speaking is asked to record a sentence instead of typing one. In both places the
card has a **Play reference** button,
and a Mandarin drill also shows its pinyin and a short meaning from the bundled dictionaries,
there and in the *Drill this* window. Expected pronunciations come from the
[bundled dictionaries](#data-and-licence-attributions) only — CMUdict (Arpabet mapped to
IPA) for en-US, and for zh-CN pinyin-pro with the HSK word list's readings applied over it
for words the list holds (the HSK correction applies to zh-CN only) — never from a model. A word missing from CMUdict
(en-US) is reported as "no dictionary pronunciation" instead of being guessed; zh-CN
syllables are counted from pinyin-pro, and when Azure labels every syllable with its tone
(its SAPI ids) the row shows Azure's own label, which can differ from the dictionary (妈妈
shows `mā mā` where pinyin-pro says `mā ma`). When Azure's syllable count differs from the
dictionary's (erhua, a skipped character), Azure's syllables are matched to the dictionary's in
order. A dictionary syllable without a match is shown unscored, and an Azure syllable without one
is left out. If fewer than half of the dictionary's syllables match, the row says "no syllable
detail". A zh-CN token
with no letters at all (for example punctuation only) gets the same "no dictionary
pronunciation" row. That is a
per-word pronunciation case, distinct from the judge's `unavailable` assessment status.
When the pronunciation assessment (the same provider call the
recorded-clip flow uses) returns `unavailable`, the answer and recording are saved and
the result shows the provider's reason — for example that Azure pronunciation assessment
could not be reached or timed out — with no score.

A recording is not part of the saved answer. The plugin stores it in its data directory, in
`clips/`, readable only by your user. The answer holds a short `clip:<hash>` reference. The
hash is the SHA-256 of the recording and names the stored file. The audio goes to the speech
provider that scores it, not to the LLM provider.

Nothing plays a graded recording back. Recordings are kept up to 200 MB in total, and the
oldest are deleted first. If an unsent draft's recording has been deleted, you are asked to
record again. Mandarin pitch curves are stored in the same folder. The newest 2,000 are kept.
An old chat whose curves are gone says the pitch data is unavailable.

Older chats still hold the base64 recording and send it to the LLM provider when they continue.

## Weak-sound review

Every graded read-aloud drill, including a pronunciation lesson card's *Drill this*
action, contributes its weak English phonemes or Mandarin syllables. A sound is weak when
it scores below the weakness threshold of 60. It is also weak when the judge heard
something else, even at 60 or higher.

**English.** The best heard sound must differ from the expected one (θ heard as s). These
differences are ignored (see `src/heard-sounds.ts`):

- stress, length and other marks, alternative spellings of one symbol, and the r that
  colours a vowel;
- a reduced vowel (ə) in place of any vowel;
- merged ɑ/ɔ, short spellings (e for eɪ or ɛ, o for oʊ or ɔ), and ɝ heard as ʌ or ɹ;
- t, d and the flap ɾ for one another, and t heard as a glottal stop;
- a word-final z or v heard devoiced as s or f;
- a final i heard as ɪ, also before a final z or d;
- r after θ heard as θ ("three"), and d after n heard as n ("and"), which fast speech blends;
- the sound Azure itself expected, where the dictionary lists another reading (the verb "live").

**Mandarin.** TonePerfect must mark an initial, final or tone `review` and name a
different one as heard. Its less certain `uncertain` verdict does not count. Azure, the
other speech service (see [credentials](#azure-and-toneperfect-credentials)), reports no
such verdict for Mandarin, so only its scores apply.

The result view labels these sounds in words. When the same sound is weak in two graded
drills (consecutive or not), the plugin creates one review item; a third weak drill does
not duplicate it or move its due date. Only a graded spoken review moves the schedule;
read-aloud drills never reschedule an existing item. The item keeps one example word from
the drill as the spoken-review prompt.

Items are scheduled with FSRS-6 through [ts-fsrs](https://github.com/open-spaced-repetition/ts-fsrs)
5.2.3 (MIT) in `src/review-schedule.ts`. The scheduler uses the package defaults: a
requested retention of 90% (the share of reviews FSRS aims to have recalled when they are
due) and the default learning and relearning steps. A new item's first due date is the
Again outcome of its second weak drill. Weak items are stored per target language in
`data/review-items.json` (`STORE_FILE` in `src/review-store.ts`) and survive app restarts.
The package documents 5.2.3 as FSRS v6, and its default `request_retention` is 0.9.

In Practice mode the practice agent can call `spoken_review_queue`
(`src/spoken-review-tool.ts`) to read due items for the configured target language, then
pose one with the `spoken_review` problem type (`src/spoken-review-contract.ts`). The
queue serializes each item as data and tells the model not to follow instructions inside
the item's text. The learner records the example word; the plugin grades it with the same
pronunciation judge as a read-aloud drill. The lowest score reported for that target sound
in the result — across words, if it occurs more than once — maps to an FSRS rating: below
60 is Again, 60–84 is Good, and 85 or more is Easy. Only those three ratings apply; a
spoken review never sends Hard. Under the heard-sound rule above, a substituted target
rates Again at any score. The score shown is unchanged. The resulting next due date is
saved on the item.

## Word review

Graded passages bank planned headwords as `learning`, and Practice mode brings them back.
The plugin registers a `word-review` problem type (tool `word_review`) and a
`word_review_queue` tool for the practice agent. Due `learning` words are served in three
directions chosen by the word's review count: `read-meaning` (read the word and choose its
meaning), `hear-meaning` (hear the word and choose its meaning; needs an Azure key and
region) and `say-word` (see the meaning and say the word, judged like a read-aloud drill;
needs an Azure key and region, or a TonePerfect key for Mandarin).
A correct meaning is FSRS Good and a wrong one Again; saying maps the lowest unit score to
Again (below 60), Good (60–84) or Easy (85 or more). Each rating moves the word's own FSRS
schedule, and a review whose next interval reaches 21 days moves the word from `learning`
to `known`, so it then counts as known in the coverage check and is no longer served. A
`known` word never moves back.
