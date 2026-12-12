'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SQL_DIR = path.join(__dirname, 'sql');
const CONFERENTES_SEED = ['Rafael', 'José', 'Ana'];

function dbName() {
  return process.env.CONFNF_DB_NAME || 'confnf';
}

function checksumArquivo(conteudo) {
  return crypto.createHash('sha256').update(conteudo, 'utf8').digest('hex');
}

function listarScripts() {
  if (!fs.existsSync(SQL_DIR)) return [];
  return fs.readdirSync(SQL_DIR)
    .filter((nome) => /^\d{3}_.+\.sql$/i.test(nome))
    .sort();
}

function qualificarSql(sql, db) {
  // Evita CREATE TABLE no schema errado quando getConfNfPool reutiliza o pool SAC.
  return String(sql || '').replace(/`ar_/g, `\`${db}\`.\`ar_`);
}

function splitStatements(sql) {
  // Não cortar em ';' dentro de strings '...' (ex.: COMMENT com ponto-e-vírgula).
  const limpo = String(sql || '')
    .split(/\r?\n/)
    .filter((linha) => !/^\s*--/.test(linha))
    .join('\n');
  const out = [];
  let buf = '';
  let inSingle = false;
  for (let i = 0; i < limpo.length; i++) {
    const ch = limpo[i];
    if (ch === "'") {
      if (inSingle && limpo[i + 1] === "'") {
        buf += "''";
        i += 1;
        continue;
      }
      inSingle = !inSingle;
      buf += ch;
      continue;
    }
    if (ch === ';' && !inSingle) {
      const s = buf.trim();
      if (s) out.push(s);
      buf = '';
      continue;
    }
    buf += ch;
  }
  const last = buf.trim();
  if (last) out.push(last);
  return out;
}

async function garantirTabelaMigracao(pool) {
  const db = dbName();
  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`${db}\`.\`ar_migracao\` (
      \`id\` INT UNSIGNED NOT NULL AUTO_INCREMENT,
      \`script\` VARCHAR(120) NOT NULL,
      \`checksum\` VARCHAR(64) NOT NULL DEFAULT '',
      \`aplicado_em\` DATETIME NOT NULL,
      PRIMARY KEY (\`id\`),
      UNIQUE KEY \`uk_ar_migracao_script\` (\`script\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
}

async function scriptsAplicados(pool) {
  const db = dbName();
  const [rows] = await pool.query(
    `SELECT script FROM \`${db}\`.\`ar_migracao\``
  );
  return new Set((rows || []).map((r) => String(r.script)));
}

async function aplicarScript(pool, nome, conteudo) {
  const db = dbName();
  const soma = checksumArquivo(conteudo);
  const stmts = splitStatements(qualificarSql(conteudo, db));
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    for (const stmt of stmts) {
      await conn.query(stmt);
    }
    await conn.query(
      `INSERT INTO \`${db}\`.\`ar_migracao\` (script, checksum, aplicado_em) VALUES (?, ?, UTC_TIMESTAMP())`,
      [nome, soma]
    );
    await conn.commit();
    console.log(`[AR] Migração aplicada: ${nome}`);
  } catch (err) {
    try { await conn.rollback(); } catch (_e) { /* ignore */ }
    throw err;
  } finally {
    conn.release();
  }
}

async function seedMinimo(pool) {
  const db = dbName();
  const loja = String(process.env.AR_LOJA_ID || '').replace(/\D/g, '').slice(0, 14);
  if (!loja) {
    console.log('[AR] Seed mínimo ignorado (defina AR_LOJA_ID para popular parametro/conferentes).');
    return;
  }

  const [[{ nParam }]] = await pool.query(
    `SELECT COUNT(*) AS nParam FROM \`${db}\`.\`ar_parametro\` WHERE loja_id = ?`,
    [loja]
  );
  if (!Number(nParam)) {
    await pool.query(
      `INSERT INTO \`${db}\`.\`ar_parametro\`
        (loja_id, criado_em, atualizado_em, criado_por, atualizado_por)
       VALUES (?, UTC_TIMESTAMP(), UTC_TIMESTAMP(), 'sistema', 'sistema')`,
      [loja]
    );
    console.log(`[AR] Seed ar_parametro para loja ${loja}`);
  }

  const [[{ nConf }]] = await pool.query(
    `SELECT COUNT(*) AS nConf FROM \`${db}\`.\`ar_conferente\` WHERE loja_id = ?`,
    [loja]
  );
  if (!Number(nConf)) {
    let ordem = 1;
    for (const nome of CONFERENTES_SEED) {
      await pool.query(
        `INSERT INTO \`${db}\`.\`ar_conferente\`
          (loja_id, nome, ativo, ordem_exibicao, criado_em, atualizado_em, criado_por, atualizado_por)
         VALUES (?, ?, 1, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP(), 'sistema', 'sistema')`,
        [loja, nome, ordem]
      );
      ordem += 1;
    }
    console.log(`[AR] Seed ar_conferente: ${CONFERENTES_SEED.join(', ')}`);
  }
}

/**
 * Aplica scripts NNN_*.sql ainda não registrados em ar_migracao.
 * @param {() => import('mysql2/promise').Pool} getConfNfPool
 */
async function aplicarMigracoes(getConfNfPool) {
  if (typeof getConfNfPool !== 'function') {
    console.warn('[AR] getConfNfPool ausente — migração não executada.');
    return { ok: false, aplicados: [] };
  }
  const pool = getConfNfPool();
  await garantirTabelaMigracao(pool);
  const feitos = await scriptsAplicados(pool);
  const aplicados = [];

  for (const nome of listarScripts()) {
    if (feitos.has(nome)) continue;
    const conteudo = fs.readFileSync(path.join(SQL_DIR, nome), 'utf8');
    await aplicarScript(pool, nome, conteudo);
    aplicados.push(nome);
  }

  try {
    await seedMinimo(pool);
  } catch (err) {
    console.warn('[AR] Seed mínimo falhou:', err.message);
  }

  if (!aplicados.length) {
    console.log('[AR] Migrações em dia.');
  }
  return { ok: true, aplicados };
}

module.exports = {
  aplicarMigracoes,
  listarScripts,
  dbName
};
