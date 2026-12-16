// 小游戏 G02「英语四/六级词义」原创词库。
// 每个词条包含正确释义与三个干扰项，均为常见四/六级词汇，释义使用原创中文表述。

export interface VocabEntry {
  word: string;
  answer: string;
  decoys: [string, string, string];
}

export const VOCABULARY: readonly VocabEntry[] = [
  {
    word: 'abandon',
    answer: '放弃；抛弃',
    decoys: ['废除；撤销', '采纳；收养', '渴望；追求'],
  },
  {
    word: 'ambiguous',
    answer: '模棱两可的；含糊不清的',
    decoys: ['雄心勃勃的', '显而易见的', '光明正大的'],
  },
  {
    word: 'coherent',
    answer: '连贯的；条理清楚的',
    decoys: ['黏稠的；粘性的', '顺从的；服从的', '巧合的；同时发生的'],
  },
  {
    word: 'deteriorate',
    answer: '恶化；变坏',
    decoys: ['决定；确定', '推迟；延期', '威慑；使害怕'],
  },
  {
    word: 'rigorous',
    answer: '严格的；严谨的',
    decoys: ['慷慨的；大方的', '荒谬的；可笑的', '脆弱的；易碎的'],
  },
  {
    word: 'scrutiny',
    answer: '仔细检查；详细审查',
    decoys: ['安全；保障', '草图；速写', '丑闻；耻辱'],
  },
  {
    word: 'alleviate',
    answer: '减轻；缓解',
    decoys: ['分配；拨出', '提高；提升', '使恶化；加剧'],
  },
  {
    word: 'compensate',
    answer: '补偿；赔偿',
    decoys: ['竞争；比赛', '使复杂化；使难懂', '编纂；汇编'],
  },
  {
    word: 'inevitable',
    answer: '不可避免的；必然发生的',
    decoys: ['难以置信的', '难以理解的', '无法形容的'],
  },
  {
    word: 'versatile',
    answer: '多才多艺的；多用途的',
    decoys: ['易挥发的；不稳定的', '垂直的；竖直的', '海量的；巨大的'],
  },
  {
    word: 'contemplate',
    answer: '深思；仔细考虑',
    decoys: ['轻视；蔑视', '暂时中止；延缓', '偶然发现；撞见'],
  },
  {
    word: 'discrepancy',
    answer: '差异；不一致',
    decoys: ['谨慎；慎重', '描述；叙述', '发现；察觉'],
  },
  {
    word: 'meticulous',
    answer: '一丝不苟的；注重细节的',
    decoys: ['微不足道的；琐碎的', '恶意的；怀恨的', '神秘的；难以捉摸的'],
  },
  {
    word: 'negligible',
    answer: '微不足道的；可忽略的',
    decoys: ['可协商的；可转让的', '值得称赞的', '怀旧的；乡愁的'],
  },
  {
    word: 'preliminary',
    answer: '初步的；预备的',
    decoys: ['最终的；决定性的', '附带的；偶然的', '强制性的；必须的'],
  },
  {
    word: 'substantial',
    answer: '大量的；实质的',
    decoys: ['可持续的', '顺从的；易受影响的', '表面的；肤浅的'],
  },
  {
    word: 'reluctant',
    answer: '不情愿的；勉强的',
    decoys: ['相关的；切题的', '卓越的；杰出的', '依赖的；依靠的'],
  },
  {
    word: 'vulnerable',
    answer: '易受伤害的；脆弱的',
    decoys: ['有价值的；贵重的', '可敬的；受尊敬的', '自愿的；志愿的'],
  },
  {
    word: 'aesthetic',
    answer: '美学的；审美的',
    decoys: ['痛苦的；麻木的', '运动的；体育的', '道德的；伦理的'],
  },
  {
    word: 'fluctuate',
    answer: '波动；起伏',
    decoys: ['折磨；使苦恼', '抑制；阻止', '散发；辐射'],
  },
  {
    word: 'imperative',
    answer: '必要的；紧迫的',
    decoys: ['不完美的；有缺陷的', '冷漠的；无动于衷的', '有同情心的；怜悯的'],
  },
  {
    word: 'reconcile',
    answer: '使和解；调和',
    decoys: ['认出来；识别', '使循环；回收利用', '使汇聚；聚集'],
  },
  {
    word: 'formidable',
    answer: '令人敬畏的；难对付的',
    decoys: ['可食用的；可以吃的', '众多的；无数的', '健忘的；易忘的'],
  },
  {
    word: 'trivial',
    answer: '琐碎的；不重要的',
    decoys: ['胜利的；得意洋洋的', '活泼的；生动的', '彻底的；全面的'],
  },
  {
    word: 'conspicuous',
    answer: '显眼的；引人注目的',
    decoys: ['谨慎的；小心的', '连续的；持续的', '有意识的；清醒的'],
  },
  {
    word: 'prosperity',
    answer: '繁荣；兴旺',
    decoys: ['概率；可能性', '过程；工序', '财产；资产'],
  },
];
