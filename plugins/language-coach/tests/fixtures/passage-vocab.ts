/**
 * A tiny committed word list for the graded-passage tests, written into a scratch `vocab/` directory in
 * exactly the production loader's format (`en-US.json` for loadEn, `zh-CN.json` plus glosses for loadZh).
 * Bands are CEFR-J (1-4) for en-US and HSK (1-7) for zh-CN. The words were chosen so tests build exact
 * token counts: band-1 fillers ("water", "水"), band-2+ planned words, the "ferries"→"ferry" inflection,
 * list words the tests never plan ("harbor", "boat", "hello"), and the zh words the segmenter
 * splits (分|钟, 鸡|蛋, 牛|奶, 中|国) with 钟 above the band.
 */
export const PASSAGE_EN_VOCAB = {
  entries: [
    ["water", 1, "", []],
    ["hello", 1, "", []],
    ["go", 1, "", []],
    ["boat", 2, "", []],
    ["anchor", 2, "", []],
    ["ferry", 3, "", []],
    ["harbor", 3, "", []],
    ["cargo", 3, "", []],
    ["deck", 4, "", []],
    ["port", 4, "", []],
    ["sail", 4, "", []],
  ] as Array<[string, number, string, string[]]>,
  aliases: [] as Array<[string, { headword: string; band: number }]>,
  inflections: [
    ["ferries", { headword: "ferry", band: 3 }],
    ["went", { headword: "go", band: 1 }],
  ] as Array<[string, { headword: string; band: number }]>,
};

export const PASSAGE_ZH_VOCAB = [
  ["水", "shuǐ", 1],
  ["你好", "nǐ hǎo", 1],
  ["朋友", "péng you", 1],
  ["学习", "xué xí", 1],
  ["中", "zhōng", 1],
  ["中国", "zhōng guó", 1],
  ["我们", "wǒ men", 1],
  ["分钟", "fēn zhōng", 1],
  ["鸡蛋", "jī dàn", 2],
  ["牛奶", "niú nǎi", 2],
  ["便宜", "pián yi", 2],
  ["椅子", "yǐ zi", 2],
  ["都", "dōu", 2],
  ["周末", "zhōu mò", 3],
  ["钟", "zhōng", 3],
  ["café", "kā fēi", 4],
  ["经济", "jīng jì", 5],
  ["环境", "huán jìng", 6],
  ["阿姨", "ā yí", 7],
  ["瓶颈", "píng jǐng", 7],
] as Array<[string, string, number]>;

export const PASSAGE_ZH_GLOSSES: Record<string, string[]> = {
  "水": ["water"],
  "朋友": ["friend"],
  "周末": ["weekend"],
};
