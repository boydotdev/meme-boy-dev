/**
 * Minimal promise wrapper around IndexedDB. Storage stays entirely on-device;
 * nothing here ever touches the network. The schema is versioned so future
 * migrations can run before any code reads from a store.
 */
export const DB_NAME = 'meme-boy-dev'
export const DB_VERSION = 1

export type StoreName = 'assets' | 'masks' | 'drafts' | 'prefs'

const STORES: Array<{ name: StoreName; keyPath: string }> = [
  { name: 'assets', keyPath: 'hash' },
  { name: 'masks', keyPath: 'id' },
  { name: 'drafts', keyPath: 'key' },
  { name: 'prefs', keyPath: 'key' },
]

function requestToPromise<Value>(request: IDBRequest<Value>): Promise<Value> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'))
  })
}

function requestToPromiseVoid(request: IDBRequest): Promise<void> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'))
  })
}

export class Database {
  private db: IDBDatabase | null = null

  static open(): Promise<Database> {
    const database = new Database()
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION)
      request.onupgradeneeded = () => {
        const db = request.result
        for (const store of STORES) {
          if (!db.objectStoreNames.contains(store.name)) db.createObjectStore(store.name, { keyPath: store.keyPath })
        }
      }
      request.onsuccess = () => {
        database.db = request.result
        resolve(database)
      }
      request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'))
      request.onblocked = () => reject(new Error('IndexedDB upgrade blocked by another tab'))
    })
  }

  get<Value>(store: StoreName, key: string): Promise<Value | undefined> {
    const db = this.requireDb()
    return requestToPromise(db.transaction(store, 'readonly').objectStore(store).get(key) as IDBRequest<Value | undefined>)
  }

  put(store: StoreName, value: unknown): Promise<void> {
    const db = this.requireDb()
    return requestToPromiseVoid(db.transaction(store, 'readwrite').objectStore(store).put(value))
  }

  delete(store: StoreName, key: string): Promise<void> {
    const db = this.requireDb()
    return requestToPromiseVoid(db.transaction(store, 'readwrite').objectStore(store).delete(key))
  }

  getAll<Value>(store: StoreName): Promise<Value[]> {
    const db = this.requireDb()
    return requestToPromise(db.transaction(store, 'readonly').objectStore(store).getAll() as IDBRequest<Value[]>)
  }

  getAllKeys(store: StoreName): Promise<IDBValidKey[]> {
    const db = this.requireDb()
    return requestToPromise(db.transaction(store, 'readonly').objectStore(store).getAllKeys() as IDBRequest<IDBValidKey[]>)
  }

  close(): void {
    this.db?.close()
    this.db = null
  }

  private requireDb(): IDBDatabase {
    if (!this.db) throw new Error('IndexedDB not open')
    return this.db
  }
}
