// 安全收口同步脚本（受 git 跟踪，可跨电脑复现）
// 背景：server/secret.js 与 electron-app/ 均被 .gitignore 忽略，旧版打包源
// electron-app/server/secret.js 仍是弱密钥，重新打包会覆盖已修复版。
// 本脚本把「无真实密钥的安全实现」自包含写入所有运行/打包位置。
// 用法：node scripts/sync-electron-secret.cjs （建议在 electron-app 打包前执行）
const fs = require('node:fs')
const path = require('node:path')

const IMPL = "// JWT 密钥（auth.js / admin.js / index.js / 内嵌桌面后端共享）\n//\n// v40.7 安全修复（GPT 方案 + Gemini 交叉意见 + 桌面实际启动约束）：\n//   - 移除硬编码弱密钥。旧版 `|| 'mbti-debate-platform-secret-2024'` 使任何人都能伪造 admin token。\n//   - 采用「白名单放行」而非「黑名单拦截」：桌面 fork 后端未设置 NODE_ENV，\n//     只在 NODE_ENV=production 强制会让桌面版静默降级为临时密钥（重启全员掉线）。\n//   - 桌面版由 main.js 注入 MBTI_DATA_DIR：把随机密钥持久化到该目录，\n//     每个安装实例独立、重启稳定，不再依赖任何硬编码默认值。\n//   - 纯服务器生产环境（无 MBTI_DATA_DIR、非开发/测试）缺配置则拒绝启动。\n//   - 显式配置的密钥必须 ≥32 字符且非已知占位值，防止误填 \"1\"/\"changeme\" 上线。\nimport { randomBytes } from 'crypto'\nimport { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs'\nimport { join } from 'path'\n\nconst WEAK_SECRETS = new Set([\n  'secret', 'changeme', 'change_me', 'password', '123456', 'test', 'dev',\n  'mbti-debate-platform-secret-2024', 'your-secret-key', 'jwt_secret',\n])\n\nfunction assertStrong(secret) {\n  if (secret.length < 32 || WEAK_SECRETS.has(secret.toLowerCase())) {\n    throw new Error(\n      '[security] JWT_SECRET 太弱或为已知占位值（需 ≥32 字符且非 changeme/secret 等）。请设置高强度随机密钥。'\n    )\n  }\n  return secret\n}\n\nfunction resolveJwtSecret() {\n  const configured = (process.env.JWT_SECRET || '').trim()\n  if (configured) return assertStrong(configured)\n\n  const isDev = process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test'\n  const dataDir = (process.env.MBTI_DATA_DIR || '').trim()\n\n  // 桌面打包：从用户数据目录读取/生成持久化密钥（实例独立、重启稳定）\n  if (dataDir) {\n    try {\n      if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true })\n      const keyFile = join(dataDir, 'jwt.secret')\n      if (existsSync(keyFile)) {\n        const persisted = readFileSync(keyFile, 'utf8').trim()\n        if (persisted.length >= 32) return persisted\n      }\n      const fresh = randomBytes(48).toString('hex')\n      writeFileSync(keyFile, fresh, { mode: 0o600 })\n      console.warn('[security] 已为桌面实例生成持久化 JWT 密钥（位于用户数据目录/jwt.secret）')\n      return fresh\n    } catch (e) {\n      throw new Error('[security] 无法在 MBTI_DATA_DIR 持久化 JWT 密钥，拒绝以弱密钥运行：' + e.message)\n    }\n  }\n\n  // 开发 / 测试：随机临时密钥（重启失效可接受）\n  if (isDev) {\n    const tmp = randomBytes(32).toString('hex')\n    console.warn('[security] 开发/测试环境未配置 JWT_SECRET，使用随机临时密钥（重启后旧 token 失效）:', tmp.slice(0, 8) + '…')\n    return tmp\n  }\n\n  // 纯生产服务器：缺配置则拒绝启动（fail-closed）\n  throw new Error(\n    '[security] 缺少 JWT_SECRET，服务拒绝启动。请在环境变量配置 ≥32 字符的高强度随机密钥。'\n  )\n}\n\nexport const JWT_SECRET = resolveJwtSecret()\n"
const root = path.resolve(__dirname, '..')
const targets = [
  path.join(root, 'server', 'secret.js'),
  path.join(root, 'electron-app', 'server', 'secret.js'),
  path.join(root, 'electron-app', 'dist-v40.6', 'win-unpacked', 'resources', 'server', 'secret.js'),
]
let updated = 0
for (const target of targets) {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const before = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : ''
  if (before !== IMPL) {
    fs.writeFileSync(target, IMPL, 'utf8')
    updated++
    console.log('[sync] updated:', path.relative(root, target))
  } else {
    console.log('[sync] already ok:', path.relative(root, target))
  }
}
console.log('[sync] done, ' + updated + ' file(s) updated')
