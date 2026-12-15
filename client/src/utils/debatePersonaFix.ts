/**
 * v40.8.6 · 核心辩论功能确定性加强（纯函数，无副作用，可单测）
 *
 * 由 GPT-6 Astra 的方案 + 实测证据驱动：
 *  - 同人格开头轮转：解决"INTJ 三次两次'直接说结论'"
 *  - 裁判防刷分：解决实测"空泛堆砌 87 分碾压实质 52 分"
 *  - 拼接标点修复：解决"你有没有想过等等，如果反过来想呢？。"
 *
 * 只增不删：既有词库、函数签名、返回结构一律不动。
 */

// ============ 一、开头轮转（确定性，防连续重复）============

export interface OpenerCursor {
  readonly index: number
  readonly text: string
}
export interface OpenerPick {
  readonly text: string
  readonly next: OpenerCursor
}

/** 纯函数：同词库、同 previous 结果恒定；不修改入参。 */
export function pickNextOpener(openers: readonly string[], previous?: OpenerCursor): OpenerPick {
  if (openers.length === 0) return { text: '', next: { index: -1, text: '' } }
  const start = previous && Number.isInteger(previous.index) && previous.index >= 0 && previous.index < openers.length
    ? (previous.index + 1) % openers.length : 0
  for (let offset = 0; offset < openers.length; offset++) {
    const index = (start + offset) % openers.length
    const text = openers[index]
    if (!previous || text.trim() !== previous.text.trim()) return { text, next: { index, text } }
  }
  // 词库全部相同：客观无法去重，保留原文
  const text = openers[start]
  return { text, next: { index: start, text } }
}

/** 每个实例独立持有游标状态，按人格隔离。 */
export function createOpenerRotation() {
  const cursors = new Map<string, OpenerCursor>()
  return {
    take(persona: string, openers: readonly string[]): string {
      const key = persona.trim().toUpperCase()
      const r = pickNextOpener(openers, cursors.get(key))
      cursors.set(key, r.next)
      return r.text
    },
    reset(persona?: string): void {
      if (persona === undefined) cursors.clear()
      else cursors.delete(persona.trim().toUpperCase())
    },
  }
}

// ============ 二、裁判防刷分（词种去重 + 实质字符门槛 + 密度折扣）============

// 与 judgeDebate 真实计分词表对齐（长词优先，避免"数据显示"被"数据"先匹配）
const SCORE_WORDS = {
  logic: ['因为','所以','因此','前提','推论','如果','那么','但是','然而','证明','意味着'],
  evidence: ['数据显示','打个比方','数据','统计','研究','调查','比如','例如','就像','案例','书中','曾经','概率','样本'],
  rebuttal: ['以偏概全','偷换概念','站不住','不同意','你刚说','你混淆','反驳','漏洞','不成立'],
} as const

const ALL_WORDS = [...new Set(Object.values(SCORE_WORDS).flat())].sort((a, b) => b.length - a.length)
const ESCAPE_RE = /[.*+?^${}()|[\]\\]/g
const SCORE_RE = new RegExp(ALL_WORDS.map(w => w.replace(ESCAPE_RE, '\\$&')).join('|'), 'gu')

interface TextInspection { seen: Set<string>; keywordChars: number; substance: number }

function inspectScoreText(text: string): TextInspection {
  const seen = new Set<string>()
  let keywordChars = 0
  const rest = text.replace(SCORE_RE, (word) => {
    seen.add(word)
    keywordChars += word.length
    return ''
  })
  // 非计分的中英文字符数 = 实质内容代理（标点/空白/数字不计）
  const substance = (rest.match(/[\p{L}]/gu) || []).length
  return { seen, keywordChars, substance }
}

/**
 * 修复后的三维内容计分：返回 0-98 原始分（不含舍入，clarity/demeanor 不改）。
 * 防刷三闸：
 *  ① 实质字符 < 12 → 内容分为 0（纯堆词不得分）
 *  ② 计分词字符占比过高 → 密度折扣（重复堆词边际递减）
 *  ③ 词种去重 + 引文去重（同一句只算一次，引文需含≥6实质字）
 */
export function scoreDebateContent(text: string, msgCount: number, hasStructure: boolean) {
  const { seen, keywordChars, substance } = inspectScoreText(text)
  const kinds = (group: readonly string[]) => group.filter(w => seen.has(w)).length
  // 门槛：少于12实质字 → 0；短于24按比例；计分词占比>1/2按比例折扣
  const quality = substance < 12 ? 0 : Math.min(1, substance / 24, substance / Math.max(1, keywordChars * 2))
  const quotes = new Set<string>()
  for (const m of text.matchAll(/「([^「」]*)」/gu)) {
    const q = m[1].replace(/\s+/gu, '')
    if (inspectScoreText(q).substance >= 6) quotes.add(q)
  }
  return {
    logic: quality * Math.min(98, 42 + kinds(SCORE_WORDS.logic) * 4 + (hasStructure ? 12 : 0) + (msgCount > 1 ? 6 : 0)),
    evidence: quality * Math.min(98, 38 + kinds(SCORE_WORDS.evidence) * 5 + (msgCount > 2 ? 8 : 0)),
    rebuttal: quality * Math.min(98, 34 + Math.min(quotes.size, 3) * 7 + kinds(SCORE_WORDS.rebuttal) * 4),
  }
}

/** 加权总分（权重与原实现一致） */
export function weightedDebateTotal(s: { logic: number; evidence: number; rebuttal: number; clarity: number; demeanor: number }) {
  return s.logic * 0.25 + s.evidence * 0.2 + s.rebuttal * 0.25 + s.clarity * 0.15 + s.demeanor * 0.15
}

// ============ 三、拼接标点修复（分句节奏，保留人格语气）============

/**
 * 修复模板拼接产生的 "？。" "……。" 等冲突标点；不改内容本身。
 * 规则：
 *  - 句末已是 ？！。 时，丢弃紧随其后的孤立句号
 *  - "——" 后若接问句结尾，保留问号
 *  - 去掉连续重复的 。。 ！？
 */
export function smoothPersonaText(content: string): string {
  let s = content
    .replace(/([？！。])。+/gu, '$1')        // "？。" → "？"
    .replace(/。{2,}/gu, '。')                // "。。" → "。"
    .replace(/！{2,}/gu, '！')                // "！！" → "！"
    .replace(/[，、]\s*([？！。])/gu, '$1')   // "，。" → "。"
    .replace(/\s+([，。！？、])/gu, '$1')     // 去除标点前多余空格
  // 去掉"…是/在于 + 更深层的问题是"这类连续系动词堆砌（保留前者，去掉重复引导）
  s = s.replace(/(是|在于)(更深层的问题是)/gu, '$1')
  // 统一修复"…是——"后紧跟内容的双破折号歧义不多动，仅去重复系动词
  return s.trim()
}
