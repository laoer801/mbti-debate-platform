/**
 * v40.8.5 每日 MBTI 思辩签入口（纯增量独立组件）
 * 用法：在 HallPage 操作行加一行 <DailyCardButton /> 即可，不改任何既有 props/状态。
 * 抽签/图鉴走后端 /api/fun/cards（服务端权威、每日一抽幂等）。
 */
import { useState } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { Sparkles, X, BookOpen, RotateCcw } from 'lucide-react'
import { useAuth } from '../hooks/useAuth'
import { API_BASE } from '../config'

interface Card {
  id: string
  name: string
  fortune: string
  challenge: string
  owned?: boolean
  copies?: number
  firstDay?: string | null
}
interface DrawResult {
  day: string
  card: Card
  collected: number
  total: number
  replayed: boolean
  title: { name: string } | null
}
interface Collection {
  collected: number
  total: number
  title: { name: string } | null
  cards: Card[]
}

function authHeader(token: string | null) {
  return token ? { Authorization: `Bearer ${token}` } : {}
}

export function DailyCardButton() {
  const { token, isLoggedIn } = useAuth()
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [draw, setDraw] = useState<DrawResult | null>(null)
  const [collection, setCollection] = useState<Collection | null>(null)
  const [view, setView] = useState<'draw' | 'book'>('draw')
  const [error, setError] = useState('')


  const doDraw = async () => {
    if (!isLoggedIn) { setError('请先登录后再抽取今日思辩签'); return }
    setLoading(true); setError(''); setView('draw')
    try {
      const res = await fetch(`${API_BASE}/api/fun/cards/draw`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeader(token) },
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || '抽签失败')
      setDraw(data)
    } catch (e: any) {
      setError(e.message || '抽签失败，请稍后再试')
    } finally { setLoading(false) }
  }

  const loadBook = async () => {
    if (!isLoggedIn) { setError('请先登录'); return }
    setLoading(true); setError(''); setView('book')
    try {
      const res = await fetch(`${API_BASE}/api/fun/cards/collection`, { headers: authHeader(token) })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || '读取图鉴失败')
      setCollection(data)
    } catch (e: any) {
      setError(e.message || '读取图鉴失败')
    } finally { setLoading(false) }
  }

  return (
    <>
      <button
        onClick={() => { setOpen(true); doDraw() }}
        className="fui-btn"
        aria-label="今日思辩签"
        title="每日抽一张 MBTI 思辩签，集齐 16 张解锁称号"
      >
        <Sparkles size={13} /> 今日签
      </button>

      <AnimatePresence>
        {open && (
          <motion.div
            className="ds-card-overlay"
            initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
            onClick={() => setOpen(false)}
          >
            <motion.div
              className="ds-card-panel"
              initial={{ opacity: 0, y: 24, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 16, scale: 0.97 }}
              transition={{ type: 'spring', stiffness: 320, damping: 26 }}
              onClick={e => e.stopPropagation()}
              role="dialog" aria-label="今日思辩签"
            >
              <div className="ds-card-head">
                <span className="fui-tag" style={{ letterSpacing: '0.2em' }}>DAILY ORACLE · 每日思辩签</span>
                <button onClick={() => setOpen(false)} aria-label="关闭" className="ds-card-close"><X size={16} /></button>
              </div>

              <div className="ds-card-tabs">
                <button className={view === 'draw' ? 'active' : ''} onClick={doDraw}>🎴 抽签</button>
                <button className={view === 'book' ? 'active' : ''} onClick={loadBook}>📖 图鉴 {draw ? `${draw.collected}/${draw.total}` : ''}</button>
              </div>

              {loading && <div className="ds-card-state">正在连接星图…</div>}
              {error && <div className="ds-card-state ds-card-error">{error}</div>}

              {!loading && view === 'draw' && draw && (
                <motion.div className="ds-card-face" key={draw.day + draw.card.id}
                  initial={{ rotateY: -90, opacity: 0 }} animate={{ rotateY: 0, opacity: 1 }} transition={{ duration: 0.5 }}>
                  <div className="ds-card-type">{draw.card.id}</div>
                  <div className="ds-card-name">{draw.card.name}</div>
                  <div className="ds-card-fortune">「{draw.card.fortune}」</div>
                  <div className="ds-card-challenge">
                    <b>今日辩题挑战</b><br />{draw.card.challenge}
                  </div>
                  <div className="ds-card-foot">
                    {draw.replayed ? '今日已抽，这是你的签' : '✨ 新签已收入图鉴'} · 已收集 {draw.collected}/{draw.total}
                  </div>
                  {draw.title && <div className="ds-card-title">🏅 称号解锁：{draw.title.name}</div>}
                </motion.div>
              )}

              {!loading && view === 'book' && collection && (
                <div className="ds-card-book">
                  <div className="ds-card-progress">收集进度 {collection.collected}/{collection.total}{collection.title ? ` · 🏅${collection.title.name}` : ''}</div>
                  <div className="ds-card-grid">
                    {collection.cards.map(c => (
                      <div key={c.id} className={`ds-card-mini ${c.owned ? 'owned' : ''}`} title={c.owned ? `${c.name} ×${c.copies}` : '未收集'}>
                        <b>{c.owned ? c.id : '???'}</b>
                        <span>{c.owned ? c.name : '未解锁'}</span>
                      </div>
                    ))}
                  </div>
                  <button className="ds-card-back" onClick={doDraw}><RotateCcw size={12} /> 返回抽签</button>
                </div>
              )}
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  )
}
