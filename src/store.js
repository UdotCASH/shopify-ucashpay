/**
 * Tiny dependency-free JSON-file persistence for shop installations.
 *
 * One row per installed shop: { accessToken, scope, cloudToken, installedAt }.
 * A merchant self-hosts a single instance for their own store(s), so a file
 * store with atomic rename writes is plenty (no high concurrency, no native build).
 *
 * The DB path is configurable via DB_PATH (default ./data/db.json).
 */
const fs = require('fs');
const path = require('path');

const DB_PATH = process.env.DB_PATH
  ? path.resolve(process.env.DB_PATH)
  : path.join(__dirname, '..', 'data', 'db.json');
const DATA_DIR = path.dirname(DB_PATH);

function read() {
  try {
    return JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
  } catch (e) {
    return { shops: {} };
  }
}

function write(db) {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = DB_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_PATH); // atomic on the same filesystem
}

function getShop(shop) {
  return (read().shops[shop]) || null;
}

function upsertShop(shop, patch) {
  const db = read();
  const existing = db.shops[shop] || {};
  db.shops[shop] = { ...existing, ...patch, installedAt: existing.installedAt || Date.now() };
  write(db);
  return db.shops[shop];
}

function deleteShop(shop) {
  const db = read();
  if (db.shops[shop]) {
    delete db.shops[shop];
    write(db);
  }
}

function allShops() {
  const db = read();
  return Object.entries(db.shops || {}).map(([shop, inst]) => ({ shop, inst }));
}

module.exports = { DB_PATH, getShop, upsertShop, deleteShop, allShops };
