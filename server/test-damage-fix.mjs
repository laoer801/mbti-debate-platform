// 伤害公式反刷分单测（双模型评审修复 v40.7）
// 运行：node server/test-damage-fix.mjs
// 说明：computeDamage 未导出，这里从源码抽取函数段在受控作用域内 eval，
//       注入固定 serverSalt 使随机可复现（纯函数）。
import { readFileSync } from 'fs'
import assert from 'node:assert/strict'

const src = readFileSync(new URL('./routes/pk-rooms.js', import.meta.url), 'utf8')
const start = src.indexOf('const REBUTTAL_RE =')
const end = src.indexOf('/**\n * 发言后结算一次宠物攻击')
assert.ok(start > 0 && end > start, '无法定位伤害函数段')
const snippet = src.slice(start, end)

// 在隔离作用域求值，导出 computeDamage
const computeDamage = new Function(snippet + '\nreturn computeDamage;')()

const attacker = { atk: 100, spd: 60 }
const defender = { def: 40 }
const SALT = 'fixed-test-salt'

// 正常论点文本（约 120 字，结构清晰、有反驳+论据）
const normal = [
  '首先对方的前提就站不住脚，因为其论据完全建立在单一案例之上。',
  '根据统计数据显示，样本量不足时结论不具备推广价值，这是一个基本常识。',
  '但是我认为关键问题在于因果倒置：并非A导致了B，相反可能是B造就了A。',
].join('')

// 刷分文本：300 字重复废话 + 堆砌关键词
const spam = ('但是根据数据研究表明但是根据数据研究表明').repeat(16) // ~300+ 字

const dNormal = computeDamage(attacker, defender, normal, SALT)
const dSpam = computeDamage(attacker, defender, spam, SALT)

console.log('正常文本伤害:', dNormal)
console.log('刷分文本伤害:', dSpam)
console.log('倍率:', (dSpam.damage / dNormal.damage).toFixed(3))

// 断言1：纯函数——同输入同盐结果一致
assert.deepEqual(
  computeDamage(attacker, defender, normal, SALT),
  dNormal,
  '同输入同盐应完全可复现'
)

// 断言2：300字重复废话不得显著高于120字正常论点（旧版可达2.8x，新版本应≈1或更低）
assert.ok(
  dSpam.damage <= dNormal.damage * 1.15,
  `刷分文本伤害(${dSpam.damage})不应超过正常文本(${dNormal.damage})的1.15倍`
)

// 断言3：零宽字符绕过无效——插入 U+200B 的刷分文本不得反超
const spamObfuscated = spam.split('').join('\u200B')
const dObf = computeDamage(attacker, defender, spamObfuscated, SALT)
console.log('零宽混淆刷分伤害:', dObf)
assert.ok(dObf.damage <= dNormal.damage * 1.15, '零宽字符混淆不得绕过反刷分')

// 断言4：暴击率被封顶（大量不同盐下暴击比例应 ≤ 12% + 容差）
let crits = 0
const N = 2000
for (let i = 0; i < N; i++) {
  if (computeDamage(attacker, defender, normal, 'salt-' + i).crit) crits++
}
console.log(`暴击率: ${(crits / N * 100).toFixed(1)}% (上限12%)`)
assert.ok(crits / N <= 0.15, '暴击率不得超过15%')

// 断言5：非法输入不崩溃
const dBad = computeDamage({}, {}, null, SALT)
assert.ok(dBad.damage >= 1, '空输入应返回至少1点伤害')

console.log('\n✅ 全部伤害公式反刷分断言通过')
