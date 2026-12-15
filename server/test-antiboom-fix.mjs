// v40.8.4 反 boom 修复单测（纯函数，无需 better-sqlite3）
import { computeAntiBoomFactor, applyAntiBoom, ANTI_BOOM } from './pet-anti-boom.js'

const dims = (score) => ['logic','evidence','rhetoric','strategy','clarity','demeanor','ethics']
  .map(key => ({ key, score }))

console.log('=== 反 boom 纯函数验证 ===')
let pass = true
function check(name, cond) { console.log(`${cond ? '✅' : '❌'} ${name}`); if (!cond) pass = false }

// 场景 A：无历史 —— 不衰减
const a = computeAntiBoomFactor([])
check('无历史不衰减', a.factor === 1 && a.streak === 0)

// 场景 B：最近一场高分 —— 不衰减
const b = computeAntiBoomFactor([dims(90)])
check('最近高分不衰减', b.factor === 1)

// 场景 C：连续 2 场低分 —— 75%
const c = computeAntiBoomFactor([dims(20), dims(25)])
check('连续2场低分→75%', c.factor === ANTI_BOOM.factor2 && c.streak === 2)

// 场景 D：连续 3 场低分 —— 50%（下限）
const d = computeAntiBoomFactor([dims(20), dims(25), dims(28)])
check('连续3场低分→50%下限', d.factor === ANTI_BOOM.factor3 && d.streak === 3)

// 场景 E：低分被高分打断 —— 不衰减
const e = computeAntiBoomFactor([dims(90), dims(20), dims(25)])
check('低分被高分打断→不衰减', e.factor === 1 && e.streak === 0)

// 场景 F：缺维数据（评分不完整）不当作低分惩罚
const incomplete = [...dims(20).slice(0, 6)] // 少一维
const f = computeAntiBoomFactor([incomplete, incomplete, incomplete])
check('缺维数据不惩罚(防锁死)', f.factor === 1)

// 场景 G：旧实现 bug 对照 —— 之前 curLink 全0 导致永不衰减
console.log(`  （旧实现：curLink 初始化全 0 → floor(0*0.05)=0 → 永不衰减；现已修复）`)

// 场景 H：applyAntiBoom 只减新增、非负、整数、不改其他字段
const growth = { atk: 10, def: 8, spd: 6, hpBonus: 20, charisma: 3 }
const damped = applyAntiBoom(growth, 0.5)
check('增量按系数衰减', damped.atk === 5 && damped.hpBonus === 10)
check('不影响非属性字段', damped.charisma === 3)
check('结果非负整数', Object.values(damped).every(v => Number.isInteger(v) && v >= 0))
check('系数1时原样返回', JSON.stringify(applyAntiBoom(growth, 1)) === JSON.stringify(growth))

console.log(pass ? '\nALL PASS' : '\nFAIL')
process.exit(pass ? 0 : 1)
