// v40.8.4 反 boom 纯函数（无 DB / 无 SDK 依赖，可单测）
// 作用：根据最近若干场的七维历史，计算【本场成长增量】的衰减系数。
// 纪律：只打折"本场新增"，绝不回收历史属性、不设硬封顶、不改升级逻辑。

export const ANTI_BOOM = Object.freeze({
  window: 3,          // 看最近 3 场
  lowScoreThreshold: 30, // 单场七维均分低于 30 视为敷衍
  factor2: 0.75,      // 连续 2 场低分
  factor3: 0.5,       // 连续 3 场低分（下限）
})

/**
 * @param {Array<Array<{score:number}>>} recentDimArrays 最近场次（由新到旧）的七维分数数组
 * @returns {{ streak:number, factor:number, low:boolean }}
 */
export function computeAntiBoomFactor(recentDimArrays) {
  const arrs = (Array.isArray(recentDimArrays) ? recentDimArrays : [])
    .filter(a => Array.isArray(a) && a.length > 0)
    .slice(0, ANTI_BOOM.window)

  let streak = 0
  for (const arr of arrs) {
    const nums = arr
      .map(x => (x && typeof x.score === 'number' && Number.isFinite(x.score)) ? x.score : null)
      .filter(v => v !== null)
    // 数据不完整（缺维/非数值）视为"无有效评分"，不当作低分惩罚，也不延长连击。
    // 必须校验满 7 维：否则缺维的低分会被当成有效低分，导致惩罚被异常数据放大。
    if (nums.length !== 7) break
    const avg = nums.reduce((s, v) => s + v, 0) / nums.length
    if (avg < ANTI_BOOM.lowScoreThreshold) streak++
    else break
  }

  const factor = streak >= 3 ? ANTI_BOOM.factor3 : streak >= 2 ? ANTI_BOOM.factor2 : 1
  return { streak, factor, low: factor < 1 }
}

/** 把衰减系数应用到本场成长增量（只减新增，结果非负、整数） */
export function applyAntiBoom(growth, factor) {
  const out = { ...growth }
  if (factor < 1) {
    for (const k of ['atk', 'def', 'spd', 'hpBonus']) {
      out[k] = Math.max(0, Math.floor((Number(out[k]) || 0) * factor))
    }
  }
  return out
}
