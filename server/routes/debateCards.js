/**
 * v40.8.5 每日 MBTI 思辩签 + 集卡（纯增量趣味玩法）
 *
 * 设计（GPT-6 Astra 方案，按项目真实接线改写）：
 *   - 每账号每天(北京时间)抽 1 张 16 型人格签，服务端随机、当日重复请求返回同一张
 *   - 卡片永久收藏，重复抽中累加次数；集齐 16 张解锁称号「十六面思考者」
 *   - 只创建新表 fun_card_draws / fun_card_titles，不读写宠物/积分/伤害/旧成就
 *   - 身份只来自 authMiddleware 注入的 req.user.id，不接受客户端 userId
 *   - db 用 getDB() 惰性获取（与项目其它路由一致），建表放 ensureDebateCardTables()
 *
 * 端点：POST /api/fun/cards/draw（抽签/当日复看）· GET /api/fun/cards/collection（图鉴）
 */
import { Router } from 'express'
import { randomInt } from 'node:crypto'
import { getDB } from '../db.js'
import { authMiddleware } from './auth.js'

const CARDS = [
  ['INTJ', '远见建筑师', '先看终点，再谈路线。', '为你的立场提出一个长期影响。'],
  ['INTP', '逻辑探险家', '最好的问题会改变答案。', '指出议题中一个未经证明的前提。'],
  ['ENTJ', '破局指挥官', '观点也需要行动方案。', '把你的主张改写成三个可执行步骤。'],
  ['ENTP', '反方魔术师', '换个方向，世界就不同。', '替你不赞同的立场提出一个有力理由。'],
  ['INFJ', '意义寻星者', '观点背后，总有人在乎。', '说出双方各自想保护的一种价值。'],
  ['INFP', '理想守灯人', '温柔也可以有锋芒。', '用一个生活故事解释你的立场。'],
  ['ENFJ', '共识搭桥者', '先找到可以一起站的地方。', '提出双方都可能接受的一条原则。'],
  ['ENFP', '灵感点火者', '第三种可能正在路上。', '提出一个不属于正反双方的新方案。'],
  ['ISTJ', '事实档案员', '让事实为观点打底。', '区分你论述中的事实与推测。'],
  ['ISFJ', '细节守护者', '宏大方案也要照顾具体的人。', '指出方案可能忽略的一类人。'],
  ['ESTJ', '秩序规划师', '好规则经得起执行。', '为你的方案补上一条执行规则。'],
  ['ESFJ', '关系调音师', '理解对方不等于放弃自己。', '先准确复述对方观点，再提出异议。'],
  ['ISTP', '实证拆解师', '让争论接受一次检验。', '设计一个可以验证主张的小实验。'],
  ['ISFP', '体验采样师', '亲身感受也是问题的入口。', '举一个具体体验，并说明它的局限。'],
  ['ESTP', '现场破题手', '把抽象问题放进真实场景。', '构造一个能检验双方观点的场景。'],
  ['ESFP', '表达聚光灯', '说得明白，也是一种力量。', '用一个贴切比喻解释复杂观点。'],
].map(([id, name, fortune, challenge]) => ({ id, name, fortune, challenge }))

const CARD_BY_ID = new Map(CARDS.map(c => [c.id, c]))
const TITLE = { id: 'sixteen_minds', name: '十六面思考者', desc: '集齐全部16张思辩签' }

function beijingDay(now) {
  return new Date(now + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

// 延迟建表（在 initDB().then 中调用），与项目 voice/rating 新表惯例一致
export function ensureDebateCardTables() {
  const db = getDB()
  db.exec(`
    CREATE TABLE IF NOT EXISTS fun_card_draws (
      user_id TEXT NOT NULL,
      day TEXT NOT NULL,
      card_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, day)
    );
    CREATE TABLE IF NOT EXISTS fun_card_titles (
      user_id TEXT NOT NULL,
      title_id TEXT NOT NULL,
      unlocked_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, title_id)
    );
  `)
}

function titleFor(db, userId) {
  const row = db.prepare('SELECT unlocked_at FROM fun_card_titles WHERE user_id = ? AND title_id = ?').get(userId, TITLE.id)
  return row ? { ...TITLE, unlockedAt: row.unlocked_at } : null
}

function doDraw(userId) {
  const db = getDB()
  const now = Date.now()
  const day = beijingDay(now)
  let row = db.prepare('SELECT day, card_id, created_at FROM fun_card_draws WHERE user_id = ? AND day = ?').get(userId, day)
  const replayed = Boolean(row)
  if (!row) {
    const card = CARDS[randomInt(CARDS.length)]
    db.prepare('INSERT INTO fun_card_draws (user_id, day, card_id, created_at) VALUES (?, ?, ?, ?)').run(userId, day, card.id, now)
    row = db.prepare('SELECT day, card_id, created_at FROM fun_card_draws WHERE user_id = ? AND day = ?').get(userId, day)
  }
  const collected = db.prepare('SELECT COUNT(DISTINCT card_id) AS n FROM fun_card_draws WHERE user_id = ?').get(userId).n
  if (collected === CARDS.length) {
    db.prepare('INSERT INTO fun_card_titles (user_id, title_id, unlocked_at) VALUES (?, ?, ?) ON CONFLICT(user_id, title_id) DO NOTHING').run(userId, TITLE.id, now)
  }
  return {
    day, timezone: 'Asia/Shanghai', card: CARD_BY_ID.get(row.card_id),
    drawnAt: row.created_at, collected, total: CARDS.length,
    title: titleFor(db, userId), replayed,
  }
}

function readCollection(userId) {
  const db = getDB()
  const owned = new Map(db.prepare('SELECT card_id, COUNT(*) AS copies, MIN(day) AS first_day FROM fun_card_draws WHERE user_id = ? GROUP BY card_id').all(userId).map(r => [r.card_id, r]))
  return {
    collected: owned.size, total: CARDS.length, title: titleFor(db, userId),
    cards: CARDS.map(card => ({
      ...card, owned: owned.has(card.id),
      copies: owned.get(card.id)?.copies ?? 0,
      firstDay: owned.get(card.id)?.first_day ?? null,
    })),
  }
}

export const debateCardRoutes = Router()
debateCardRoutes.use(authMiddleware) // 项目真实鉴权：JWT → req.user.id

debateCardRoutes.post('/draw', (req, res, next) => {
  try { res.json(doDraw(String(req.user.id))) } catch (e) { next(e) }
})

debateCardRoutes.get('/collection', (req, res, next) => {
  try { res.json(readCollection(String(req.user.id))) } catch (e) { next(e) }
})
