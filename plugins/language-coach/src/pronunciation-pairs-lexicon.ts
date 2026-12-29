import type { LessonPair, MandarinContrast } from "./pronunciation-contrasts.ts";

/** Common study characters used to find real tone contrasts in pinyin-pro. */
export const MANDARIN_PAIR_LEXICON =
  "妈麻马骂吗白百班板班帮宝保报杯北备本比笔边变别病不菜草常场唱差迟吃吃饭床春从答打大带当党到得等低地点电东冬懂都读短的对多饿儿而耳二发法方房分风服干高告歌个给跟工功狗关光贵国果过还孩海好号喝和很河后候花话坏欢会火机鸡极急记家加间见讲教接街节结姐解金进近就举觉决看考客课口快块困拉来老乐了里力立利两亮林领另六楼路旅绿买卖满慢忙么没每美门面民名明木那南难男呢能你年牛女旁跑朋票七期起气千前钱强亲轻球去全校然让热人认日肉三色山商场身生声师十时识事是手书树水睡说思四送岁他她太谈汤堂体天条听同头图外卖完玩晚碗万王网位文问我五午物西习洗下现线想小笑校些心信星行形休学血寻雅安样要他她也业一衣医已以意因应永用由有友又右鱼元远愿月再在早造怎站张找这真正知只中种重周住专准桌资子字走最作做坐";

/**
 * Curated two-character pairs for contrasts that single characters barely cover: the neutral tone mostly
 * lives in a word's second syllable. The second syllables share their letters, and readings are spelled as
 * in the HSK dictionary. No word is paired with its own other reading, since playback sends only the text.
 */
export const MANDARIN_WORD_PAIRS: Partial<Record<MandarinContrast, LessonPair[]>> = {
  "tone-4-neutral": [
    { a: { text: "电视", hint: "diànshì" }, b: { text: "认识", hint: "rènshi" } },
    { a: { text: "马上", hint: "mǎshàng" }, b: { text: "晚上", hint: "wǎnshang" } },
    { a: { text: "质量", hint: "zhìliàng" }, b: { text: "漂亮", hint: "piàoliang" } },
    { a: { text: "丰富", hint: "fēngfù" }, b: { text: "衣服", hint: "yīfu" } },
    { a: { text: "电话", hint: "diànhuà" }, b: { text: "笑话", hint: "xiàohua" } },
    { a: { text: "眼镜", hint: "yǎnjìng" }, b: { text: "眼睛", hint: "yǎnjing" } },
    { a: { text: "放弃", hint: "fàngqì" }, b: { text: "客气", hint: "kèqi" } },
  ],
};
