import vm from 'node:vm'
import { describe, expect, it } from 'vitest'
import ST_CORE_SOURCE from './compat/stCore.js?raw'

type IdbRequest = {
  result?: unknown
  error?: unknown
  onsuccess: (() => void) | null
  onerror: (() => void) | null
  onupgradeneeded?: (() => void) | null
}

type IdbStore = {
  get: (key: string) => IdbRequest
  put: (value: unknown, key?: string) => IdbRequest
}

type IdbTx = {
  objectStore: (name: string) => IdbStore
  oncomplete: (() => void) | null
  onabort: (() => void) | null
  onerror: (() => void) | null
  error?: unknown
}

type IdbDb = {
  createObjectStore: (name: string) => unknown
  transaction: (name: string, mode?: string) => IdbTx
}

type IdbFactory = {
  open: (name: string, version?: number) => IdbRequest
}

const loadCore = () => {
  const sandbox: Record<string, unknown> = {
    setTimeout: (fn: () => void) => setTimeout(fn, 0),
  }
  const context = vm.createContext(sandbox)
  vm.runInContext(ST_CORE_SOURCE, context)
  return sandbox.__FLYAI_ST_CORE__ as {
    installIndexedDbShim: (
      win: unknown,
      options?: {
        load?: () => unknown
        save?: (data: unknown) => void
      }
    ) => boolean
    messageData: (raw: Record<string, unknown>) => Record<string, unknown>
    chatMessage: (
      raw: Record<string, unknown>,
      index: number,
      opts?: Record<string, unknown>,
      includeSwipes?: boolean
    ) => Record<string, unknown>
    getChatMessages: (
      chat: Array<Record<string, unknown>>,
      range: unknown,
      options?: Record<string, unknown>,
      opts?: Record<string, unknown>
    ) => Array<Record<string, unknown>>
    parseMvuMessage: (
      message: unknown,
      oldData: unknown,
      validate?: (value: Record<string, unknown>) => Record<string, unknown>
    ) => Record<string, unknown>
    toMvuData: (value: unknown) => Record<string, unknown>
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('installIndexedDbShim', () => {
  it('没有 indexedDB 时不安装', () => {
    const ST = loadCore()
    expect(ST.installIndexedDbShim({})).toBe(false)
  })

  it('提供 open/createObjectStore/transaction/get/put 子集', async () => {
    const ST = loadCore()
    const win: Record<string, unknown> = {
      indexedDB: {},
      setTimeout: (fn: () => void) => setTimeout(fn, 0),
    }
    expect(ST.installIndexedDbShim(win)).toBe(true)
    const factory = win.indexedDB as IdbFactory

    const opened = new Promise<IdbDb>((resolve, reject) => {
      const request = factory.open('journals', 1)
      request.onupgradeneeded = () => {
        ;(request.result as IdbDb).createObjectStore('journals')
      }
      request.onsuccess = () => resolve(request.result as IdbDb)
      request.onerror = () => reject(request.error)
    })
    const db = await opened

    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('journals', 'readwrite')
      tx.objectStore('journals').put({ ops: [1] }, 'room')
      tx.oncomplete = () => resolve()
      tx.onabort = tx.onerror = () => reject(tx.error)
    })

    const stored = await new Promise<unknown>((resolve, reject) => {
      const tx = db.transaction('journals', 'readonly')
      const request = tx.objectStore('journals').get('room')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    expect(stored).toEqual({ ops: [1] })
  })

  it('提供 load/save 时把 IndexedDB 内容交宿主持久化', async () => {
    const ST = loadCore()
    const saved: unknown[] = []
    const win: Record<string, unknown> = {
      indexedDB: {},
      setTimeout: (fn: () => void) => setTimeout(fn, 0),
    }
    expect(
      ST.installIndexedDbShim(win, {
        load: () => ({
          journals: {
            name: 'journals',
            version: 1,
            stores: { ops: { room: { value: 1 } } },
            onversionchange: null,
          },
        }),
        save: (data) => saved.push(data),
      })
    ).toBe(true)
    const db = await new Promise<IdbDb>((resolve, reject) => {
      const request = (win.indexedDB as IdbFactory).open('journals', 1)
      request.onsuccess = () => resolve(request.result as IdbDb)
      request.onerror = () => reject(request.error)
    })
    const existing = await new Promise<unknown>((resolve) => {
      const tx = db.transaction('ops', 'readonly')
      const request = tx.objectStore('ops').get('room')
      request.onsuccess = () => resolve(request.result)
    })
    expect(existing).toEqual({ value: 1 })

    await new Promise<void>((resolve) => {
      const tx = db.transaction('ops', 'readwrite')
      tx.objectStore('ops').put({ value: 2 }, 'room')
      tx.oncomplete = () => resolve()
    })
    await tick()
    await tick()
    expect(saved.length).toBeGreaterThan(0)
    const last = saved[saved.length - 1] as {
      journals?: { stores?: { ops?: Record<string, unknown> } }
    }
    expect(last.journals?.stores?.ops?.room).toEqual({ value: 2 })
  })

  it('onupgradeneeded 先于 onsuccess，且缺失键返回 undefined', async () => {
    const ST = loadCore()
    const win: Record<string, unknown> = {
      indexedDB: {},
      setTimeout: (fn: () => void) => setTimeout(fn, 0),
    }
    ST.installIndexedDbShim(win)
    const order: string[] = []
    const db = await new Promise<IdbDb>((resolve) => {
      const request = (win.indexedDB as IdbFactory).open('media', 1)
      request.onupgradeneeded = () => {
        order.push('upgrade')
        ;(request.result as IdbDb).createObjectStore('images')
      }
      request.onsuccess = () => {
        order.push('success')
        resolve(request.result as IdbDb)
      }
    })
    expect(order).toEqual(['upgrade', 'success'])
    const tx = db.transaction('images', 'readonly')
    const request = tx.objectStore('images').get('missing')
    let value: unknown = 'unset'
    request.onsuccess = () => {
      value = request.result
    }
    await tick()
    expect(value).toBeUndefined()
  })
})

describe('MVU 消息信封与解析', () => {
  it('messageData 保留 stat_data/display_data/delta_data/initialized_lorebooks', () => {
    const ST = loadCore()
    expect(
      ST.messageData({
        statData: { hp: 1 },
        displayData: { 状态: '中毒' },
        deltaData: { hp: { old: 2, new: 1 } },
        initializedLorebooks: { 书: ['条目'] },
      })
    ).toEqual({
      stat_data: { hp: 1 },
      display_data: { 状态: '中毒' },
      delta_data: { hp: { old: 2, new: 1 } },
      initialized_lorebooks: { 书: ['条目'] },
    })
    // ST variables 数组按 swipe_id 取当前页
    expect(
      ST.messageData({
        swipe_id: 1,
        variables: [
          { stat_data: { hp: 1 } },
          { stat_data: { hp: 2 }, display_data: { d: 1 } },
        ],
      })
    ).toEqual({ stat_data: { hp: 2 }, display_data: { d: 1 } })
    // 显式 data 优先
    expect(ST.messageData({ data: { stat_data: { x: 1 } }, statData: { x: 9 } })).toEqual({
      stat_data: { x: 1 },
    })
  })

  it('getChatMessages 的 data 带 display/delta，负数范围仍可用', () => {
    const ST = loadCore()
    const chat = [
      {
        role: 'user',
        mes: '问',
        statData: { hp: 1 },
        displayData: { 提示: '旧' },
      },
      {
        role: 'assistant',
        mes: '答',
        statData: { hp: 2 },
        deltaData: { hp: { old: 1, new: 2 } },
        extra: { marker: 1 },
      },
    ]
    const list = ST.getChatMessages(chat, '-2--1', {}, { charName: '甲', userName: '我' })
    expect(list.map((item) => item.message)).toEqual(['问', '答'])
    expect(list[0].data).toEqual({ stat_data: { hp: 1 }, display_data: { 提示: '旧' } })
    expect(list[1].data).toEqual({
      stat_data: { hp: 2 },
      delta_data: { hp: { old: 1, new: 2 } },
    })
    expect(list[1].extra).toEqual({ marker: 1 })
  })

  it('parseMvuMessage 同时解析 JSONPatch 与 _.set/_.add/_.assign/_.remove', () => {
    const ST = loadCore()
    const before = {
      stat_data: { hp: 1, bag: ['剑'], obj: { a: 1 }, drop: true },
      display_data: { 提示: '保留' },
      delta_data: {},
      initialized_lorebooks: { 书: [] },
    }
    const next = ST.parseMvuMessage(
      '<JSONPatch>[{"op":"replace","path":"/stat_data/hp","value":2}]</JSONPatch>' +
        "\n_.set('stat_data.obj.b', 3)" +
        "\n_.add('stat_data.bag', '盾')" +
        "\n_.assign('stat_data.obj', { c: 4 })" +
        "\n_.remove('stat_data.drop')",
      before
    )
    expect(next.stat_data).toEqual({
      hp: 2,
      bag: ['剑', '盾'],
      obj: { a: 1, b: 3, c: 4 },
    })
    expect(next.display_data).toEqual({ 提示: '保留' })
    expect(next.initialized_lorebooks).toEqual({ 书: [] })
    expect((before as { stat_data: Record<string, unknown> }).stat_data.hp).toBe(1)
  })

  it('toMvuData 补齐缺失的 MVU 字段', () => {
    const ST = loadCore()
    expect(ST.toMvuData({ stat_data: { hp: 1 } })).toEqual({
      stat_data: { hp: 1 },
      display_data: {},
      delta_data: {},
      initialized_lorebooks: {},
    })
    expect(ST.toMvuData({ hp: 1 })).toEqual({
      stat_data: { hp: 1 },
      display_data: {},
      delta_data: {},
      initialized_lorebooks: {},
    })
  })
})
