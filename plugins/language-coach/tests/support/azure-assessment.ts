import type { AssessmentResult } from "../../src/judge-types.ts";

/** The subset of Azure's detailed JSON the plugin's judge consumes, built from an assessment. */
export function azureAssessmentPayload(result: AssessmentResult): unknown {
  if (result.status !== "ok") return { RecognitionStatus: "Mispronunciations" };
  return {
    RecognitionStatus: "Success",
    NBest: [{
      AccuracyScore: result.scores.accuracy,
      FluencyScore: result.scores.fluency ?? 80,
      CompletenessScore: result.scores.completeness ?? 100,
      Words: result.words.map(word => ({
        Word: word.word,
        PronunciationAssessment: { AccuracyScore: word.score ?? 0, ...(word.omitted ? { ErrorType: "Omission" } : {}) },
        Phonemes: (word.phonemes ?? []).map(phoneme => ({
          Phoneme: phoneme.phoneme,
          PronunciationAssessment: {
            AccuracyScore: phoneme.score,
            NBestPhonemes: phoneme.heard.map((heard, rank) => ({ Phoneme: heard, Score: 100 - rank * 10 })),
          },
        })),
        Syllables: (word.syllables ?? []).map(syllable => ({
          Syllable: syllable.syllable,
          Pinyin: syllable.pinyin,
          PronunciationAssessment: { AccuracyScore: syllable.score },
        })),
      })),
    }],
  };
}
