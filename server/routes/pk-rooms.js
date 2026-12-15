import { Router } from 'express'
import { randomBytes } from 'crypto'
import { v4 as uuidv4 } from 'uuid'
import { getDB } from '../db.js'
import { DEFAULT_PET_SPRITES, getPetWithBonus, settlePetBattle } from './pets.js'
// v40.6：PK AI 对战（三档难度 + 静默学习用户风格）——AI 以影子用户参战，机制与真人 PK 完全一致
import { AI_LEVELS, AI_LEVEL_KEYS, learnFromUserText, generateAIReply } from '../ai-opponent.js'
// v40.6.4：PK 客观 AI 裁判（维度引证打分 + 专业报告）；失败回退启发式
import { aiJudgeDebate } from '../pk-judge-ai.js'
// v40.8：PK 自动模式（阶段到点自动推进 + 自由辩论 AI 自循环 + 到点自动裁判出总结）
import { scheduleAutoAdvance, clearAutoModeTimers, registerMoveWriter, runAutoJudge } from '../pk-auto-mode.js'

export const pkRoomRoutes = Router()

// ============================================================
// v40.6 PK AI 对战
// 用户开房 → AI 影子用户自动占反方 → 发言/宠物攻击/裁判/结算全部走真人同链路
// ============================================================

/** 确保 3 个 AI 影子用户存在（幂等；password 为随机不可登录串） */
function ensureAIShadowUsers(db) {
  const ins = db.prepare(`
    INSERT OR IGNORE INTO users (id, username, password, mbti_type, avatar, bio, created_at)
    VALUES (?, ?, ?, NULL, '', 'PK AI 对手（服务端驱动）', ?)
  `)
  const now = Date.now()
  for (const key of AI_LEVEL_KEYS) {
    const cfg = AI_LEVELS[key]
    ins.run(cfg.id, cfg.label, 'x-ai-' + Math.random().toString(36).slice(2, 14), now)
  }
}

/** AI 房间当前真人 user（AI 房间最多 1 名真人） */
function aiHumanUser(db, roomId) {
  return db.prepare(`
    SELECT p.user_id FROM pk_participants p WHERE p.room_id = ? AND p.user_id NOT LIKE 'ai__%'
  `).get(roomId)?.user_id || null
}

/** AI 房间当前 AI 影子 id（按 ai_level） */
function aiShadowId(db, roomId) {
  const room = db.prepare('SELECT ai_level FROM pk_rooms WHERE id = ?').get(roomId)
  return room?.ai_level ? AI_LEVELS[room.ai_level]?.id || null : null
}

/** AI 是否该回（触发后防重复：每阶段最多回 n 条；用户发言晚于 AI 上一条才回） */
function shouldAIReply(db, roomId, aiId, humanId) {
  const humanLast = db.prepare('SELECT created_at FROM pk_moves WHERE room_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 1').get(roomId, humanId)
  const aiLast = db.prepare('SELECT created_at FROM pk_moves WHERE room_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 1').get(roomId, aiId)
  if (!humanLast) return false // 用户还没发言，AI 不主动开场（等待用户发起）
  if (!aiLast) return true     // AI 本场首回
  return humanLast.created_at > aiLast.created_at
}

/** 组装 AI 回复并落库广播（复用真人 move 的宠物攻击/广播链路） */
async function runAIReply(app, roomId) {
  const db = getDB()
  const room = db.prepare('SELECT * FROM pk_rooms WHERE id = ?').get(roomId)
  if (!room || !room.ai_mode) return
  const aiId = aiShadowId(db, roomId)
  const humanId = aiHumanUser(db, roomId)
  if (!aiId || !humanId) return
  const SPEAK = ['opening', 'free_debate', 'closing']
  if (!SPEAK.includes(room.current_phase)) return
  if (!shouldAIReply(db, roomId, aiId, humanId)) return

  const levelKey = room.ai_level || 'beginner'
  const sideName = '反方'
  const raw = await generateAIReply({
    levelKey,
    topic: room.topic,
    phase: room.current_phase,
    sideName,
    humanUserId: humanId,
    history: db.prepare(`
      SELECT m.user_id, m.content FROM pk_moves m
      WHERE m.room_id = ? ORDER BY m.created_at ASC LIMIT 24
    `).all(roomId).map(m => ({
      role: m.user_id === aiId ? 'ai' : 'human',
      content: m.content,
    })),
  })

  // AI 落库（与真人 move 同链路：宠物攻击由服务端结算并广播）
  addPKMove(app, db, room, aiId, raw, 'speech')

  // v40.6.3：AI 发言完毕 → 回合归还用户 + 广播（前端据此解锁输入并提示"轮到你"）
  db.prepare('UPDATE pk_rooms SET turn_user_id = ? WHERE id = ?').run(humanId, roomId)
  const io = app?.get?.('io')
  if (io) io.to(`pk-room-${roomId}`).emit('pk-turn', { roomId, turnUserId: humanId })
}

/** 用户提交发言后的 AI 调度（真人 move 路由调用） */
function maybeScheduleAIOpponent(app, db, room, userId) {
  if (!room.ai_mode || !room.ai_level) return
  if (String(userId).startsWith('ai__')) return // AI 自己的 move 不再递归调度
  // 静默学习用户表达（v40.6 learner）
  const humanMove = db.prepare('SELECT content FROM pk_moves WHERE room_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 1').get(room.id, userId)
  if (humanMove?.content) {
    try { learnFromUserText(db, userId, humanMove.content) } catch (e) { /* 学习失败静默 */ }
  }
  const delay = 400 + Math.random() * 600 // v40.6.1：AI 略作"反应"即回（0.4~1s），不再人为拖慢
  const io = app?.get?.('io')
  const aiCfg = AI_LEVELS[room.ai_level] || AI_LEVELS.beginner
  if (io) {
    // v40.6.1：先广播"AI 正在输入"，用户立刻看到对方在回，消除等待焦虑
    io.to(`pk-room-${room.id}`).emit('ai-typing', { roomId: room.id, userId: aiCfg.id, username: aiCfg.label, level: aiCfg.title })
  }
  setTimeout(async () => {
    try {
      await runAIReply(app, room.id)
    } catch (e) {
      console.warn('[PK-AI] 生成发言失败:', e.message)
      // v40.6.3：AI 失败 → 回合归还用户，避免用户卡在"对方发言中"
      try {
        const db = getDB()
        const humanId = aiHumanUser(db, room.id)
        if (humanId) {
          db.prepare('UPDATE pk_rooms SET turn_user_id = ? WHERE id = ?').run(humanId, room.id)
          if (io) io.to(`pk-room-${room.id}`).emit('pk-turn', { roomId: room.id, turnUserId: humanId })
        }
      } catch (err) { /* 归还失败静默 */ }
      if (io) {
        io.to(`pk-room-${room.id}`).emit('new-move', {
          id: 'sys-' + Date.now(),
          roomId: room.id,
          userId: 'sys',
          username: '系统',
          avatar: '',
          mbtiType: null,
          content: `🤖 AI 辩友走神了（${e.message}），现在轮到你，请继续发言。`,
          moveType: 'system',
          side: null,
          phase: room.current_phase,
          createdAt: Date.now(),
        })
      }
    }
  }, delay)
}

// ============================================================
// 辩论PK房间系统
// 阶段：waiting → preparation → opening → free_debate → closing → judging → finished
// ============================================================

const ROOM_PHASES = ['waiting', 'preparation', 'opening', 'free_debate', 'closing', 'judging', 'finished']

const PHASE_DURATIONS = {
  preparation: 60,   // 准备 60s
  opening: 120,      // 立论 120s
  free_debate: 300,  // 自由辩论 300s
  closing: 90,       // 总结 90s
  judging: 30,       // 裁判评分 30s
}

// ============================================================
// v40 服务器权威宠物战斗系统
// 擂台快照：preparation 阶段锁定双方属性（含装备加成）
// 伤害计算：发言内容 → 服务器算伤害 → 广播 → 两端动画一致
// 结算：judge 时统一发放经验/积分/胜负
// ============================================================

const TEMP_PET = { name: '辩灵', spriteType: 'slime', emoji: '🟢', stats: { hp: 100, atk: 10, def: 8, spd: 10 } }

/**
 * preparation 阶段初始化双方战斗快照（幂等：先清旧状态再写入）
 * 无宠物的玩家获得临时「辩灵」，保证擂台始终可战
 */
function initBattleState(db, roomId) {
  const participants = db.prepare(`
    SELECT p.user_id FROM pk_participants p WHERE p.room_id = ?
  `).all(roomId)

  db.prepare('DELETE FROM pk_battle_state WHERE room_id = ?').run(roomId)

  const now = Date.now()
  const insert = db.prepare(`
    INSERT INTO pk_battle_state (room_id, user_id, name, sprite_type, emoji, hp, max_hp, atk, def, spd, damage_dealt, damage_taken, is_temp, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
  `)

  for (const p of participants) {
    const owned = getPetWithBonus(db, p.user_id)
    if (owned) {
      // 快照 HP 用满血 max_hp：擂台是「本场战斗」的独立血条，不沿用野外残血
      const atk = owned.pet.atk + owned.bonus.atk
      const def = owned.pet.def + owned.bonus.def
      const spd = owned.pet.spd + owned.bonus.spd
      insert.run(roomId, p.user_id, owned.pet.name, owned.pet.sprite_type, owned.pet.emoji, owned.pet.max_hp, owned.pet.max_hp, atk, def, spd, 0, now)
    } else {
      // 无宠物 → 临时辩灵参战（不落库到 pets 表，judge 结算时自动跳过）
      insert.run(roomId, p.user_id, TEMP_PET.name, TEMP_PET.spriteType, TEMP_PET.emoji, TEMP_PET.stats.hp, TEMP_PET.stats.hp, TEMP_PET.stats.atk, TEMP_PET.stats.def, TEMP_PET.stats.spd, 1, now)
    }
  }

  return getBattleStates(db, roomId)
}

/** 读取房间战斗快照（驼峰格式，直接给前端用） */
function getBattleStates(db, roomId) {
  return db.prepare('SELECT * FROM pk_battle_state WHERE room_id = ?').all(roomId).map(s => ({
    roomId: s.room_id,
    userId: s.user_id,
    name: s.name,
    spriteType: s.sprite_type,
    emoji: s.emoji,
    hp: s.hp,
    maxHp: s.max_hp,
    atk: s.atk,
    def: s.def,
    spd: s.spd,
    damageDealt: s.damage_dealt,
    damageTaken: s.damage_taken,
    isTemp: !!s.is_temp,
  }))
}

/**
 * 发言伤害计算（服务器权威）
 * v40.7 反刷分修复（GPT 方案 + Gemini 交叉意见）：
 *   - 字数收益改为对数并封顶，杜绝 150 字凑数刷满质量。
 *   - 重复堆砌（单字/四字片段/英文词）折算有效字数并施加质量惩罚。
 *   - 关键词按分句判定，避免一句“但是根据数据”即拿满奖励。
 *   - 随机区间收窄到 ±4%、暴击率封顶 12% / 倍率 1.2（原 ±15%、40%、1.5 太赌）。
 *   - 随机由「服务端盐 + 输入」派生：客户端无法离线枚举刷暴击；
 *     serverSalt 为可选参数，单测注入固定盐即可复现（保持可测纯函数）。
 */
const REBUTTAL_RE = /不对|错误|反驳|否认|未必|并非|相反|但是|然而|不同意|\b(?:wrong|not\s+true|however|but|disagree|refute|objection)\b/i
const EVIDENCE_RE = /根据|数据|研究表明|例如|举例|案例|统计|调查|实验|证据|事实|\b(?:research|study|data|evidence|example|according\s+to)\b/i

const PK_DAMAGE_RULES = Object.freeze({
  maxContentLength: 4096,
  lengthCap: 180,
  lengthBonus: 0.45,
  rebuttalBonus: 0.18,
  evidenceBonus: 0.14,
  repetitionPenalty: 0.65,
  randomRange: 0.04,
  maxCritChance: 0.12,
  critSpeedDivisor: 500,
  critMultiplier: 1.2,
})

function pkClamp(value, min, max) { return Math.max(min, Math.min(max, value)) }
function pkStat(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0
}

// 归一化：先剥离零宽/控制字符（Gemini 交叉意见：否则插入 U+200B 可绕过重复检测），
// 再 NFKC + 去标点，最后截断（先去噪再 slice，防止开头灌零宽字符把有效内容截空）。
function pkNormalizeContent(content) {
  return (typeof content === 'string' ? content : '')
    .replace(/[\u200B-\u200D\uFEFF\u0000-\u001F]/g, '') // 剥零宽/控制字符
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .slice(0, PK_DAMAGE_RULES.maxContentLength)
}

// FNV-1a + avalanche：仅用于小幅游戏波动，不是安全随机数。
function pkRandom01(seed) {
  if (typeof seed !== 'string') return 0.5
  let hash = 0x811c9dc5
  for (let i = 0; i < seed.length; i++) hash = Math.imul(hash ^ seed.charCodeAt(i), 0x01000193)
  hash ^= hash >>> 16
  hash = Math.imul(hash, 0x85ebca6b)
  hash ^= hash >>> 13
  hash = Math.imul(hash, 0xc2b2ae35)
  hash ^= hash >>> 16
  return (hash >>> 0) / 0x100000000
}

function pkRepetitionScore(text) {
  const chars = Array.from(text.replace(/\s+/g, ''))
  const length = chars.length
  if (length < 12) return 0
  const frequencies = new Map()
  let maxFrequency = 0
  for (const char of chars) {
    const count = (frequencies.get(char) || 0) + 1
    frequencies.set(char, count)
    maxFrequency = Math.max(maxFrequency, count)
  }
  const characterScore = pkClamp((maxFrequency / length - 0.18) / 0.42, 0, 1)
  const grams = new Map()
  let duplicateGrams = 0
  const gramCount = length - 3
  for (let i = 0; i < gramCount; i++) {
    const gram = chars.slice(i, i + 4).join('')
    const count = (grams.get(gram) || 0) + 1
    grams.set(gram, count)
    if (count > 1) duplicateGrams++
  }
  const phraseScore = gramCount > 0 ? pkClamp((duplicateGrams / gramCount - 0.15) / 0.65, 0, 1) : 0
  const words = text.match(/[a-z]+/g) || []
  let wordScore = 0
  if (words.length >= 8) {
    const counts = new Map()
    let excess = 0
    for (const word of words) {
      const count = (counts.get(word) || 0) + 1
      counts.set(word, count)
      if (count > 2) excess++
    }
    wordScore = pkClamp((excess / words.length - 0.15) / 0.55, 0, 1)
  }
  return Math.max(characterScore, phraseScore, wordScore)
}

function computeDamage(attacker, defender, content, serverSalt) {
  const rules = PK_DAMAGE_RULES
  const atk = pkStat(attacker && attacker.atk)
  const def = pkStat(defender && defender.def)
  const spd = pkStat(attacker && attacker.spd)
  const base = Math.max(1, atk - Math.floor(def / 2))

  const text = pkNormalizeContent(content)
  const length = Array.from(text.replace(/\s+/g, '')).length
  const repetition = pkRepetitionScore(text)
  const effectiveLength = Math.min(rules.lengthCap, length * (1 - 0.85 * repetition))
  const lengthBonus = rules.lengthBonus *
    Math.log1p(effectiveLength / 20) / Math.log1p(rules.lengthCap / 20)

  const clauses = (typeof content === 'string' ? content : '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .slice(0, rules.maxContentLength)
    .normalize('NFKC')
    .split(/[。！？!?；;\n]+/u)
    .map(pkNormalizeContent)
    .filter(clause => Array.from(clause.replace(/\s+/g, '')).length >= 16 && pkRepetitionScore(clause) < 0.45)
  const argumentBonus = (clauses.some(c => REBUTTAL_RE.test(c)) ? rules.rebuttalBonus : 0) +
    (clauses.some(c => EVIDENCE_RE.test(c)) ? rules.evidenceBonus : 0)
  const quality = (0.7 + lengthBonus + argumentBonus * (1 - repetition)) * (1 - rules.repetitionPenalty * repetition)

  // 服务端盐：运行时用随机（客户端不可预测）；单测注入固定值即可复现。
  const salt = typeof serverSalt === 'string' ? serverSalt : String(Date.now()) + ':' + Math.random()
  const seed = JSON.stringify([atk, def, spd, text])
  const rand = 1 - rules.randomRange + pkRandom01('damage:' + salt + ':' + seed) * rules.randomRange * 2
  const critChance = Math.min(rules.maxCritChance, spd / rules.critSpeedDivisor)
  const crit = pkRandom01('crit:' + salt + ':' + seed) < critChance
  let damage = Math.round(base * quality * rand)
  if (crit) damage = Math.round(damage * rules.critMultiplier)
  return { damage: Math.max(1, damage), crit }
}

/**
 * 发言后结算一次宠物攻击：打对方快照、更新累计伤害、返回广播负载
 * 只有一方有快照时跳过（防御性，正常 initBattleState 后双方都有）
 */
function applyPetAttack(db, roomId, attackerId, content) {
  const attacker = db.prepare('SELECT * FROM pk_battle_state WHERE room_id = ? AND user_id = ?').get(roomId, attackerId)
  if (!attacker) return null

  const defender = db.prepare(
    'SELECT * FROM pk_battle_state WHERE room_id = ? AND user_id != ? LIMIT 1'
  ).get(roomId, attackerId)
  if (!defender) return null

  // 服务端不可预测盐，防止客户端通过微调文本离线枚举暴击/波动
  const serverSalt = randomBytes(16).toString('hex')
  const { damage, crit } = computeDamage(attacker, defender, content, serverSalt)

  const newDefHp = Math.max(0, defender.hp - damage)
  db.prepare('UPDATE pk_battle_state SET damage_dealt = damage_dealt + ? WHERE room_id = ? AND user_id = ?')
    .run(damage, roomId, attackerId)
  db.prepare('UPDATE pk_battle_state SET hp = ?, damage_taken = damage_taken + ? WHERE room_id = ? AND user_id = ?')
    .run(newDefHp, damage, roomId, defender.user_id)

  return {
    roomId,
    attackerId,
    defenderId: defender.user_id,
    damage,
    crit,
    attackerHp: attacker.hp,
    defenderHp: newDefHp,
    knockOut: newDefHp === 0,
  }
}

// 创建辩论房间
pkRoomRoutes.post('/create', (req, res) => {
  const db = getDB()
  const { topic, position, isPublic, maxParticipants, creatorId } = req.body

  if (!topic) {
    return res.status(400).json({ error: '请输入辩题' })
  }

  const roomId = uuidv4().slice(0, 8).toUpperCase()
  const now = Date.now()

  db.prepare(`
    INSERT INTO pk_rooms (id, topic, position, current_phase, is_public, max_participants, creator_id, created_at, started_at, phase_started_at)
    VALUES (?, ?, ?, 'waiting', ?, ?, ?, ?, NULL, NULL)
  `).run(roomId, topic, position || '正方', isPublic !== false ? 1 : 0, maxParticipants || 2, creatorId, now)

  // 创建者自动成为第一位参与者（避免创建后自己是旁观者）
  if (creatorId) {
    db.prepare(`
      INSERT INTO pk_participants (id, room_id, user_id, side, status, joined_at)
      VALUES (?, ?, ?, ?, 'joined', ?)
    `).run(uuidv4(), roomId, creatorId, (position || '正方') === '反方' ? 'con' : 'pro', now)
  }

  const room = db.prepare('SELECT * FROM pk_rooms WHERE id = ?').get(roomId)
  const io = req.app.get('io')
  if (io) io.to('pk-lobby').emit('room-created', room)

  res.json({ room, message: '房间创建成功' })
})

// v40.6：创建 AI 对战房间（三档难度，AI 自动占反方；机制与真人 PK 完全一致）
pkRoomRoutes.post('/ai/create', (req, res) => {
  const db = getDB()
  const { userId, level, topic } = req.body || {}
  if (!userId) return res.status(400).json({ error: 'userId 必填' })

  const lv = AI_LEVELS[level] || AI_LEVELS.beginner
  ensureAIShadowUsers(db)

  const fallbackTopics = [
    'AI 是否应该拥有创作版权', 'MBTI 测试是否科学', '996 工作制是否合理',
    '社交媒体让人更孤独还是更连接', '金钱能否买到幸福', '大学教育是否值得',
    '远程办公 vs 办公室办公', '人是否应该追求永远正确',
  ]
  const finalTopic = (typeof topic === 'string' && topic.trim().length >= 4)
    ? topic.trim()
    : fallbackTopics[Math.floor(Math.random() * fallbackTopics.length)]

  const roomId = uuidv4().slice(0, 8).toUpperCase()
  const now = Date.now()
  db.prepare(`
    INSERT INTO pk_rooms (id, topic, position, current_phase, is_public, max_participants, creator_id, ai_mode, ai_level, turn_user_id, created_at, started_at, phase_started_at)
    VALUES (?, ?, '正方', 'waiting', 0, 2, ?, 1, ?, ?, ?, NULL, NULL)
  `).run(roomId, finalTopic, userId, level || 'beginner', userId, now)

  const insPart = db.prepare(`
    INSERT INTO pk_participants (id, room_id, user_id, side, status, joined_at)
    VALUES (?, ?, ?, ?, 'joined', ?)
  `)
  insPart.run(uuidv4(), roomId, userId, 'pro', now)        // 用户：正方
  insPart.run(uuidv4(), roomId, lv.id, 'con', now)         // AI：反方（影子用户）

  const room = db.prepare(`
    SELECT r.*,
      (SELECT COUNT(*) FROM pk_participants WHERE room_id = r.id) as participant_count
    FROM pk_rooms r WHERE r.id = ?
  `).get(roomId)

  res.json({ room, opponent: { label: lv.label, level: lv.title, id: lv.id } })
})

// 获取房间列表（只显示公开且未满的房间）
pkRoomRoutes.get('/list', (req, res) => {
  const db = getDB()
  const rooms = db.prepare(`
    SELECT r.*,
      (SELECT COUNT(*) FROM pk_participants WHERE room_id = r.id) as participant_count
    FROM pk_rooms r
    WHERE r.current_phase != 'finished'
      AND r.is_public = 1
      AND COALESCE(r.ai_mode, 0) = 0
      AND (SELECT COUNT(*) FROM pk_participants WHERE room_id = r.id) < r.max_participants
    ORDER BY r.created_at DESC
    LIMIT 50
  `).all()

  res.json(rooms)
})

// 获取房间详情
pkRoomRoutes.get('/:roomId', (req, res) => {
  const db = getDB()
  const room = db.prepare(`
    SELECT r.*,
      (SELECT COUNT(*) FROM pk_participants WHERE room_id = r.id) as participant_count
    FROM pk_rooms r WHERE r.id = ?
  `).get(req.params.roomId)

  if (!room) return res.status(404).json({ error: '房间不存在' })

  const participants = db.prepare(`
    SELECT p.*, u.username, u.mbti_type, u.avatar
    FROM pk_participants p
    LEFT JOIN users u ON p.user_id = u.id
    WHERE p.room_id = ?
  `).all(req.params.roomId)

  // 转换为前端驼峰格式（与 /move 实时推送格式保持一致，否则历史消息渲染错乱）
  const moves = db.prepare(`
    SELECT m.*, u.username, u.avatar, u.mbti_type AS mbti_type, pp.side
    FROM pk_moves m
    LEFT JOIN users u ON m.user_id = u.id
    LEFT JOIN pk_participants pp ON pp.room_id = m.room_id AND pp.user_id = m.user_id
    WHERE m.room_id = ?
    ORDER BY m.created_at ASC
  `).all(req.params.roomId).map(m => ({
    id: m.id,
    roomId: m.room_id,
    userId: m.user_id,
    username: m.username,
    avatar: m.avatar,
    mbtiType: m.mbti_type,
    content: m.content,
    moveType: m.move_type,
    side: m.side,
    phase: m.phase,
    createdAt: m.created_at,
  }))

  const judgeResult = db.prepare('SELECT * FROM pk_judge_results WHERE room_id = ?').get(req.params.roomId)

  res.json({ room, participants, moves, judgeResult })
})

// 加入房间
pkRoomRoutes.post('/:roomId/join', (req, res) => {
  const db = getDB()
  const { userId, side } = req.body
  const { roomId } = req.params

  const room = db.prepare('SELECT * FROM pk_rooms WHERE id = ?').get(roomId)
  if (!room) return res.status(404).json({ error: '房间不存在' })
  if (room.current_phase !== 'waiting') {
    return res.status(400).json({ error: '辩论已开始，无法加入' })
  }

  const count = db.prepare('SELECT COUNT(*) as cnt FROM pk_participants WHERE room_id = ?').get(roomId)
  if (count.cnt >= room.max_participants) {
    return res.status(400).json({ error: '房间已满' })
  }

  const existing = db.prepare('SELECT * FROM pk_participants WHERE room_id = ? AND user_id = ?').get(roomId, userId)
  if (existing) return res.status(400).json({ error: '你已在此房间中' })

  const now = Date.now()
  const participantId = uuidv4()

  db.prepare(`
    INSERT INTO pk_participants (id, room_id, user_id, side, status, joined_at)
    VALUES (?, ?, ?, ?, 'joined', ?)
  `).run(participantId, roomId, userId, side || (count.cnt === 0 ? 'pro' : 'con'), now)

  const participants = db.prepare(`
    SELECT p.*, u.username, u.mbti_type, u.avatar
    FROM pk_participants p LEFT JOIN users u ON p.user_id = u.id WHERE p.room_id = ?
  `).all(roomId)

  const io = req.app.get('io')
  if (io) {
    io.to(`pk-room-${roomId}`).emit('participant-joined', participants)
    io.to('pk-lobby').emit('room-updated', roomId)
  }

  res.json({ participantId, participants })
})

// 离开房间
pkRoomRoutes.post('/:roomId/leave', (req, res) => {
  const db = getDB()
  const { userId } = req.body
  const room = db.prepare('SELECT * FROM pk_rooms WHERE id = ?').get(req.params.roomId)

  db.prepare('DELETE FROM pk_participants WHERE room_id = ? AND user_id = ?').run(req.params.roomId, userId)

  const io = req.app.get('io')
  const remaining = db.prepare('SELECT COUNT(*) as cnt FROM pk_participants WHERE room_id = ?').get(req.params.roomId)

  if (room) {
    if (remaining.cnt < 2 && room.current_phase !== 'finished') {
      // v40.8：有人离开 → 停掉服务端自动推进/自循环，避免空房继续跑 AI
      clearAutoModeTimers(req.params.roomId)
      // 参与者不足2人 → 重置回等待阶段，防止对局卡死
      db.prepare(`UPDATE pk_rooms SET current_phase = 'waiting', phase_started_at = NULL, phase_duration = 0 WHERE id = ?`)
        .run(req.params.roomId)
      if (io) {
        io.to(`pk-room-${req.params.roomId}`).emit('phase-changed', {
          phase: 'waiting', startedAt: Date.now(), duration: 0
        })
      }
    }

    // 等待阶段且空房间 → 直接删除，避免僵尸房间堆积
    if (remaining.cnt === 0 && room.current_phase === 'waiting') {
      db.prepare('DELETE FROM pk_moves WHERE room_id = ?').run(req.params.roomId)
      db.prepare('DELETE FROM pk_rooms WHERE id = ?').run(req.params.roomId)
      if (io) io.to('pk-lobby').emit('room-removed', req.params.roomId)
      return res.json({ success: true, roomDeleted: true })
    }
  }

  if (io) {
    const participants = db.prepare(`
      SELECT p.*, u.username, u.mbti_type, u.avatar
      FROM pk_participants p LEFT JOIN users u ON p.user_id = u.id WHERE p.room_id = ?
    `).all(req.params.roomId)
    io.to(`pk-room-${req.params.roomId}`).emit('participant-joined', participants)
  }

  res.json({ success: true })
})

// 切换阶段（房主或系统自动）
pkRoomRoutes.post('/:roomId/phase', (req, res) => {
  const db = getDB()
  const { phase, userId } = req.body
  const room = db.prepare('SELECT * FROM pk_rooms WHERE id = ?').get(req.params.roomId)

  if (!room) return res.status(404).json({ error: '房间不存在' })
  if (!ROOM_PHASES.includes(phase)) return res.status(400).json({ error: '无效阶段' })

  // 阶段顺序校验：只能切换到下一阶段（相同阶段幂等允许），防止双端竞态跳级
  const currentIdx = ROOM_PHASES.indexOf(room.current_phase)
  const nextIdx = ROOM_PHASES.indexOf(phase)
  if (phase !== room.current_phase && nextIdx !== currentIdx + 1) {
    return res.status(400).json({ error: `阶段切换顺序错误：当前 ${room.current_phase}，不能直接切换到 ${phase}` })
  }

  // 如果阶段是 preparation，检查参与者数量
  if (phase === 'preparation') {
    const count = db.prepare('SELECT COUNT(*) as cnt FROM pk_participants WHERE room_id = ?').get(req.params.roomId)
    if (count.cnt < 2) return res.status(400).json({ error: '至少需要2人才能开始' })
  }

  // v40.6.2：AI 房跳过漫长准备——preparation 仅 8s（展示宠物快照即开辩），真人房保持原时长
  const duration = (phase === 'preparation' && room.ai_mode)
    ? 8
    : (PHASE_DURATIONS[phase] || 0)
  const now = Date.now()

  db.prepare(`
    UPDATE pk_rooms SET current_phase = ?, phase_started_at = ?, phase_duration = ?
    WHERE id = ?
  `).run(phase, now, duration, req.params.roomId)

  if (phase !== 'waiting' && !room.started_at) {
    db.prepare('UPDATE pk_rooms SET started_at = ? WHERE id = ?').run(now, req.params.roomId)
  }

  // v40.6.3：AI 房每次切阶段 → 发言权归还用户（保证用户总能发言；AI 由用户发言触发回复）
  if (room.ai_mode) {
    try {
      const humanId = aiHumanUser(db, req.params.roomId)
      if (humanId) {
        db.prepare('UPDATE pk_rooms SET turn_user_id = ? WHERE id = ?').run(humanId, req.params.roomId)
      }
    } catch (e) { /* 静默 */ }
  }

  // v40：进入准备阶段时锁定双方宠物战斗快照并广播（擂台初始化）
  let battleStates = null
  if (phase === 'preparation') {
    battleStates = initBattleState(db, req.params.roomId)
  }

  const io = req.app.get('io')
  if (io) {
    io.to(`pk-room-${req.params.roomId}`).emit('phase-changed', {
      phase, startedAt: now, duration
    })
    if (battleStates) {
      io.to(`pk-room-${req.params.roomId}`).emit('battle-init', battleStates)
    }
  }

  // v40.8：AI 房交给服务端自动推进（到点必走下一阶段 → 自循环 → 自动裁判），
  //       人类房仍由客户端计时器推进——避免双端同时推进时客户端 POST 撞 400「阶段顺序错误」
  if (room.ai_mode && duration > 0) {
    scheduleAutoAdvance(req.app, req.params.roomId, phase, duration * 1000)
  }
  // v40.8：客户端可能比服务端定时器先切到 judging —— 这里兜一手，保证裁判一定会跑
  //        （triggerJudgeAndSummary 内部有幂等 + 并发守卫，两条路径都到也不会重复判）
  if (room.ai_mode && phase === 'judging') {
    runAutoJudge(req.app, req.params.roomId).catch((e) => console.warn('[PK-AUTO] runAutoJudge:', e.message))
  }

  res.json({ phase, startedAt: now, duration, battleStates })
})

// 通用发言落库（真人 move 与 v40.6 AI 回复共用，保证宠物攻击/广播一致）
function addPKMove(app, db, room, userId, content, moveType) {
  const SPEAK_PHASES = ['opening', 'free_debate', 'closing']
  if (!SPEAK_PHASES.includes(room.current_phase)) {
    return { ok: false, error: `当前阶段 ${room.current_phase} 不允许发言` }
  }
  const text = typeof content === 'string' ? content.trim() : ''
  if (!text) return { ok: false, error: '发言内容不能为空' }

  const moveId = uuidv4()
  const now = Date.now()
  db.prepare(`
    INSERT INTO pk_moves (id, room_id, user_id, content, move_type, phase, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(moveId, room.id, userId, text, moveType || 'speech', room.current_phase, now)

  const user = db.prepare('SELECT username, avatar, mbti_type FROM users WHERE id = ?').get(userId)
  const participant = db.prepare('SELECT side FROM pk_participants WHERE room_id = ? AND user_id = ?').get(room.id, userId)

  const move = { id: moveId, roomId: room.id, userId, username: user?.username || '神秘辩友', avatar: user?.avatar || '', mbtiType: user?.mbti_type || null, content: text, moveType: moveType || 'speech', side: participant?.side || null, phase: room.current_phase, createdAt: now }

  // v40：服务器权威宠物攻击 —— 发言即攻击，伤害由服务端计算并广播
  const battleEvent = applyPetAttack(db, room.id, userId, text)

  const io = app?.get?.('io')
  if (io) {
    io.to(`pk-room-${room.id}`).emit('new-move', move)
    if (battleEvent) {
      io.to(`pk-room-${room.id}`).emit('pet-battle', battleEvent)
    }
  }
  return { ok: true, move, battleEvent }
}

// 提交辩论发言（真人）
pkRoomRoutes.post('/:roomId/move', (req, res) => {
  const db = getDB()
  const { userId, content, moveType } = req.body

  const room = db.prepare('SELECT * FROM pk_rooms WHERE id = ?').get(req.params.roomId)
  if (!room) return res.status(404).json({ error: '房间不存在' })

  // v40.6.3：AI 对战回合制 —— 发言权校验（真人房 turn 为 NULL 不限制，保持自由发言）
  if (room.ai_mode && room.turn_user_id && room.turn_user_id !== userId) {
    const turnOwner = db.prepare('SELECT username FROM users WHERE id = ?').get(room.turn_user_id)
    return res.status(400).json({ error: `请等「${turnOwner?.username || '对方'}」发言完再继续` })
  }

  const r = addPKMove(req.app, db, room, userId, content, moveType)
  if (!r.ok) return res.status(400).json({ error: r.error })

  // v40.6.3：发言权交予 AI（用户发完 → 自动轮到对方；AI 回完再归还）
  if (room.ai_mode) {
    const aiId = aiShadowId(db, room.id)
    if (aiId) {
      db.prepare('UPDATE pk_rooms SET turn_user_id = ? WHERE id = ?').run(aiId, room.id)
      const io = req.app.get('io')
      if (io) io.to(`pk-room-${room.id}`).emit('pk-turn', { roomId: room.id, turnUserId: aiId })
    }
  }

  // v40.6：真人发言后 → AI 对手调度（学习用户 + 延迟回复）
  maybeScheduleAIOpponent(req.app, db, room, userId)

  res.json({ move: r.move, battleEvent: r.battleEvent })
})

// AI 裁判评分
pkRoomRoutes.post('/:roomId/judge', async (req, res) => {
  const db = getDB()
  const room = db.prepare('SELECT * FROM pk_rooms WHERE id = ?').get(req.params.roomId)

  if (!room) return res.status(404).json({ error: '房间不存在' })

  // 幂等：已评分完成的房间直接返回已有结果，避免重复评分/重复发放积分
  const existingResult = db.prepare('SELECT scores FROM pk_judge_results WHERE room_id = ?').get(req.params.roomId)
  if (existingResult) {
    try {
      return res.json(JSON.parse(existingResult.scores))
    } catch {
      return res.json({ existingResult })
    }
  }

  const participants = db.prepare(`
    SELECT p.*, u.username, u.mbti_type FROM pk_participants p
    LEFT JOIN users u ON p.user_id = u.id WHERE p.room_id = ?
  `).all(req.params.roomId)

  const moves = db.prepare(`
    SELECT m.*, u.username FROM pk_moves m
    LEFT JOIN users u ON m.user_id = u.id
    WHERE m.room_id = ? ORDER BY m.created_at ASC
  `).all(req.params.roomId)

  // v40.6.4：客观 AI 裁判优先（维度引证评分 + 专业复盘）；AI 不可用才回退关键词启发式
  let scores
  try {
    const { zhihuEnabled } = await import('../zhihu.js')
    if (zhihuEnabled()) {
      scores = await aiJudgeDebate(room, participants, moves)
      console.log(`[PK-Judge] ${req.params.roomId} 已用客观 AI 裁判`)
    } else {
      scores = judgeDebate(room, participants, moves)
    }
  } catch (e) {
    console.warn('[PK-Judge] AI 裁判失败，回退启发式:', e.message)
    scores = judgeDebate(room, participants, moves)
  }

  // v40.4：把本地 5 维映射为 7 维 dimScores → 给宠物链接用
  const buildDimScores = (userId) => {
    const result = scores.results?.find(r => r.userId === userId)
    if (!result || !result.scores) {
      return [
        { key: 'logic', score: 50 }, { key: 'evidence', score: 50 },
        { key: 'rhetoric', score: 50 }, { key: 'strategy', score: 50 },
        { key: 'clarity', score: 50 }, { key: 'demeanor', score: 70 },
        { key: 'ethics', score: 60 },
      ]
    }
    const s = result.scores
    return [
      { key: 'logic',    score: s.logic ?? 50 },
      { key: 'evidence', score: s.evidence ?? 50 },
      { key: 'rhetoric', score: s.eloquence ?? 50 },        // eloquence → rhetoric
      { key: 'strategy', score: s.rebuttal ?? 50 },          // rebuttal → strategy（策略反击）
      { key: 'clarity',  score: s.eloquence ?? 50 },         // 同上复用
      { key: 'demeanor', score: s.etiquette ?? 50 },
      { key: 'ethics',   score: Math.max(0, (s.etiquette ?? 50) - 5) }, // 礼仪风度含道德伦理
    ]
  }

  // v40：宠物战斗结算 —— 服务端统一发放经验/积分/胜负（不再依赖前端调用 /battle-result）
  const battleStates = db.prepare('SELECT * FROM pk_battle_state WHERE room_id = ?').all(req.params.roomId)
  const petReport = []
  if (battleStates.length > 0) {
    for (const bs of battleStates) {
      if (bs.is_temp) {
        petReport.push(`🟢 **${bs.name}**（${bs.emoji}）：临时辩灵飘然而散，无战斗收获`)
        continue
      }
      const playerScore = scores.results?.find(r => r.userId === bs.user_id)?.total || 50
      const result = settlePetBattle(db, {
        userId: bs.user_id,
        won: bs.user_id === scores.winner,
        damageDealt: bs.damage_dealt,
        damageTaken: bs.damage_taken,
        debateScore: playerScore,
        dimScores: buildDimScores(bs.user_id),  // v40.4 关键
      })
      if (result) {
        const line = `🐾 **${bs.name}**（${bs.emoji}）：造成 ${bs.damage_dealt} 伤害 | 承受 ${bs.damage_taken} 伤害 | 经验 +${result.expGain} | 积分 +${result.pointsGain}`
        petReport.push(result.levelUp ? `${line} | ⬆️ 升级到 Lv.${result.newLevel}！` : line)
        if (result.petLink?.unlockedSkill) {
          petReport.push(`🔓 **${bs.name}** 解锁新技能「${result.petLink.unlockedSkill.name}」${result.petLink.unlockedSkill.emoji}`)
        }
      }
    }
  }
  if (petReport.length > 0) {
    scores.feedback = scores.feedback + '\n\n## 🐾 宠物战报\n' + petReport.join('\n')
  }

  const now = Date.now()
  const resultId = uuidv4()

  db.prepare(`
    INSERT INTO pk_judge_results (id, room_id, scores, winner_id, feedback, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(resultId, req.params.roomId, JSON.stringify(scores), scores.winner, scores.feedback, now)

  db.prepare('UPDATE pk_rooms SET current_phase = ?, winner_id = ? WHERE id = ?')
    .run('finished', scores.winner, req.params.roomId)

  // 胜者 30 积分已由 settlePetBattle 统一发放（含胜负场次），此处无需重复加积分

  const io = req.app.get('io')
  if (io) {
    io.to(`pk-room-${req.params.roomId}`).emit('judge-result', {
      roomId: req.params.roomId, scores, winner: scores.winner, feedback: scores.feedback
    })
  }

  res.json({ scores, winner: scores.winner, feedback: scores.feedback })
})

// 快速匹配
pkRoomRoutes.post('/quick-match', (req, res) => {
  const db = getDB()
  const { userId, topic } = req.body

  // v40.7.1 修复：废弃等待房会「吸人」
  //   原实现 `ORDER BY created_at ASC` 且无新鲜度限制 → 优先挑最老的房，
  //   而最老的房往往房主早已离线（实测匹配进 8 天前房主已走的空房，对面永远不说话）。
  //   现改为：只取 TTL 内新建的等待房，且优先最新（更可能有人在场）；顺带回收过期残留房。
  const MATCH_TTL_MS = 15 * 60 * 1000
  const freshSince = Date.now() - MATCH_TTL_MS

  try {
    db.prepare(`
      UPDATE pk_rooms SET current_phase = 'finished'
      WHERE current_phase = 'waiting' AND is_public = 1 AND created_at < ?
    `).run(freshSince)
  } catch (e) { /* 回收失败不影响匹配 */ }

  // 查找等待中的公开房间（仅在新鲜窗口内）
  let room = db.prepare(`
    SELECT * FROM pk_rooms
    WHERE current_phase = 'waiting' AND is_public = 1 AND created_at > ?
      AND max_participants > (SELECT COUNT(*) FROM pk_participants WHERE room_id = pk_rooms.id)
    ORDER BY created_at DESC LIMIT 1
  `).get(freshSince)

  if (!room) {
    // 无可用房间，创建新房间
    const roomId = uuidv4().slice(0, 8).toUpperCase()
    const now = Date.now()
    const topics = [
      'AI能否拥有真正的意识', 'MBTI测试是否科学', '996工作制是否合理',
      '社交媒体让人更孤独还是更连接', '金钱能否买到幸福', '大学教育是否值得',
      '远程办公vs办公室办公', '素食主义是否更环保'
    ]

    db.prepare(`
      INSERT INTO pk_rooms (id, topic, current_phase, is_public, max_participants, creator_id, created_at)
      VALUES (?, ?, 'waiting', 1, 2, ?, ?)
    `).run(roomId, topic || topics[Math.floor(Math.random() * topics.length)], userId, now)

    room = db.prepare('SELECT * FROM pk_rooms WHERE id = ?').get(roomId)
  }

  // 加入房间
  const side = Math.random() > 0.5 ? 'pro' : 'con'
  const participantId = uuidv4()

  const existing = db.prepare('SELECT * FROM pk_participants WHERE room_id = ? AND user_id = ?').get(room.id, userId)
  if (existing) {
    return res.json({ room, message: '已在等待队列中' })
  }

  db.prepare(`
    INSERT INTO pk_participants (id, room_id, user_id, side, status, joined_at)
    VALUES (?, ?, ?, ?, 'joined', ?)
  `).run(participantId, room.id, userId, side, Date.now())

  const participants = db.prepare(`
    SELECT p.*, u.username, u.mbti_type, u.avatar
    FROM pk_participants p LEFT JOIN users u ON p.user_id = u.id WHERE p.room_id = ?
  `).all(room.id)

  const io = req.app.get('io')
  if (io) {
    io.to(`pk-room-${room.id}`).emit('participant-joined', participants)
  }

  res.json({ room, participants })
})

// ============================================================
// AI 裁判评分引擎
// 维度：逻辑性(30%) + 论据质量(25%) + 语言表达(20%) + 反驳能力(15%) + 礼仪风度(10%)
// ============================================================
function judgeDebate(room, participants, moves) {
  const perPlayer = {}

  participants.forEach(p => {
    perPlayer[p.user_id] = {
      userId: p.user_id,
      username: p.username,
      mbtiType: p.mbti_type,
      side: p.side,
      totalMoves: 0,
      totalChars: 0,
      logic: 0,
      evidence: 0,
      eloquence: 0,
      rebuttal: 0,
      etiquette: 0,
      score: 0,
    }
  })

  // 分析每次发言
  moves.forEach(m => {
    const p = perPlayer[m.user_id]
    if (!p) return
    p.totalMoves++
    p.totalChars += m.content.length

    const content = m.content.toLowerCase()

    // 逻辑性：因果/推理词汇
    const logicKeywords = ['因为', '所以', '因此', '如果', '那么', '首先', '其次', '最后', '结论', '逻辑', '推理', '必然', '导致', '原因', 'therefore', 'because', 'thus', 'hence', 'conclusion']
    logicKeywords.forEach(kw => { if (content.includes(kw)) p.logic += 2 })

    // 论据质量：引用/数据/案例
    const evidenceKeywords = ['根据', '数据', '研究表明', '例如', '举例', '案例', '统计', '调查', '实验', '证据', '事实', 'research', 'study', 'data', 'evidence', 'example', 'according to']
    evidenceKeywords.forEach(kw => { if (content.includes(kw)) p.evidence += 2.5 })

    // 语言表达：修辞/情感词/长度
    const eloquenceKeywords = ['然而', '但是', '不仅', '而且', '令人', '值得', '重要', '关键', '本质', '意义', '价值', 'indeed', 'important', 'significant', 'however', 'furthermore']
    eloquenceKeywords.forEach(kw => { if (content.includes(kw)) p.eloquence += 1.5 })
    p.eloquence += Math.min(10, m.content.length / 20)  // 长度奖励

    // 反驳能力：回应对方观点
    const rebuttalKeywords = ['不对', '错误', '反驳', '否认', '未必', '并非', '相反', '但是', '然而', '不同意', 'wrong', 'not true', 'however', 'but', 'disagree', 'refute', 'objection']
    rebuttalKeywords.forEach(kw => { if (content.includes(kw)) p.rebuttal += 3 })

    // 礼仪风度：礼貌用语 / 攻击性语言扣除
    const politeKeywords = ['谢谢', '感谢', '尊重', '理解', '认可', '赞同', '同意', 'agree', 'thanks', 'appreciate', 'respect']
    politeKeywords.forEach(kw => { if (content.includes(kw)) p.etiquette += 2 })
    const rudeKeywords = ['傻', '蠢', '弱智', '白痴', '垃圾', 'stupid', 'idiot', 'dumb', 'trash']
    rudeKeywords.forEach(kw => { if (content.includes(kw)) p.etiquette -= 5 })
  })

  // 归一化并加权计算总分
  const players = Object.values(perPlayer)
  const maxLogic = Math.max(1, ...players.map(p => p.logic))
  const maxEvidence = Math.max(1, ...players.map(p => p.evidence))
  const maxEloquence = Math.max(1, ...players.map(p => p.eloquence))
  const maxRebuttal = Math.max(1, ...players.map(p => p.rebuttal))
  const maxEtiquette = Math.max(1, ...players.map(p => p.etiquette))

  players.forEach(p => {
    p.logic = Math.min(100, (p.logic / maxLogic) * 100)
    p.evidence = Math.min(100, (p.evidence / maxEvidence) * 100)
    p.eloquence = Math.min(100, (p.eloquence / maxEloquence) * 100)
    p.rebuttal = Math.min(100, (p.rebuttal / maxRebuttal) * 100)
    p.etiquette = Math.min(100, Math.max(0, (p.etiquette / maxEtiquette) * 50 + 50))

    p.score = Math.round(
      p.logic * 0.30 +
      p.evidence * 0.25 +
      p.eloquence * 0.20 +
      p.rebuttal * 0.15 +
      p.etiquette * 0.10
    )
  })

  players.sort((a, b) => b.score - a.score)
  const winner = players[0]

  // 生成裁判反馈
  const feedbackLines = [
    `🏆 辩论结束！获胜方：**${winner.username}**（${winner.mbtiType || '未知'}）— 综合得分 ${winner.score} 分`,
    '',
    '## 📊 评分明细',
    ...players.map(p => {
      const medals = players.indexOf(p) === 0 ? '🥇' : players.indexOf(p) === 1 ? '🥈' : '🥉'
      return `${medals} **${p.username}**(${p.side === 'pro' ? '正方' : '反方'})：[总分 ${p.score}] 逻辑 ${Math.round(p.logic)} | 论据 ${Math.round(p.evidence)} | 表达 ${Math.round(p.eloquence)} | 反驳 ${Math.round(p.rebuttal)} | 风度 ${Math.round(p.etiquette)}`
    }),
    '',
    '## 💡 裁判点评',
    `• 逻辑性：${winner.username}的论证链条更加严密，因果关系清晰`,
    `• 论据支撑：${players.length > 1 ? '双方' : ''}均有一定的事实依据，${winner.username}的例证更加具体`,
    `• 反驳能力：${winner.username}在回应对手观点时表现更为出色`,
    '',
    `🎁 胜者获得 **30积分**，可用于宠物商城！`
  ]

  return {
    players,
    winner: winner.userId,
    feedback: feedbackLines.join('\n'),
    winnerName: winner.username,
    results: players.map(p => ({
      userId: p.userId,
      username: p.username,
      side: p.side,
      scores: { logic: Math.round(p.logic), evidence: Math.round(p.evidence), eloquence: Math.round(p.eloquence), rebuttal: Math.round(p.rebuttal), etiquette: Math.round(p.etiquette) },
      total: p.score,
    }))
  }
}

// v40：获取房间战斗快照（断线重连时恢复擂台 HP）
pkRoomRoutes.get('/:roomId/battle', (req, res) => {
  const db = getDB()
  const room = db.prepare('SELECT id FROM pk_rooms WHERE id = ?').get(req.params.roomId)
  if (!room) return res.status(404).json({ error: '房间不存在' })
  res.json({ battleStates: getBattleStates(db, req.params.roomId) })
})

// 获取用户对战历史
pkRoomRoutes.get('/history/:userId', (req, res) => {
  const db = getDB()
  const history = db.prepare(`
    SELECT r.*, jr.scores, jr.winner_id, jr.feedback,
      (SELECT COUNT(*) FROM pk_moves WHERE room_id = r.id) as total_moves
    FROM pk_rooms r
    JOIN pk_participants p ON p.room_id = r.id AND p.user_id = ?
    LEFT JOIN pk_judge_results jr ON jr.room_id = r.id
    WHERE r.current_phase = 'finished'
    ORDER BY r.created_at DESC
    LIMIT 20
  `).all(req.params.userId)

  res.json(history)
})

// ============================================================
// v40.8 挂载：把本模块的 addPKMove 注入 pk-auto-mode，
// 让「AI 自动发言」与「真人发言」走完全相同的链路
// （new-move 广播 + 服务器权威宠物结算 + 完整字段），避免两套实现漂移。
// ============================================================
registerMoveWriter((app, roomId, userId, content) => {
  const db = getDB()
  const room = db.prepare('SELECT * FROM pk_rooms WHERE id = ?').get(roomId)
  if (!room) return null
  const r = addPKMove(app, db, room, userId, content, 'speech')
  return r && r.ok ? r.move : null
})
