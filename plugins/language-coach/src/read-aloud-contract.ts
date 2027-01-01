import type { PluginQuestionTypeDefinition } from "learnharness-plugin-api";
import type { CoachLocale } from "./judge-types.ts";

export const QUESTION_TYPE_ID = "read-aloud";
export const RESULT_VERSION = 1;

export type ReadAloudPayload = {
  /** The text the learner must read aloud. */
  text: string;
  /** The language to read it in: `en-US` or `zh-CN`. */
  language: CoachLocale;
};

export type ReadAloudAnswer = {
  /** A `clip:<hash>` reference to the saved WAV; older chats hold the base64 WAV itself. */
  recording: string;
};

/** One scored phoneme: the expected IPA sound, how well it matched, and what was heard instead when the judge said. */
export type PhonemeScore = { phoneme: string; score: number; heard?: string };
export type SyllableScore = {
  syllable: string;
  pinyin: string;
  /** Absent when the provider did not score that syllable. */
  score?: number;
  /** The parts the judge said to correct; absent when it named none. */
  wrong?: ("initial" | "final" | "tone")[];
};

export type WordScore = {
  word: string;
  /** Absent when the judge gave this word no score (unavailable, not zero). */
  score?: number;
  /** Set when the judge reports the word was not spoken. */
  omitted?: true;
  /** en-US: per-phoneme scores with the sounds actually heard. */
  phonemes?: PhonemeScore[];
  /** zh-CN: per-syllable pinyin scores. */
  syllables?: SyllableScore[];
  /** zh-CN: the judge returned a word score but no per-syllable breakdown (for example a payload whose phonemes carry no SAPI syllable). */
  noSyllableDetail?: true;
  /** Set when the bundled dictionary has no pronunciation for this word. */
  noDictionaryPronunciation?: true;
};

export type PitchCurve = { pinyin: string; learner: (number | null)[]; reference?: (number | null)[] };

/** Semitones from the clip's own median at a 10 ms hop; null is an unvoiced frame. */
export type PitchOverlay =
  | { mode: "syllables"; syllables: PitchCurve[] }
  | { mode: "phrase"; learner: (number | null)[]; reference?: (number | null)[] }
  | { mode: "unavailable"; reason: string };

/** Where a graded drill's curves are kept; older chats carry the curves inline. */
export type StoredPitch = { mode: "stored"; ref: string };

export type ReadAloudResult =
  | { status: "ok"; version: number; words: WordScore[]; pitch?: PitchOverlay | StoredPitch }
  | { status: "unavailable"; reason: string };

/** Without its own section the general teaching method wins, and the teacher quizzes sound theory. */
export const pronunciationMethod = [
  "## Pronunciation is a skill, not knowledge",
  "Whenever a step teaches the learner to pronounce something, these rules replace the general teaching method:",
  [
    "- Plan one step per weak sound or tone. Do not plan steps about theory, such as what a sound is or why a contrast matters.",
    "- In each step, say how to make the sound in two to five sentences, pose a pronunciation_lesson card if one of its contrasts fits, then pose one to three read_aloud drills.",
    "- Do not use quiz or explain in these steps. A correct answer about the tongue or lips says nothing about what the learner's mouth does. The recording is the check.",
    "- Never ask the learner to type how something sounds.",
  ].join("\n"),
].join("\n\n");

export const readAloudInstructions = [
  "You can pose a read-aloud drill with the read_aloud tool. Use it when the learner should practice pronouncing a specific word, phrase or sentence in the target language — for example after a pronunciation mistake, or to train a difficult sound.",
  "Put the text to read in payload.text and the target language in payload.language (en-US or zh-CN). The learner records themselves reading it.",
  "The plugin supplies the expected pronunciation from its bundled dictionaries (CMUdict for English, pinyin-pro for Mandarin); you never need to provide or guess pronunciations. Each word is scored per sound (English) or per syllable (Mandarin), with the sound actually heard.",
].join(" ");

/** The prober runs a teaching session's opening questions, before the teacher and its lesson tools exist. */
export const openingInstructions = [
  "When the learner wants to speak, pronounce or practise English (en-US) or Mandarin (zh-CN), hear them speak instead of asking them to type: pose a recorded check with the probe_read_aloud tool.",
  "Typed text shows vocabulary and grammar only. Never ask the learner to type what they would say, or how something sounds, to judge their speaking or pronunciation. Do not test listening with speech written out as text either; the lesson has audio passages for that.",
  "Make the recorded check your first question, unless you do not yet know which language they want to practise. Put one natural sentence at the learner's level in payload.text, containing several sounds that speakers of their first language often find hard, and the language in payload.language.",
  "The result scores each sound (English) or syllable (Mandarin) and names the sound heard. One or two recorded checks are enough. If a result is unavailable, do not repeat the check.",
  "Keep the opening short: after the recorded checks ask at most two more questions, then call probe_done. In the assessment, name the weak sounds, and state that pronunciation is to be taught and checked with recordings, not with quizzes about how sounds are made.",
].join(" ");

export const definition = {
  id: QUESTION_TYPE_ID,
  label: "Read-aloud drill",
  contractVersion: 1,
  showThinking: false,
  questionSchema: {
    type: "object",
    properties: {
      text: {
        type: "string",
        pattern: "\\S",
        description: "The word, phrase or sentence the learner must read aloud.",
      },
      language: {
        type: "string",
        enum: ["en-US", "zh-CN"],
        description: "The language the learner reads in.",
      },
    },
    required: ["text", "language"],
    additionalProperties: false,
  },
  answerSchema: {
    type: "object",
    properties: {
      recording: {
        type: "string",
        pattern: "\\S",
        description: "A reference to the learner's saved recording (clip:<hash>), filled in by the recorder.",
      },
    },
    required: ["recording"],
    additionalProperties: false,
  },
  probe: {
    toolName: "probe_read_aloud",
    description: "Hear the learner speak: they record themselves reading payload.text in payload.language (en-US or zh-CN), and you get per-sound (English) or per-syllable (Mandarin) pronunciation scores with the sounds actually heard. Use it to find out how they pronounce the language.",
  },
  teach: {
    toolName: "read_aloud",
    description: "Pose a read-aloud drill: the learner records themselves reading payload.text in payload.language (en-US or zh-CN) and sees per-sound (English) or per-syllable (Mandarin) pronunciation results. This, not a quiz, is the check for any step that teaches a sound or tone. The plugin supplies expected pronunciations from bundled dictionaries.",
  },
} satisfies PluginQuestionTypeDefinition;
