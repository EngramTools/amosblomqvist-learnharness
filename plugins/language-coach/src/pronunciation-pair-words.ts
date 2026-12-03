import type { EnglishContrast } from "./pronunciation-contrasts.ts";

/**
 * Common, everyday words per English contrast, most teachable first. Pair generation only
 * considers these, so a card never shows a CMUdict name fragment or abbreviation (thi, vy, lok).
 * The dictionary still decides which of them differ by exactly the contrast sound.
 */
export const COMMON_ENGLISH_WORDS: Record<EnglishContrast, readonly string[]> = {
  "th-s": [
    "think", "sink", "thank", "sank", "thick", "sick", "thin", "sin", "thing", "sing", "thigh", "sigh",
    "thaw", "saw", "thought", "sought", "theme", "seem", "path", "pass", "math", "mass", "bath", "bass",
    "mouth", "mouse", "faith", "face", "worth", "worse", "myth", "miss", "moth", "moss", "truth", "truce",
    "growth", "gross", "thumb", "sum",
  ],
  "dh-d": [
    "they", "day", "then", "den", "there", "dare", "those", "doze", "though", "dough",
    "lather", "ladder", "wither", "wider", "breathe", "breed", "the", "duh",
  ],
  "l-r": [
    "light", "right", "lead", "read", "led", "red", "late", "rate", "long", "wrong", "load", "road",
    "low", "row", "lock", "rock", "lane", "rain", "lice", "rice", "lap", "rap", "lamp", "ramp",
    "lent", "rent", "lip", "rip", "glass", "grass", "fly", "fry", "flee", "free", "clown", "crown",
    "clue", "crew", "play", "pray", "leaf", "reef", "lace", "race", "blue", "brew", "bland", "brand", "write",
  ],
  "v-w": [
    "vine", "wine", "vest", "west", "vet", "wet", "veil", "whale", "very", "wary", "vow", "wow",
    "verse", "worse", "vent", "went", "viper", "wiper", "vile", "while", "vain", "wane", "veal", "wheel",
  ],
  "vowel-length": [
    "sit", "seat", "bit", "beat", "fit", "feet", "hit", "heat", "sin", "seen", "pick", "peak",
    "slip", "sleep", "will", "wheel", "still", "steel", "fill", "feel", "ship", "sheep", "chip", "cheap",
    "lip", "leap", "live", "leave", "rich", "reach", "bin", "bean", "grin", "green", "mill", "meal",
    "tin", "teen", "list", "least", "it", "eat",
  ],
  "final-t-d": [
    "bat", "bad", "bet", "bed", "bit", "bid", "seat", "seed", "feet", "feed", "white", "wide",
    "right", "ride", "wrote", "road", "hat", "had", "cart", "card", "heart", "hard", "set", "said",
    "great", "grade", "coat", "code", "plate", "played", "sat", "sad", "late", "laid", "wait", "weighed",
    "sight", "side", "height", "hide", "hurt", "heard", "court", "cord", "state", "stayed",
    "writer", "rider",
  ],
};
