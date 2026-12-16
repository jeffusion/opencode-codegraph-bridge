import { lstatSync, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

// Empty databases give us crash-safe OS locks without native addons or stale PID files.
export function tryLock(slot, owner) {
  const dir = join(homedir(), ".cache", "opencode-codegraph-bridge")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!lstatSync(dir).isDirectory()) throw new Error(`并发锁目录不安全：${dir}`)
  const path = join(dir, `${owner}-${slot}.sqlite`)
  const file = lstatSync(path, { throwIfNoEntry: false })
  if (file && (!file.isFile() || file.nlink !== 1)) throw new Error(`并发锁文件不安全：${path}`)
  const db = new DatabaseSync(path)
  try {
    db.exec("BEGIN IMMEDIATE")
    return db
  } catch (error) {
    db.close()
    if (error.errcode === 5) return null // SQLITE_BUSY
    throw error
  }
}
