# Language coach

Community plugin for pronunciation coaching: speech-provider settings, a short clip
recorder, and scripted pronunciation assessment behind a provider-neutral judge interface.
Azure assesses both target languages; when a TonePerfect key is saved it assesses Mandarin
(`zh-CN`), adding per-syllable initial, final and tone decisions.

## Install from a release zip (no Node toolchain)

Download `language-coach-<version>.zip` from this repository's GitHub Releases (fork
releases use tags like `language-coach-v<version>`). The archive contains a ready-made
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
  and reference audio in either target language need it.
- **Azure Speech region** — the Azure region hosting that resource (for example `westus` or
  `eastus`). Recorded clips are sent to Azure for assessment when the target is `en-US`, or
  when the target is `zh-CN` and no TonePerfect key is saved.
- **TonePerfect key** — optional; stored like the Azure key. When it is set and the target
  language is `zh-CN`, Mandarin assessment uses TonePerfect instead of Azure. TonePerfect
  covers the assessment only: `zh-CN` reference audio is still synthesized by Azure, so the
  Azure Speech key and region stay required. A saved key can be replaced with a new one but
  cannot be cleared from the settings row (remove it from `data/settings.json` if you need to
  drop it entirely).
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
  packaged under the ISC licence, carrying the CMU Pronouncing Dictionary data that
  Carnegie Mellon University released into the public domain
  ([cmusphinx/cmudict](https://github.com/cmusphinx/cmudict)). zh-CN reference TTS uses
  [pinyin-pro](https://github.com/zh-lx/pinyin-pro) under the MIT licence. See
  [Reference audio](#reference-audio) for how they are used.

The release zip ships this README as `language-coach/dist/README.md`, next to the bundles, so
the third-party notices below travel with the bundled code.

### Third-party notices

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

- **CMU Pronouncing Dictionary data** — public domain, created by Carnegie Mellon
  University; see [cmusphinx/cmudict](https://github.com/cmusphinx/cmudict).

Plugin recordings and assessment results stay in `<plugins-directory>/language-coach/data/`.
They are not sent except to the speech providers you configure (Azure and/or TonePerfect).

## Settings reference

Every settings row is described under
[Azure and TonePerfect credentials](#azure-and-toneperfect-credentials).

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
installs.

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
- zh-CN uses pinyin-pro. Every syllable becomes one `<phoneme alphabet="sapi">` element in
  the SSML request, carrying the pinyin with its numeric tone attached to the syllable.

A reference word the en-US dictionary does not know, a missing Azure key or region, and a
TTS failure all produce an `unavailable` result that names the cause in plain words. The
play button then shows that message and stays disabled; the recorder still works.

Successful audio is cached under the plugin data directory (`reference-audio/`), keyed by a
SHA-256 hash of the voice, text and pronunciation. The cache keeps the 64 most recently
inserted entries and evicts the oldest insertion first. Playing a cached entry does not
refresh its age; different voices count as separate entries.

The bundled packages and their licences are listed under
[Data and licence attributions](#data-and-licence-attributions). The committed
`plugins/language-coach/package-lock.json` pins the versions that `npm ci` installs, so
regenerate it whenever the dependencies change.
