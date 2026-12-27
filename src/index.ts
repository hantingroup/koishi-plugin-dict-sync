import type { Context, Session } from 'koishi'
import { h, Schema } from 'koishi'
import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

export const name = 'dict-sync'
export const inject = ['http']

export interface Config {
  dgdataDir: string
  lvoryDir: string
  sevenZip: string
  passwordPrefix: string
  syncBots: Record<string, string>
}

export const Config: Schema<Config> = Schema.object({
  dgdataDir: Schema.string().default('data/dicts/dgdata').description('hantingroup/dgdata 仓库的本地目录（blobless 部分克隆，相对 season 根目录或绝对路径）'),
  lvoryDir: Schema.string().default('data/dicts/lvorydict').description('hantingroup/lvorydict 仓库的本地目录（blobless 部分克隆，相对 season 根目录或绝对路径）'),
  sevenZip: Schema.string().default('7z').description('7-Zip 可执行文件（解压加密的 .dgdata 用）'),
  passwordPrefix: Schema.string().default('dgdatajqrcd').description('豆鸽词典 .dgdata 压缩包密码的前缀（完整密码为前缀 + 文件名里的 6 位日期）'),
  // 只接受这些账号发的同步文件：userId -> 显示名（两个 bot + 我自己的测试账号）
  // 注意 raw author.bot 对这些账号是 false；群不限，按账号识别
  syncBots: Schema.dict(Schema.string()).default({
    'D9E9D275A7F48ED7CEAB3F5EBECD237E': '豆鸽',
    '53000C667618230691FE4D0E56879509': 'Lvory',
    '5181CB1CB2509071204CBDF78A55C5EF': '一块蒙脱石',
  }).description('只接受这些账号发来的同步文件：userId -> 显示名'),
})

const DGDATA_RE = /^豆鸽词典(\d{6})\.dgdata$/
const LVORY_RE = /^自定义(\d+)\.txt$/
const LVORY_FILENAME = '自定义.txt'

const execFileAsync = promisify(execFile)

export function apply(ctx: Context, config: Config) {
  const logger = ctx.logger(name)

  function resolveDir(dir: string) {
    return path.isAbsolute(dir) ? dir : path.resolve(ctx.baseDir, dir)
  }

  function git(cwd: string, ...args: string[]) {
    return execFileAsync('git', args, { cwd, maxBuffer: 16 * 1024 * 1024 })
  }

  // 同一仓库的 git 操作串行执行，避免并发同步互相踩踏（index.lock / 暂存区覆盖）
  const locks = new Map<string, Promise<void>>()
  function serialize<T>(key: string, task: () => Promise<T>): Promise<T> {
    const prev = locks.get(key) ?? Promise.resolve()
    const run = prev.then(task, task)
    const tail = run.then(() => {}, () => {})
    locks.set(key, tail)
    tail.then(() => {
      if (locks.get(key) === tail)
        locks.delete(key)
    })
    return run
  }

  async function download(url: string) {
    const res = await ctx.http.file(url)
    return Buffer.from(res.data)
  }

  // 网络操作重试（代理偶尔抽风）
  async function retry<T>(what: string, fn: () => Promise<T>, times = 3): Promise<T> {
    let last: unknown
    for (let i = 1; i <= times; i++) {
      try {
        return await fn()
      }
      catch (e) {
        last = e
        logger.warn('%s 失败（第 %d/%d 次）：%s', what, i, times, e)
        if (i < times)
          await new Promise(r => setTimeout(r, 2000 * i))
      }
    }
    throw last
  }

  // 同步到远端最新（只拉 commit/tree，不拉 blob），并把索引重置到 HEAD 的树
  async function prepareRepo(dir: string) {
    const { stdout } = await git(dir, 'rev-parse', '--abbrev-ref', 'HEAD')
    const branch = stdout.trim()
    await retry('git fetch', () => git(dir, 'fetch', '-q', '--depth', '1', 'origin', branch))
    await git(dir, 'reset', '--soft', 'FETCH_HEAD')
    await git(dir, 'read-tree', 'HEAD')
    return branch
  }

  // 提交并推送；索引与 HEAD 无差异时跳过，返回新提交的短哈希（无变化时为 undefined）
  async function commitAndPush(dir: string, branch: string, message: string) {
    try {
      await git(dir, 'diff', '--cached', '--quiet')
    }
    catch (e: any) {
      if (e?.code !== 1)
        throw e
      await git(dir, 'commit', '-q', '-m', message)
      await retry('git push', () => git(dir, 'push', '-q', 'origin', branch))
      logger.info('已提交并推送：%s', message)
      const { stdout } = await git(dir, 'rev-parse', '--short', 'HEAD')
      return stdout.trim()
    }
    logger.info('无变化，跳过提交：%s', message)
    return
  }

  async function repoLink(dir: string) {
    const { stdout } = await git(dir, 'remote', 'get-url', 'origin')
    return stdout.trim().replace(/\.git$/, '').replace(/^git@([^:]+):/, 'https://$1/')
  }

  // 解析 CSV 记录（支持引号内的逗号和换行）
  function parseCsv(text: string) {
    const records: string[][] = []
    let fields: string[] = []
    let field = ''
    let quoted = false
    const pushRecord = () => {
      fields.push(field)
      if (fields.some(f => f !== ''))
        records.push(fields)
      fields = []
      field = ''
    }
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]
      if (quoted) {
        if (ch === '"') {
          if (text[i + 1] === '"') {
            field += '"'
            i++
          }
          else {
            quoted = false
          }
        }
        else {
          field += ch
        }
        continue
      }
      if (ch === '\uFEFF' && !fields.length && !field)
        continue
      if (ch === '"' && !field) {
        quoted = true
      }
      else if (ch === ',') {
        fields.push(field)
        field = ''
      }
      else if (ch === '\r') {
        continue
      }
      else if (ch === '\n') {
        pushRecord()
      }
      else {
        field += ch
      }
    }
    if (field !== '' || fields.length)
      pushRecord()
    return records
  }

  // 按 biaotou 宽度补齐行（缺列补空、尾部空列忽略），与 ddbot 的读写语义一致
  function normalizeRow(fields: string[], width?: number) {
    const row = fields.slice()
    while (row.length && row[row.length - 1] === '')
      row.pop()
    if (width !== undefined) {
      while (row.length < width)
        row.push('')
    }
    return row
  }

  function sameRow(a: string[], b: string[]) {
    const length = Math.max(a.length, b.length)
    for (let i = 0; i < length; i++) {
      if ((a[i] ?? '') !== (b[i] ?? ''))
        return false
    }
    return true
  }

  // 只有"空属性被填上值"（旧值为空、新值非空）的改动才算补全，返回补上的属性个数（不算补全返回 0）
  function completionAttrs(prev: string[], next: string[]) {
    const length = Math.max(prev.length, next.length)
    let count = 0
    for (let i = 0; i < length; i++) {
      const a = prev[i] ?? ''
      const b = next[i] ?? ''
      if (a === b)
        continue
      if (a !== '' || b === '')
        return 0
      count++
    }
    return count
  }

  function csvDiff(oldText: string, newText: string, width?: number) {
    const index = (text: string) => {
      const map = new Map<string, string[]>()
      for (const row of parseCsv(text)) {
        const normalized = normalizeRow(row, width)
        map.set(normalized[0] ?? '', normalized)
      }
      return map
    }
    const prev = index(oldText)
    const next = index(newText)
    let added = 0
    let removed = 0
    let modified = 0
    let completed = 0
    let completedAttrs = 0
    for (const [key, row] of next) {
      if (!prev.has(key)) {
        added++
      }
      else {
        const old = prev.get(key)!
        if (!sameRow(old, row)) {
          const attrs = completionAttrs(old, row)
          if (attrs) {
            completed++
            completedAttrs += attrs
          }
          else {
            modified++
          }
        }
      }
    }
    for (const key of prev.keys()) {
      if (!next.has(key))
        removed++
    }
    return { added, removed, modified, completed, completedAttrs }
  }

  async function csvWidth(dir: string, file: string) {
    const configFile = file.replace(/\.csv$/i, '.config.json')
    const texts = [
      await fs.readFile(path.join(dir, configFile), 'utf8').catch(() => ''),
      await git(dir, 'show', `HEAD:${configFile}`).then(r => r.stdout, () => ''),
    ]
    for (const text of texts) {
      if (!text)
        continue
      try {
        const biaotou = JSON.parse(text)?.biaotou
        if (Array.isArray(biaotou))
          return biaotou.length
      }
      catch {}
    }
  }

  // 按主键（第一列）对比暂存区与 HEAD，生成 dgdata 的可读 diff
  async function diffDgdata(dir: string) {
    const { stdout } = await git(dir, '-c', 'core.quotepath=false', 'diff', '--cached', '--name-status', '--no-renames')
    const entries = stdout.split(/\r?\n/).filter(Boolean).map((line) => {
      const [status, ...paths] = line.split('\t')
      return { status: status[0], file: paths.join('\t') }
    })
    const lines: string[] = []
    for (const { status, file } of entries) {
      const name = file.replace(/\.csv$/i, '')
      if (!/\.csv$/i.test(file)) {
        lines.push(`  ${name}：${status === 'A' ? '新增' : status === 'D' ? '删除' : '修改'}`)
        continue
      }
      const oldText = status === 'A' ? '' : await git(dir, 'show', `HEAD:${file}`).then(r => r.stdout, () => '')
      const newText = status === 'D' ? '' : await fs.readFile(path.join(dir, file), 'utf8')
      const width = await csvWidth(dir, file)
      const { added, removed, modified, completed, completedAttrs } = csvDiff(oldText, newText, width)
      const parts: string[] = []
      if (modified) parts.push(`修改 ${modified} 条`)
      if (completed) parts.push(`补全 ${completed} 条，共 ${completedAttrs} 个属性`)
      if (added) parts.push(`新增 ${added} 条`)
      if (removed) parts.push(`删除 ${removed} 条`)
      if (parts.length)
        lines.push(`  ${name}：${parts.join('，')}`)
    }
    const shown = lines.slice(0, 10)
    if (lines.length > 10)
      shown.push(`  …等 ${lines.length} 个文件`)
    return shown.join('\n')
  }

  // 豆鸽词典同步包：解密解压 → 用包里的 dict/* 和 dictalist.txt 替换 dgdata 仓库根目录的词典文件
  async function updateDdbot(digits: string, url: string) {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dict-sync-'))
    try {
      const archive = path.join(tmp, 'sync.dgdata')
      await fs.writeFile(archive, await retry('下载同步包', () => download(url)))
      const out = path.join(tmp, 'out')
      await execFileAsync(config.sevenZip, [
        'x', '-y', `-p${config.passwordPrefix}${digits}`, `-o${out}`, archive,
      ], { timeout: 5 * 60_000 })
      const dictDir = path.join(out, 'dict')
      const files = (await fs.readdir(dictDir, { withFileTypes: true }))
        .filter(d => d.isFile() && /\.(csv|config\.json)$/i.test(d.name))
        .map(d => d.name)
      if (!files.some(n => n.toLowerCase().endsWith('.csv')))
        throw new Error('同步包里没有 dict/*.csv')

      const dest = resolveDir(config.dgdataDir)
      return await serialize(dest, async () => {
        const branch = await prepareRepo(dest)
        // 根目录下的词典文件（*.csv / *.config.json / dictalist.txt）整体替换；.gitignore 等其它文件保留
        const { stdout: tracked } = await git(dest, 'ls-files')
        const old = tracked.split(/\r?\n/).filter(n =>
          n && !n.includes('/') && (/\.(csv|config\.json)$/i.test(n) || n === 'dictalist.txt'))
        if (old.length)
          await git(dest, 'rm', '--cached', '-q', '--ignore-unmatch', '--', ...old)
        for (const n of old)
          await fs.rm(path.join(dest, n), { force: true })

        const newNames: string[] = []
        for (const n of files) {
          await fs.copyFile(path.join(dictDir, n), path.join(dest, n))
          newNames.push(n)
        }
        const listFile = path.join(out, 'dictalist.txt')
        if (await fs.stat(listFile).then(s => s.isFile(), () => false)) {
          await fs.copyFile(listFile, path.join(dest, 'dictalist.txt'))
          newNames.push('dictalist.txt')
        }
        await git(dest, 'add', '--', ...newNames)
        logger.info('已更新 dgdata：%d 个文件', newNames.length)

        const date = `20${digits.slice(0, 2)}-${digits.slice(2, 4)}-${digits.slice(4, 6)}`
        const diff = await diffDgdata(dest)
        const hash = await commitAndPush(dest, branch, `Sync ${date}`)
        const link = await repoLink(dest)
        if (!hash)
          return `dgdata 无变化，跳过提交（Sync ${date}）\n${link}`
        return `已同步 dgdata：${newNames.length} 个文件（Sync ${date}）${diff ? `\n${diff}` : ''}\n${link}/commit/${hash}`
      })
    }
    finally {
      await fs.rm(tmp, { recursive: true, force: true })
    }
  }

  // 从 自定义<数字>.txt 的数字推导同步日期：YYYYMMDD / YYMMDD / MMDD；MMDD 跨年补发时退一年；无法解析时退回今天
  function lvoryDate(digits: string) {
    const now = new Date()
    let year = now.getFullYear()
    let month = 0
    let day = 0
    if (digits.length >= 8) {
      year = Number(digits.slice(0, 4))
      month = Number(digits.slice(4, 6))
      day = Number(digits.slice(6, 8))
    }
    else if (digits.length === 6) {
      year = 2000 + Number(digits.slice(0, 2))
      month = Number(digits.slice(2, 4))
      day = Number(digits.slice(4, 6))
    }
    else if (digits.length === 4) {
      month = Number(digits.slice(0, 2))
      day = Number(digits.slice(2, 4))
    }
    const valid = (y: number) => {
      const d = new Date(y, month - 1, day)
      return d.getFullYear() === y && d.getMonth() === month - 1 && d.getDate() === day
    }
    if (valid(year)) {
      if (digits.length === 4 && new Date(year, month - 1, day).getTime() > now.getTime() + 24 * 3600 * 1000 && valid(year - 1))
        year -= 1
      return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
    }
    logger.warn('无法从 自定义%s.txt 推导日期，改用今天', digits)
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  }

  function parseLvory(text: string) {
    const dicts = new Map<string, string[]>()
    for (const line of text.split(/\r?\n/)) {
      if (!line)
        continue
      const [name, ...words] = line.split(' ')
      dicts.set(name, words.filter(Boolean))
    }
    return dicts
  }

  // 按字典名对比新旧 自定义.txt：每行一个字典，词按空格拆开
  function diffLvory(oldText: string, newText: string) {
    const prev = parseLvory(oldText)
    const next = parseLvory(newText)
    const detail: string[] = []
    let addedTotal = 0
    let removedTotal = 0
    for (const [name, words] of next) {
      const oldWords = prev.get(name)
      if (oldWords === undefined) {
        addedTotal += words.length
        detail.push(`  新增 ${name} +${words.length} 词`)
        continue
      }
      const prevSet = new Set(oldWords)
      const nextSet = new Set(words)
      const added = words.filter(w => !prevSet.has(w))
      const removed = oldWords.filter(w => !nextSet.has(w))
      if (!added.length && !removed.length)
        continue
      addedTotal += added.length
      removedTotal += removed.length
      const parts: string[] = []
      if (added.length) parts.push(`+${added.length}`)
      if (removed.length) parts.push(`-${removed.length}`)
      detail.push(`  修改 ${name} ${parts.join(' ')} 词`)
    }
    for (const [name, words] of prev) {
      if (next.has(name))
        continue
      removedTotal += words.length
      detail.push(`  删除 ${name} -${words.length} 词`)
    }
    if (!detail.length)
      return ''
    const lines = [
      `  变化 ${detail.length} 个字典（+${addedTotal} -${removedTotal} 词）`,
      ...detail.slice(0, 20),
    ]
    if (detail.length > 20)
      lines.push(`  …等 ${detail.length} 个字典`)
    return lines.join('\n')
  }

  // Lvory 同步文件：覆盖 lvorydict 仓库的 自定义.txt（去掉可能带上的 UTF-8 BOM）
  async function updateLvory(digits: string, url: string) {
    const raw = await retry('下载同步文件', () => download(url))
    const data = raw.length >= 3 && raw[0] === 0xEF && raw[1] === 0xBB && raw[2] === 0xBF
      ? raw.subarray(3)
      : raw
    const dest = resolveDir(config.lvoryDir)
    return await serialize(dest, async () => {
      const branch = await prepareRepo(dest)
      const oldText = await git(dest, 'show', `HEAD:${LVORY_FILENAME}`).then(r => r.stdout, () => '')
      await fs.writeFile(path.join(dest, LVORY_FILENAME), data)
      await git(dest, 'add', '--', LVORY_FILENAME)
      logger.info('已更新 lvorydict/自定义.txt：%d 字节', data.length)
      const date = lvoryDate(digits)
      const hash = await commitAndPush(dest, branch, `Sync ${date}`)
      const link = await repoLink(dest)
      if (!hash)
        return `lvorydict 无变化，跳过提交（Sync ${date}）\n${link}`
      const diff = diffLvory(oldText, data.toString('utf8'))
      return `已同步 lvorydict/自定义.txt：${data.length} 字节（Sync ${date}）${diff ? `\n${diff}` : ''}\n${link}/commit/${hash}`
    })
  }

  async function reply(session: Session, content: string) {
    const quote = session.messageId ? h.quote(session.messageId) : ''
    try {
      await session.send(quote + content)
    }
    catch (e) {
      logger.warn('回复消息失败：%s', e)
    }
  }

  ctx.on('message', async (session: Session) => {
    const botName = config.syncBots[session.userId]
    if (!botName)
      return
    const files = session.elements?.filter(el => el.type === 'file') ?? []
    if (!files.length)
      return
    logger.info('收到 %s 的文件消息（群 %s）', botName, session.guildId)
    for (const el of files) {
      const filename: string = el.attrs?.filename || el.attrs?.name || ''
      const url: string = el.attrs?.src || el.attrs?.url || ''
      if (!url)
        continue
      try {
        const dg = DGDATA_RE.exec(filename)
        if (dg) {
          logger.info('收到豆鸽词典同步包 %s', filename)
          await reply(session, await updateDdbot(dg[1], url))
          continue
        }
        const lv = LVORY_RE.exec(filename)
        if (lv) {
          logger.info('收到 Lvory 同步文件 %s', filename)
          await reply(session, await updateLvory(lv[1], url))
        }
      }
      catch (e) {
        logger.error('处理同步文件 %s 失败：%s', filename, e)
        await reply(session, `处理同步文件 ${filename} 失败：${e instanceof Error ? e.message : e}`)
      }
    }
  })
}
