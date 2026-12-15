/**
 * v40.8.6 核心功能加强单测（纯函数级，Node 可直接跑）
 * 运行：node --experimental-strip-types test-debate-fix.ts 或打包后跑
 */
import assert from 'node:assert/strict'
import { pickNextOpener, createOpenerRotation, scoreDebateContent, weightedDebateTotal, smoothPersonaText } from './debatePersonaFix'

let pass = 0
const t = (name: string, fn: () => void) => { fn(); pass++; console.log('  PASS', name) }

console.log('=== 一、开头轮转（防连续重复）===')
const ops = ['直接说结论。', '这个问题不难。', '我的判断很明确：']
t('连续三次不重复同一开头', () => {
  const rot = createOpenerRotation()
  const a = rot.take('INTJ', ops), b = rot.take('INTJ', ops), c = rot.take('INTJ', ops)
  assert.notEqual(a, b); assert.notEqual(b, c)
  assert.equal(rot.take('INTJ', ops), a) // 第4次回到第一个
})
t('不同人格游标独立', () => {
  const rot = createOpenerRotation()
  assert.equal(rot.take('INTJ', ops), ops[0])
  assert.equal(rot.take('ENTP', ops), ops[0])
  assert.equal(rot.take('INTJ', ops), ops[1])
})
t('reset 后可从头开始', () => {
  const rot = createOpenerRotation()
  rot.take('INTJ', ops); rot.reset('INTJ')
  assert.equal(rot.take('INTJ', ops), ops[0])
})
t('纯函数不修改入参、确定性', () => {
  const prev = Object.freeze({ index: 0, text: 'A' })
  const list = Object.freeze(['A', 'B'])
  assert.deepEqual(pickNextOpener(list, prev), pickNextOpener(list, prev))
  assert.equal(prev.index, 0)
})
t('空词库/单一开头安全退化', () => {
  assert.equal(pickNextOpener([]).text, '')
  assert.equal(pickNextOpener(['A'], { index: 0, text: 'A' }).text, 'A')
})

console.log('=== 二、裁判防刷分（实测空话87 vs 实质52）===')
const totalFor = (text: string, msgCount = 3) => Math.round(weightedDebateTotal({
  ...scoreDebateContent(text, msgCount, true), clarity: 78, demeanor: 78,
}))
const spam = '因为所以因此前提推论如果那么但是然而证明意味着，数据统计研究调查比如例如打个比方就像案例书中曾经数据显示概率样本，反驳不同意站不住漏洞你刚说你混淆以偏概全偷换概念不成立。'
const normal = '因为试点学校将晚间自习提前结束，学生获得了更长的睡眠时间。因此建议先在同年级开展对照试验，并保持教师安排和课程难度一致。研究应记录每位学生的睡眠时长，数据应公开缺失情况及测量方法。但是仅观察平均成绩变化仍不足以判断因果，还需要控制家庭辅导差异。'
const shortF = '我理解你的感受，每个普通人的处境都值得被看见。'
t('空泛堆砌分显著低于实质文本（防刷核心）', () => {
  const s = totalFor(spam), n = totalFor(normal)
  console.log('     spam=', s, 'normal=', n)
  assert.ok(s < n - 15, `spam(${s}) 应显著低于 normal(${n})`)
})
t('短而有实质的F型发言不被误杀（Gemini警告）', () => {
  const f = totalFor(shortF, 1)
  console.log('     shortF=', f)
  assert.ok(f > 25, `短F型(${f}) 不应被判为0分水话`)
})
t('重复堆词边际递减（同一词1000次不涨分）', () => {
  const a = totalFor(normal + '反驳'.repeat(100))
  const b = totalFor(normal + '反驳'.repeat(1000))
  console.log('     x100=', a, 'x1000=', b)
  assert.ok(b <= a)
})
t('空文本内容分为0', () => {
  const r = scoreDebateContent('因为所以因此数据证据反驳', 1, false)
  assert.equal(r.logic, 0); assert.equal(r.evidence, 0); assert.equal(r.rebuttal, 0)
})
t('引用去重：同一「」只算一次', () => {
  const once = scoreDebateContent('「对方的前提站不住脚」因为数据表明结论。反驳这个观点。', 2, false)
  const twice = scoreDebateContent('「对方的前提站不住脚」「对方的前提站不住脚」因为数据表明结论。反驳这个观点。', 2, false)
  assert.ok(twice.rebuttal <= once.rebuttal + 8) // 引用分不因重复翻倍
})

console.log('=== 三、拼接标点修复 ===')
t('？。 → ？', () => assert.equal(smoothPersonaText('你有没有想过等等，如果反过来想呢？。'), '你有没有想过等等，如果反过来想呢？'))
t('系动词堆砌去除', () => {
  assert.ok(!smoothPersonaText('问题的核心其实是更深层的问题是——这对人的意义').includes('是更深层的问题是'))
  assert.ok(!smoothPersonaText('我觉得关键在于更深层的问题是——这对人的意义').includes('在于更深层的问题是'))
})
t('正常文本不被改动', () => {
  const normalText = '直接说结论。这个问题不难，核心变量只有一个。'
  assert.equal(smoothPersonaText(normalText), normalText)
})

console.log(`\nALL PASS — ${pass} 项断言`)
