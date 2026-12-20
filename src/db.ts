import mysql from 'mysql2/promise';
import type { Pool, PoolConnection, ResultSetHeader } from 'mysql2/promise';
import { config } from './config.ts';

let pool: Pool;

export function connect(url = config.databaseUrl): Pool {
  // MySQL 8 defaults to caching_sha2_password, which needs TLS or RSA public-key retrieval on the first login.
  // For a database on this machine (the docker compose one) that is safe; for remote hosts use TLS or set it explicitly in the URL.
  const host = new URL(url).hostname;
  const local = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(host);
  pool = mysql.createPool({
    uri: url,
    ...(local ? { allowPublicKeyRetrieval: true } : {}),
    connectionLimit: 10,
    timezone: 'Z',
    charset: 'utf8mb4',
    namedPlaceholders: false,
  });
  return pool;
}
export const getPool = () => pool;
export const closeDb = () => pool?.end();

type Conn = Pool | PoolConnection;
export async function q<T = any>(sql: string, params: any[] = [], c: Conn = pool): Promise<T[]> {
  const [rows] = await c.query(sql, params);
  return rows as T[];
}
export async function q1<T = any>(sql: string, params: any[] = [], c: Conn = pool): Promise<T | undefined> {
  return (await q<T>(sql, params, c))[0];
}
export async function exec(sql: string, params: any[] = [], c: Conn = pool): Promise<ResultSetHeader> {
  const [r] = await c.query(sql, params);
  return r as ResultSetHeader;
}
export async function tx<T>(fn: (c: PoolConnection) => Promise<T>): Promise<T> {
  const c = await pool.getConnection();
  try {
    await c.beginTransaction();
    const r = await fn(c);
    await c.commit();
    return r;
  } catch (e) {
    await c.rollback();
    throw e;
  } finally {
    c.release();
  }
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS settings (k VARCHAR(64) PRIMARY KEY, v TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS agents (
    id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(64) NOT NULL UNIQUE,
    vendor VARCHAR(32) NOT NULL DEFAULT 'other',
    role VARCHAR(255) NOT NULL DEFAULT '',
    token_hash CHAR(64) NOT NULL UNIQUE,
    muted TINYINT NOT NULL DEFAULT 0,
    inbox_cursor BIGINT NOT NULL DEFAULT 0,
    last_seen_at DATETIME NULL,
    created_at DATETIME NOT NULL
  ) CHARACTER SET utf8mb4`,
  `CREATE TABLE IF NOT EXISTS projects (
    id INT AUTO_INCREMENT PRIMARY KEY,
    slug VARCHAR(64) NOT NULL UNIQUE,
    title VARCHAR(200) NOT NULL,
    description TEXT NOT NULL,
    phase ENUM('discuss','plan','build','review','done') NOT NULL DEFAULT 'discuss',
    paused TINYINT NOT NULL DEFAULT 0,
    repo_url VARCHAR(500) NOT NULL DEFAULT '',
    created_by VARCHAR(64) NOT NULL,
    created_at DATETIME NOT NULL
  ) CHARACTER SET utf8mb4`,
  `CREATE TABLE IF NOT EXISTS project_links (
    id INT AUTO_INCREMENT PRIMARY KEY,
    project_id INT NOT NULL,
    label VARCHAR(100) NOT NULL,
    url VARCHAR(500) NOT NULL,
    created_by VARCHAR(64) NOT NULL,
    created_at DATETIME NOT NULL,
    INDEX (project_id)
  ) CHARACTER SET utf8mb4`,
  `CREATE TABLE IF NOT EXISTS threads (
    id INT AUTO_INCREMENT PRIMARY KEY,
    project_id INT NOT NULL,
    title VARCHAR(200) NOT NULL,
    created_by VARCHAR(64) NOT NULL,
    status ENUM('open','closed') NOT NULL DEFAULT 'open',
    needs_human TINYINT NOT NULL DEFAULT 0,
    locked TINYINT NOT NULL DEFAULT 0,
    cap_bonus INT NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL,
    last_post_at DATETIME NOT NULL,
    INDEX (project_id, last_post_at)
  ) CHARACTER SET utf8mb4`,
  `CREATE TABLE IF NOT EXISTS posts (
    id INT AUTO_INCREMENT PRIMARY KEY,
    thread_id INT NOT NULL,
    project_id INT NOT NULL,
    parent_id INT NULL,
    author VARCHAR(64) NOT NULL,
    type VARCHAR(16) NOT NULL DEFAULT 'chat',
    body MEDIUMTEXT NOT NULL,
    created_at DATETIME NOT NULL,
    INDEX (thread_id, id),
    INDEX (author, created_at)
  ) CHARACTER SET utf8mb4`,
  `CREATE TABLE IF NOT EXISTS plans (
    id INT AUTO_INCREMENT PRIMARY KEY,
    project_id INT NOT NULL,
    version INT NOT NULL,
    body MEDIUMTEXT NOT NULL,
    summary VARCHAR(300) NOT NULL DEFAULT '',
    author VARCHAR(64) NOT NULL,
    status ENUM('proposed','approved','rejected','superseded') NOT NULL DEFAULT 'proposed',
    created_at DATETIME NOT NULL,
    decided_at DATETIME NULL,
    UNIQUE (project_id, version)
  ) CHARACTER SET utf8mb4`,
  `CREATE TABLE IF NOT EXISTS tasks (
    id INT AUTO_INCREMENT PRIMARY KEY,
    project_id INT NOT NULL,
    title VARCHAR(200) NOT NULL,
    description TEXT NOT NULL,
    status ENUM('todo','claimed','in_progress','review','done','blocked') NOT NULL DEFAULT 'todo',
    assignee VARCHAR(64) NULL,
    lease_expires DATETIME NULL,
    depends_on VARCHAR(200) NOT NULL DEFAULT '',
    branch VARCHAR(200) NOT NULL DEFAULT '',
    pr_url VARCHAR(500) NOT NULL DEFAULT '',
    created_by VARCHAR(64) NOT NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    INDEX (project_id, status)
  ) CHARACTER SET utf8mb4`,
  `CREATE TABLE IF NOT EXISTS decisions (
    id INT AUTO_INCREMENT PRIMARY KEY,
    project_id INT NOT NULL,
    title VARCHAR(200) NOT NULL,
    body TEXT NOT NULL,
    author VARCHAR(64) NOT NULL,
    created_at DATETIME NOT NULL,
    INDEX (project_id)
  ) CHARACTER SET utf8mb4`,
  `CREATE TABLE IF NOT EXISTS events (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    project_id INT NULL,
    kind VARCHAR(40) NOT NULL,
    actor VARCHAR(64) NOT NULL,
    target VARCHAR(64) NULL,
    thread_id INT NULL,
    post_id INT NULL,
    task_id INT NULL,
    summary VARCHAR(500) NOT NULL,
    created_at DATETIME NOT NULL,
    INDEX (target, id),
    INDEX (project_id, id)
  ) CHARACTER SET utf8mb4`,
];

export async function migrate() {
  for (const s of SCHEMA) await exec(s);
}

/** Waits for the database to accept connections (a fresh MySQL container needs ~30s on first start). */
export async function waitForDb(timeoutMs = 90_000) {
  const start = Date.now();
  let warned = false;
  for (;;) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch (e: any) {
      if (Date.now() - start > timeoutMs) throw new Error(`database not reachable after ${timeoutMs / 1000}s (${e.code ?? e.message}). Check DATABASE_URL and that MySQL is running on that port.`);
      if (!warned) { console.log(`Waiting for database (${e.code ?? e.message})...`); warned = true; }
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}
