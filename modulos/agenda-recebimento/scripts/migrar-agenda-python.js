#!/usr/bin/env node
'use strict';

/**
 * Etapa 7 — Migração agenda_recebimento (Python) → ar_* (confnf).
 *
 * Uso (na raiz do Consulta NF-e):
 *   node modulos/agenda-recebimento/scripts/migrar-agenda-python.js --dry-run
 *   node modulos/agenda-recebimento/scripts/migrar-agenda-python.js --loja=12345678000199
 *   node modulos/agenda-recebimento/scripts/migrar-agenda-python.js
 *
 * Flags:
 *   --dry-run     Conta e imprime o que faria; não grava.
 *   --loja=<cnpj> Filtra origem/destino por CNPJ da loja (só dígitos).
 *
 * Conexão origem (prioridade):
 *   AR_MIG_SOURCE_HOST, AR_MIG_SOURCE_PORT, AR_MIG_SOURCE_USER,
 *   AR_MIG_SOURCE_PASSWORD, AR_MIG_SOURCE_DATABASE
 *   senão lê backend/.env do Agenda Python (DB_APP_*).
 *
 * Conexão destino:
 *   AR_MIG_DEST_* ou CONFNF_* / fallback DB_* do .env do Consulta NF-e.
 *
 * ---------------------------------------------------------------------------
 * Mapeamento de status (9 Python → 7 ar_carga) — "status 9→7"
 * ---------------------------------------------------------------------------
 *   REQUISICAO      → (skip) não portar requisição sem pedido
 *   AGUARDANDO      → (skip) status de pedido; só migra se houver check-in → aguardando
 *   DISPONIVEL      → (skip) status de pedido; só migra se houver check-in → aguardando
 *   LANCADA         → (skip) status de pedido; só migra se houver check-in → aguardando
 *   AGENDADO        → agendado
 *   EM_CONFERENCIA  → em_descarga
 *   CONCLUIDO       → concluido; se houver devolucao → parcial (parcial) ou recusado
 *   CANCELADO       → skip (+ contador); opcional log só em dry-run
 *   NAO_COMPARECEU  → nao_compareceu
 *
 * Não migra: docas múltiplas, sync pedidos, portal entregador, prioridade numérica,
 * chaves NF (Python não guarda chave na tabela agendamento → ar_carga_nf fica vazio).
 *
 * Idempotência (chaves naturais / lookup):
 *   ar_fornecedor  → uk (loja_id, cnpj)
 *   ar_motorista   → uk (loja_id, telefone)
 *   ar_parametro   → pk loja_id
 *   ar_agenda      → lookup (loja_id, fornecedor_cnpj, hora, dias_semana)
 *   ar_carga       → log acao='migracao_python' detalhe='agendamento_id=<id>'
 *   ar_carga_nf    → uk chave (não usado nesta migração)
 * ---------------------------------------------------------------------------
 */

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const ROOT_CONSULTA = path.resolve(__dirname, '..', '..', '..');
const DEFAULT_PY_ENV = path.resolve('C:\\Projetos\\agenda_recebimento\\backend\\.env');
const ACTOR = 'migracao';

// ---------------------------------------------------------------------------
// CLI / env
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const out = { dryRun: false, loja: '' };
  for (const a of argv.slice(2)) {
    if (a === '--dry-run') out.dryRun = true;
    else if (a.startsWith('--loja=')) out.loja = digits(a.slice(7)).slice(0, 14);
  }
  return out;
}

function loadEnvFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return {};
  const map = {};
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i < 0) continue;
    const k = t.slice(0, i).trim();
    let v = t.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    map[k] = v;
  }
  return map;
}

function applyEnv(map, { overwrite = false } = {}) {
  for (const [k, v] of Object.entries(map)) {
    if (overwrite || process.env[k] == null || process.env[k] === '') {
      process.env[k] = v;
    }
  }
}

function digits(v) {
  return String(v == null ? '' : v).replace(/\D/g, '');
}

function onlyDigitsPhone(v) {
  let d = digits(v);
  if (d.startsWith('55') && d.length > 11) d = d.slice(2);
  return d.slice(0, 15);
}

function sqlTime(v) {
  if (v == null) return null;
  if (v instanceof Date) {
    const hh = String(v.getUTCHours()).padStart(2, '0');
    const mm = String(v.getUTCMinutes()).padStart(2, '0');
    const ss = String(v.getUTCSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
  }
  const s = String(v);
  const m = s.match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return null;
  return `${m[1].padStart(2, '0')}:${m[2]}:${(m[3] || '00').padStart(2, '0')}`;
}

function sqlDate(v) {
  if (v == null) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  const s = String(v);
  const m = s.match(/(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
}

function sqlDateTime(v) {
  if (v == null) return null;
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    return v.toISOString().slice(0, 19).replace('T', ' ');
  }
  const s = String(v).trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(s)) return s.slice(0, 19);
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

function nowSql() {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

function confnfDb() {
  return process.env.CONFNF_DB_NAME || process.env.AR_MIG_DEST_DATABASE || 'confnf';
}

function t(nome) {
  return `\`${confnfDb()}\`.\`${nome}\``;
}

function mapTipoCarga(raw) {
  const s = String(raw || '').toLowerCase();
  if (!s) return 'S';
  if (/^s\b|seca/.test(s)) return 'S';
  if (/^r\b|refrig/.test(s)) return 'R';
  if (/^c\b|congel/.test(s)) return 'C';
  if (/^h\b|horti|fruta|ceasa/.test(s)) return 'H';
  if (/^[SRCHO]$/i.test(String(raw).trim())) return String(raw).trim().toUpperCase();
  return 'O';
}

/**
 * @returns {'skip'|'agendado'|'aguardando'|'em_descarga'|'concluido'|'parcial'|'recusado'|'nao_compareceu'}
 */
function mapStatus(pythonStatus, { temCheckin, temDevolucao }) {
  const st = String(pythonStatus || '').toUpperCase();
  if (st === 'CANCELADO') return 'skip';
  if (st === 'REQUISICAO') return 'skip';
  if (st === 'NAO_COMPARECEU') return 'nao_compareceu';
  if (st === 'EM_CONFERENCIA') return 'em_descarga';
  if (st === 'AGENDADO') return 'agendado';
  if (st === 'CONCLUIDO') {
    if (temDevolucao) return 'parcial'; // devolução → parcial/recusa; default parcial
    return 'concluido';
  }
  // AGUARDANDO / DISPONIVEL / LANCADA: só com check-in (chegada real)
  if (temCheckin && (st === 'AGUARDANDO' || st === 'DISPONIVEL' || st === 'LANCADA')) {
    return 'aguardando';
  }
  return 'skip';
}

function sourceConfig() {
  return {
    host: process.env.AR_MIG_SOURCE_HOST || process.env.DB_APP_HOST || 'localhost',
    port: Number(process.env.AR_MIG_SOURCE_PORT || process.env.DB_APP_PORT || 3306),
    user: process.env.AR_MIG_SOURCE_USER || process.env.DB_APP_USER || 'root',
    password: process.env.AR_MIG_SOURCE_PASSWORD || process.env.DB_APP_PASSWORD || '',
    database: process.env.AR_MIG_SOURCE_DATABASE || process.env.DB_APP_NAME || 'agenda_recebimento',
  };
}

function destConfig() {
  return {
    host: process.env.AR_MIG_DEST_HOST || process.env.CONFNF_HOST || process.env.DB_HOST || 'localhost',
    port: Number(process.env.AR_MIG_DEST_PORT || process.env.CONFNF_PORT || process.env.DB_PORT || 3306),
    user: process.env.AR_MIG_DEST_USER || process.env.CONFNF_USER || process.env.DB_USER || 'root',
    password: process.env.AR_MIG_DEST_PASSWORD || process.env.CONFNF_PASSWORD || process.env.DB_PASSWORD || '',
    database: confnfDb(),
  };
}

/** SAC só-leitura para preencher ar_fornecedor.nome / ar_agenda.fornecedor_nome. */
function sacConfig() {
  return {
    host: process.env.AR_MIG_SAC_HOST || process.env.DB_HOST || process.env.SERVER_HOST || destConfig().host,
    port: Number(process.env.AR_MIG_SAC_PORT || process.env.DB_PORT || 3306),
    user: process.env.AR_MIG_SAC_USER || process.env.DB_USER || destConfig().user,
    password: process.env.AR_MIG_SAC_PASSWORD || process.env.DB_PASSWORD || destConfig().password,
    database: process.env.AR_MIG_SAC_DATABASE || process.env.DB_NAME || 'sac',
  };
}

/**
 * Lê sac.fornece (FANTASIA/RAZAO) e preenche nomes vazios em ar_fornecedor / ar_agenda.
 * Só leitura no SAC; falha silenciosa se o schema/conexão não existir.
 */
async function enriquecerNomesViaSac(conn, dryRun, contadores) {
  contadores.nome_sac = 0;
  contadores.nome_sac_skip = 0;
  let sacPool = null;
  let rows = [];
  try {
    // Preferência: mesmo MySQL do destino (schema sac.*)
    try {
      const [r] = await conn.query(`
        SELECT f.CNPJ AS cnpj,
               COALESCE(NULLIF(TRIM(f.FANTASIA), ''), NULLIF(TRIM(f.RAZAO), ''), '') AS nome
        FROM sac.fornece f
        WHERE f.CNPJ IS NOT NULL AND f.CNPJ <> ''
      `);
      rows = r || [];
    } catch (_cross) {
      const sac = sacConfig();
      sacPool = await mysql.createPool({
        host: sac.host,
        port: sac.port,
        user: sac.user,
        password: sac.password,
        database: sac.database,
        waitForConnections: true,
        connectionLimit: 2,
      });
      const [r] = await sacPool.query(`
        SELECT CNPJ AS cnpj,
               COALESCE(NULLIF(TRIM(FANTASIA), ''), NULLIF(TRIM(RAZAO), ''), '') AS nome
        FROM fornece
        WHERE CNPJ IS NOT NULL AND CNPJ <> ''
      `);
      rows = r || [];
    }
  } catch (err) {
    console.warn('[AR-MIG] Enrich nome via sac.fornece indisponível:', err.message);
    contadores.nome_sac_skip = -1;
    if (sacPool) {
      try { await sacPool.end(); } catch (_e) { /* ignore */ }
    }
    return;
  }
  if (sacPool) {
    try { await sacPool.end(); } catch (_e) { /* ignore */ }
  }

  const mapa = new Map();
  for (const r of rows) {
    const cnpj = digits(r.cnpj).slice(0, 14);
    const nome = String(r.nome || '').trim().slice(0, 120);
    if (cnpj && nome) mapa.set(cnpj, nome);
  }
  if (!mapa.size) {
    console.log('[AR-MIG] sac.fornece sem nomes úteis — enrich ignorado.');
    return;
  }

  const [vazios] = await conn.query(
    `SELECT id, loja_id, cnpj FROM ${t('ar_fornecedor')}
     WHERE TRIM(IFNULL(nome, '')) = ''`
  );
  for (const row of vazios || []) {
    const nome = mapa.get(digits(row.cnpj).slice(0, 14));
    if (!nome) continue;
    contadores.nome_sac += 1;
    if (dryRun) continue;
    await conn.query(
      `UPDATE ${t('ar_fornecedor')}
       SET nome = ?, atualizado_em = ?, atualizado_por = ?
       WHERE id = ? AND TRIM(IFNULL(nome, '')) = ''`,
      [nome, nowSql(), ACTOR, row.id]
    );
  }

  const [agVazios] = await conn.query(
    `SELECT id, fornecedor_cnpj FROM ${t('ar_agenda')}
     WHERE TRIM(IFNULL(fornecedor_nome, '')) = ''`
  );
  for (const row of agVazios || []) {
    const nome = mapa.get(digits(row.fornecedor_cnpj).slice(0, 14));
    if (!nome) continue;
    contadores.nome_sac += 1;
    if (dryRun) continue;
    await conn.query(
      `UPDATE ${t('ar_agenda')}
       SET fornecedor_nome = ?, atualizado_em = ?, atualizado_por = ?
       WHERE id = ? AND TRIM(IFNULL(fornecedor_nome, '')) = ''`,
      [nome, nowSql(), ACTOR, row.id]
    );
  }

  console.log(`[AR-MIG] Nomes via sac.fornece: ${contadores.nome_sac} atualização(ões)${dryRun ? ' (dry-run)' : ''}.`);
}

// ---------------------------------------------------------------------------
// Upserts
// ---------------------------------------------------------------------------

async function upsertFornecedor(conn, dryRun, row, contadores) {
  const loja = digits(row.loja_id).slice(0, 14);
  const cnpj = digits(row.cnpj).slice(0, 14);
  if (!loja || !cnpj) {
    contadores.fornecedor_skip += 1;
    return;
  }
  contadores.fornecedor += 1;
  if (dryRun) return;

  const agora = nowSql();
  await conn.query(
    `INSERT INTO ${t('ar_fornecedor')}
      (loja_id, cnpj, nome, tipo_carga, transportadora, tempo_medio_descarga_min,
       usos, ultimo_em, ativo, criado_em, atualizado_em, criado_por, atualizado_por)
     VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       nome = IF(VALUES(nome) <> '', VALUES(nome), nome),
       tipo_carga = VALUES(tipo_carga),
       transportadora = IF(VALUES(transportadora) <> '', VALUES(transportadora), transportadora),
       tempo_medio_descarga_min = COALESCE(VALUES(tempo_medio_descarga_min), tempo_medio_descarga_min),
       ativo = VALUES(ativo),
       atualizado_em = VALUES(atualizado_em),
       atualizado_por = VALUES(atualizado_por)`,
    [
      loja, cnpj, row.nome || '', row.tipo_carga || 'S', row.transportadora || '',
      row.tempo_medio_descarga_min, row.ativo ? 1 : 0, agora, agora, ACTOR, ACTOR,
    ]
  );
}

async function upsertParametro(conn, dryRun, row, contadores) {
  const loja = digits(row.loja_id).slice(0, 14);
  if (!loja) return;
  contadores.parametro += 1;
  if (dryRun) return;

  const agora = nowSql();
  await conn.query(
    `INSERT INTO ${t('ar_parametro')}
      (loja_id, tolerancia_agenda_min, janela_inicio, janela_fim,
       criado_em, atualizado_em, criado_por, atualizado_por)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       tolerancia_agenda_min = VALUES(tolerancia_agenda_min),
       janela_inicio = VALUES(janela_inicio),
       janela_fim = VALUES(janela_fim),
       atualizado_em = VALUES(atualizado_em),
       atualizado_por = VALUES(atualizado_por)`,
    [
      loja,
      row.tolerancia_agenda_min != null ? Number(row.tolerancia_agenda_min) : 30,
      row.janela_inicio || '06:00:00',
      row.janela_fim || '18:00:00',
      agora, agora, ACTOR, ACTOR,
    ]
  );
}

async function upsertAgenda(conn, dryRun, row, contadores) {
  const loja = digits(row.loja_id).slice(0, 14);
  const cnpj = digits(row.fornecedor_cnpj).slice(0, 14);
  const hora = sqlTime(row.hora);
  if (!loja || !cnpj || !hora) {
    contadores.agenda_skip += 1;
    return;
  }
  const dias = String(row.dias_semana || '').replace(/\s+/g, '');
  contadores.agenda += 1;
  if (dryRun) return;

  const agora = nowSql();
  const [exist] = await conn.query(
    `SELECT id FROM ${t('ar_agenda')}
     WHERE loja_id = ? AND fornecedor_cnpj = ? AND hora = ? AND dias_semana = ?
       AND data_unica IS NULL
     LIMIT 1`,
    [loja, cnpj, hora, dias]
  );
  if (exist.length) {
    await conn.query(
      `UPDATE ${t('ar_agenda')} SET
         fornecedor_nome = IF(? <> '', ?, fornecedor_nome),
         observacao = ?, ativo = ?, atualizado_em = ?, atualizado_por = ?
       WHERE id = ?`,
      [row.fornecedor_nome || '', row.fornecedor_nome || '', row.observacao || '',
        row.ativo ? 1 : 0, agora, ACTOR, exist[0].id]
    );
    return;
  }
  await conn.query(
    `INSERT INTO ${t('ar_agenda')}
      (loja_id, fornecedor_cnpj, fornecedor_nome, hora, dias_semana, data_unica,
       observacao, ativo, criado_em, atualizado_em, criado_por, atualizado_por)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
    [
      loja, cnpj, row.fornecedor_nome || '', hora, dias,
      row.observacao || '', row.ativo ? 1 : 0, agora, agora, ACTOR, ACTOR,
    ]
  );
}

async function upsertMotorista(conn, dryRun, row, contadores) {
  const loja = digits(row.loja_id).slice(0, 14);
  const tel = onlyDigitsPhone(row.telefone);
  if (!loja || !tel) return;
  contadores.motorista += 1;
  if (dryRun) return;

  const agora = nowSql();
  await conn.query(
    `INSERT INTO ${t('ar_motorista')}
      (loja_id, telefone, nome, placa, transportadora, usos, ultimo_em, ativo,
       criado_em, atualizado_em, criado_por, atualizado_por)
     VALUES (?, ?, ?, ?, ?, 0, ?, 1, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       nome = IF(VALUES(nome) <> '', VALUES(nome), nome),
       placa = IF(VALUES(placa) <> '', VALUES(placa), placa),
       transportadora = IF(VALUES(transportadora) <> '', VALUES(transportadora), transportadora),
       ultimo_em = COALESCE(VALUES(ultimo_em), ultimo_em),
       atualizado_em = VALUES(atualizado_em),
       atualizado_por = VALUES(atualizado_por)`,
    [
      loja, tel, row.nome || '', String(row.placa || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 8),
      row.transportadora || '', row.ultimo_em || null, agora, agora, ACTOR, ACTOR,
    ]
  );
}

async function proximaOrdem(conn, loja, dataRef) {
  const [[row]] = await conn.query(
    `SELECT COALESCE(MAX(ordem), 0) + 1 AS n FROM ${t('ar_carga')} WHERE loja_id = ? AND data_ref = ?`,
    [loja, dataRef]
  );
  return Number(row.n) || 1;
}

async function upsertCarga(conn, dryRun, row, contadores) {
  const loja = digits(row.loja_id).slice(0, 14);
  const srcId = Number(row.agendamento_id);
  const detalhe = `agendamento_id=${srcId}`;
  if (!loja || !srcId) {
    contadores.carga_skip += 1;
    return;
  }

  const dataRef = row.data_ref;
  if (!dataRef) {
    contadores.carga_skip += 1;
    return;
  }

  contadores.carga += 1;
  if (dryRun) return;

  const agora = nowSql();
  const [logs] = await conn.query(
    `SELECT carga_id FROM ${t('ar_carga_log')}
     WHERE loja_id = ? AND acao = 'migracao_python' AND detalhe = ?
     LIMIT 1`,
    [loja, detalhe]
  );

  const campos = [
    row.status, row.tipo_carga || 'S',
    row.motorista_nome || '', row.telefone || '', row.placa || '',
    row.transportadora || '', row.fornecedor_nome || '', digits(row.fornecedor_cnpj).slice(0, 14),
    row.vol_nf || 0, row.vol_rec, row.chegada_em, row.agendado_para,
    row.prioridade ? 1 : 0, row.inicio_em, row.fim_em,
    row.motivo_recusa || '', row.fotos || null,
  ];

  let cargaId;
  if (logs.length) {
    cargaId = logs[0].carga_id;
    await conn.query(
      `UPDATE ${t('ar_carga')} SET
         status = ?, tipo_carga = ?, motorista_nome = ?, telefone = ?, placa = ?,
         transportadora = ?, fornecedor_nome = ?, fornecedor_cnpj = ?,
         vol_nf = ?, vol_rec = ?, chegada_em = ?, agendado_para = ?,
         prioridade = ?, inicio_em = ?, fim_em = ?, motivo_recusa = ?, fotos = ?,
         atualizado_em = ?, atualizado_por = ?
       WHERE id = ?`,
      [...campos, agora, ACTOR, cargaId]
    );
    contadores.carga_update += 1;
  } else {
    const ordem = await proximaOrdem(conn, loja, dataRef);
    const [ins] = await conn.query(
      `INSERT INTO ${t('ar_carga')}
        (loja_id, doca_id, data_ref, ordem, status, tipo_carga,
         motorista_nome, telefone, placa, transportadora, fornecedor_nome, fornecedor_cnpj,
         vol_nf, vol_rec, chegada_em, agendado_para, prioridade, inicio_em, fim_em,
         motivo_recusa, fotos, pedido_id, criado_em, atualizado_em, criado_por, atualizado_por)
       VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
      [loja, dataRef, ordem, ...campos, agora, agora, ACTOR, ACTOR]
    );
    cargaId = ins.insertId;
    await conn.query(
      `INSERT INTO ${t('ar_carga_log')}
        (loja_id, carga_id, acao, detalhe, usuario_id, em)
       VALUES (?, ?, 'migracao_python', ?, ?, ?)`,
      [loja, cargaId, detalhe, ACTOR, agora]
    );
    contadores.carga_insert += 1;
  }

  // Logs de alteração do Python (idempotente: só na 1ª carga; na update limpa e recria seria destrutivo — append só se vazio)
  if (row.logs && row.logs.length) {
    const [[{ n }]] = await conn.query(
      `SELECT COUNT(*) AS n FROM ${t('ar_carga_log')}
       WHERE carga_id = ? AND acao <> 'migracao_python'`,
      [cargaId]
    );
    if (!Number(n)) {
      for (const lg of row.logs) {
        await conn.query(
          `INSERT INTO ${t('ar_carga_log')}
            (loja_id, carga_id, acao, detalhe, usuario_id, em)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [
            loja, cargaId,
            String(lg.acao || 'alteracao').slice(0, 80),
            String(lg.detalhe || '').slice(0, 500),
            String(lg.usuario || '').slice(0, 20),
            sqlDateTime(lg.em) || agora,
          ]
        );
        contadores.carga_log += 1;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Leitura origem
// ---------------------------------------------------------------------------

async function lerOrigem(src, loja) {
  const pool = await mysql.createPool({ ...src, waitForConnections: true, connectionLimit: 3 });
  try {
    const filtroEstab = loja
      ? ` AND REPLACE(REPLACE(REPLACE(h.estab_codigo, '.', ''), '/', ''), '-', '') = ?`
      : '';
    const pEstab = loja ? [loja] : [];

    const [fornecedores] = await pool.query(
      `SELECT fe.fornecedor_cnpj AS cnpj, fe.tipo_mercadoria, fe.transportadora,
              fe.ativo, fe.observacoes,
              (
                SELECT tm.tempo_medio_minutos
                FROM tempo_medio_fornecedor tm
                WHERE REPLACE(REPLACE(REPLACE(tm.fornecedor_cnpj,'.',''),'/',''),'-','')
                    = REPLACE(REPLACE(REPLACE(fe.fornecedor_cnpj,'.',''),'/',''),'-','')
                ORDER BY tm.ultima_atualizacao DESC
                LIMIT 1
              ) AS tempo_medio_minutos,
              (
                SELECT tm.estab_codigo
                FROM tempo_medio_fornecedor tm
                WHERE REPLACE(REPLACE(REPLACE(tm.fornecedor_cnpj,'.',''),'/',''),'-','')
                    = REPLACE(REPLACE(REPLACE(fe.fornecedor_cnpj,'.',''),'/',''),'-','')
                ORDER BY tm.ultima_atualizacao DESC
                LIMIT 1
              ) AS tm_estab
       FROM fornecedor_extendido fe`
    );

    const [horarios] = await pool.query(
      `SELECT h.estab_codigo, h.dia_semana, h.hora_inicio, h.hora_fim, h.ativo,
              fe.fornecedor_cnpj, fe.observacoes, fe.tipo_mercadoria, fe.transportadora
       FROM fornecedor_horario_fixo h
       INNER JOIN fornecedor_extendido fe ON fe.id = h.fornecedor_extendido_id
       WHERE 1=1${filtroEstab}`,
      pEstab
    );

    const filtroParam = loja
      ? ` AND REPLACE(REPLACE(REPLACE(estab_codigo, '.', ''), '/', ''), '-', '') = ?`
      : '';
    const [params] = await pool.query(
      `SELECT estab_codigo, hora_abertura_recebimento, hora_fechamento_recebimento,
              tolerancia_atraso_minutos, ativo
       FROM loja_parametros
       WHERE 1=1${filtroParam}`,
      loja ? [loja] : []
    );

    const filtroAg = loja
      ? ` AND REPLACE(REPLACE(REPLACE(a.estab_codigo, '.', ''), '/', ''), '-', '') = ?`
      : '';
    const [agendamentos] = await pool.query(
      `SELECT a.*,
              (SELECT COUNT(*) FROM checkin_entregador c WHERE c.agendamento_id = a.id) AS n_checkin,
              (SELECT COUNT(*) FROM devolucao d WHERE d.agendamento_id = a.id) AS n_devolucao
       FROM agendamento a
       WHERE 1=1${filtroAg}
       ORDER BY a.id`,
      loja ? [loja] : []
    );

    const ids = agendamentos.map((a) => a.id);
    let checkinsByAg = new Map();
    let logsByAg = new Map();
    let devolucoesByAg = new Map();

    if (ids.length) {
      const [checkins] = await pool.query(
        `SELECT * FROM checkin_entregador WHERE agendamento_id IN (?) ORDER BY id`,
        [ids]
      );
      for (const c of checkins) {
        if (!checkinsByAg.has(c.agendamento_id)) checkinsByAg.set(c.agendamento_id, []);
        checkinsByAg.get(c.agendamento_id).push(c);
      }

      const [logs] = await pool.query(
        `SELECT * FROM agendamento_log WHERE agendamento_id IN (?) ORDER BY id`,
        [ids]
      );
      for (const l of logs) {
        if (!logsByAg.has(l.agendamento_id)) logsByAg.set(l.agendamento_id, []);
        logsByAg.get(l.agendamento_id).push(l);
      }

      const [devs] = await pool.query(
        `SELECT * FROM devolucao WHERE agendamento_id IN (?) ORDER BY id`,
        [ids]
      );
      for (const d of devs) {
        if (!devolucoesByAg.has(d.agendamento_id)) devolucoesByAg.set(d.agendamento_id, []);
        devolucoesByAg.get(d.agendamento_id).push(d);
      }
    }

    // lojas implícitas dos horários + params + agendamentos (para expandir fornecedor por loja)
    const lojasSet = new Set();
    for (const h of horarios) lojasSet.add(digits(h.estab_codigo).slice(0, 14));
    for (const p of params) lojasSet.add(digits(p.estab_codigo).slice(0, 14));
    for (const a of agendamentos) lojasSet.add(digits(a.estab_codigo).slice(0, 14));
    if (loja) lojasSet.add(loja);
    const fallbackLoja = digits(process.env.AR_LOJA_ID || '').slice(0, 14);
    if (fallbackLoja) lojasSet.add(fallbackLoja);

    return {
      fornecedores,
      horarios,
      params,
      agendamentos,
      checkinsByAg,
      logsByAg,
      devolucoesByAg,
      lojas: [...lojasSet].filter(Boolean),
    };
  } finally {
    await pool.end();
  }
}

// ---------------------------------------------------------------------------
// Orquestração
// ---------------------------------------------------------------------------

async function migrar(opts) {
  const contadores = {
    fornecedor: 0,
    fornecedor_skip: 0,
    parametro: 0,
    agenda: 0,
    agenda_skip: 0,
    motorista: 0,
    carga: 0,
    carga_insert: 0,
    carga_update: 0,
    carga_skip: 0,
    carga_cancelado: 0,
    carga_log: 0,
  };

  const src = sourceConfig();
  const dest = destConfig();
  console.log(`[AR-MIG] Origem: ${src.user}@${src.host}:${src.port}/${src.database}`);
  console.log(`[AR-MIG] Destino: ${dest.user}@${dest.host}:${dest.port}/${dest.database}`);
  console.log(`[AR-MIG] Modo: ${opts.dryRun ? 'DRY-RUN (não grava)' : 'GRAVAÇÃO'}`);
  if (opts.loja) console.log(`[AR-MIG] Loja: ${opts.loja}`);

  const dados = await lerOrigem(src, opts.loja);
  console.log(`[AR-MIG] Lidos: fornecedores=${dados.fornecedores.length} horarios=${dados.horarios.length} params=${dados.params.length} agendamentos=${dados.agendamentos.length} lojas=${dados.lojas.length}`);

  const destPool = await mysql.createPool({
    host: dest.host,
    port: dest.port,
    user: dest.user,
    password: dest.password,
    database: dest.database,
    waitForConnections: true,
    connectionLimit: 3,
    multipleStatements: false,
  });

  const conn = await destPool.getConnection();
  try {
    if (!opts.dryRun) await conn.beginTransaction();

    // 1) Parâmetros
    for (const p of dados.params) {
      await upsertParametro(conn, opts.dryRun, {
        loja_id: digits(p.estab_codigo).slice(0, 14),
        tolerancia_agenda_min: p.tolerancia_atraso_minutos,
        janela_inicio: sqlTime(p.hora_abertura_recebimento) || '08:00:00',
        janela_fim: sqlTime(p.hora_fechamento_recebimento) || '18:00:00',
      }, contadores);
    }

    // 2) Fornecedores (+ tempo médio) — um registro por loja conhecida
    const lojasAlvo = opts.loja ? [opts.loja] : (dados.lojas.length ? dados.lojas : []);
    for (const fe of dados.fornecedores) {
      const cnpj = digits(fe.cnpj).slice(0, 14);
      const tmEstab = fe.tm_estab ? digits(fe.tm_estab).slice(0, 14) : '';
      const tempo = fe.tempo_medio_minutos != null ? Math.round(Number(fe.tempo_medio_minutos)) : null;
      const bases = lojasAlvo.length
        ? lojasAlvo.filter((lj) => !tmEstab || tmEstab === lj || !fe.tm_estab)
        : (tmEstab ? [tmEstab] : []);
      // se não há loja conhecida, pula (precisa de loja_id)
      for (const lj of bases.length ? bases : []) {
        await upsertFornecedor(conn, opts.dryRun, {
          loja_id: lj,
          cnpj,
          nome: '',
          tipo_carga: mapTipoCarga(fe.tipo_mercadoria),
          transportadora: fe.transportadora || '',
          tempo_medio_descarga_min: tempo,
          ativo: fe.ativo !== 0 && fe.ativo !== false,
        }, contadores);
      }
      if (!bases.length) contadores.fornecedor_skip += 1;
    }

    // 3) Agenda recorrente (agrupa dias por loja+cnpj+hora_inicio)
    const agendaMap = new Map();
    for (const h of dados.horarios) {
      const lj = digits(h.estab_codigo).slice(0, 14);
      const cnpj = digits(h.fornecedor_cnpj).slice(0, 14);
      const hora = sqlTime(h.hora_inicio);
      if (!lj || !cnpj || !hora) continue;
      if (h.ativo === 0 || h.ativo === false) continue;
      const key = `${lj}|${cnpj}|${hora}`;
      if (!agendaMap.has(key)) {
        agendaMap.set(key, {
          loja_id: lj,
          fornecedor_cnpj: cnpj,
          fornecedor_nome: '',
          hora,
          dias: new Set(),
          observacao: h.observacoes || '',
          ativo: true,
        });
      }
      const dia = Number(h.dia_semana);
      if (dia >= 1 && dia <= 7) agendaMap.get(key).dias.add(dia);
    }
    for (const ag of agendaMap.values()) {
      await upsertAgenda(conn, opts.dryRun, {
        ...ag,
        dias_semana: [...ag.dias].sort((a, b) => a - b).join(','),
      }, contadores);
    }

    // 4) Cargas + motoristas
    for (const a of dados.agendamentos) {
      const stRaw = a.status && a.status.value ? a.status.value : a.status;
      const checkins = dados.checkinsByAg.get(a.id) || [];
      const devolucoes = dados.devolucoesByAg.get(a.id) || [];
      const logsPy = dados.logsByAg.get(a.id) || [];
      const mapped = mapStatus(stRaw, {
        temCheckin: checkins.length > 0,
        temDevolucao: devolucoes.length > 0,
      });

      if (mapped === 'skip') {
        if (String(stRaw).toUpperCase() === 'CANCELADO') contadores.carga_cancelado += 1;
        else contadores.carga_skip += 1;
        continue;
      }

      const lojaId = digits(a.estab_codigo).slice(0, 14);
      const ck = checkins[checkins.length - 1] || null;
      const dataRef =
        sqlDate(a.data_agendamento) ||
        sqlDate(ck && ck.data_hora_chegada) ||
        sqlDate(a.created_at) ||
        sqlDate(a.data_solicitacao);
      if (!dataRef) {
        contadores.carga_skip += 1;
        continue;
      }

      let agendadoPara = null;
      if (a.data_agendamento && a.hora_agendamento) {
        const h = sqlTime(a.hora_agendamento);
        const d = sqlDate(a.data_agendamento);
        if (d && h) agendadoPara = `${d} ${h}`;
      }

      let statusFinal = mapped;
      let motivoRecusa = '';
      let fotos = null;
      let volRec = null;
      if (devolucoes.length) {
        const dv = devolucoes[devolucoes.length - 1];
        motivoRecusa = String(dv.motivo || '').slice(0, 500);
        fotos = dv.fotos || null;
        if (dv.quantidade_volumes != null) volRec = Math.round(Number(dv.quantidade_volumes));
        // se concluiu com devolução total sem volumes recebidos → recusado
        if (mapped === 'parcial' && volRec === 0) statusFinal = 'recusado';
      }

      const telefone = onlyDigitsPhone(ck ? ck.entregador_telefone : a.telefone_entregador);
      const nomeMot = (ck && ck.entregador_nome) || a.nome_entregador || '';
      const placa = String((ck && ck.placa_veiculo) || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 8);

      if (telefone) {
        await upsertMotorista(conn, opts.dryRun, {
          loja_id: lojaId,
          telefone,
          nome: nomeMot,
          placa,
          transportadora: a.transportadora || '',
          ultimo_em: sqlDateTime(ck && ck.data_hora_chegada),
        }, contadores);
      }

      await upsertCarga(conn, opts.dryRun, {
        agendamento_id: a.id,
        loja_id: lojaId,
        data_ref: dataRef,
        status: statusFinal,
        tipo_carga: mapTipoCarga(a.tipo_mercadoria),
        motorista_nome: nomeMot,
        telefone,
        placa,
        transportadora: a.transportadora || '',
        fornecedor_nome: '',
        fornecedor_cnpj: a.fornecedor_cnpj,
        vol_nf: a.quantidade_volumes != null ? Math.round(Number(a.quantidade_volumes)) : 0,
        vol_rec: volRec,
        chegada_em: sqlDateTime(ck && ck.data_hora_chegada),
        agendado_para: agendadoPara,
        prioridade: !!a.is_encaixe,
        inicio_em: sqlDateTime(a.hora_inicio_conferencia),
        fim_em: sqlDateTime(a.hora_fim_conferencia),
        motivo_recusa: motivoRecusa,
        fotos,
        logs: logsPy.map((l) => ({
          acao: l.tipo_alteracao && l.tipo_alteracao.value ? l.tipo_alteracao.value : l.tipo_alteracao,
          detalhe: [l.observacoes, l.valor_anterior, l.valor_novo].filter(Boolean).join(' | ').slice(0, 500),
          usuario: l.usuario,
          em: l.data_hora,
        })),
      }, contadores);
    }

    // 5) Nomes de fornecedor a partir de sac.fornece (só leitura no SAC)
    await enriquecerNomesViaSac(conn, opts.dryRun, contadores);

    if (!opts.dryRun) await conn.commit();
  } catch (err) {
    if (!opts.dryRun) {
      try { await conn.rollback(); } catch (_e) { /* ignore */ }
    }
    throw err;
  } finally {
    conn.release();
    await destPool.end();
  }

  console.log('[AR-MIG] Contagens:');
  for (const [k, v] of Object.entries(contadores)) {
    console.log(`  ${k}: ${v}`);
  }
  console.log(`[AR-MIG] ${opts.dryRun ? 'Dry-run ok (nada gravado).' : 'Concluído.'}`);
  console.log('[AR-MIG] Nota: ar_carga_nf não preenchido (origem sem chave NF). pedidos/docas/portal/prioridade numérica não migrados.');
  return contadores;
}

async function main() {
  const opts = parseArgs(process.argv);
  applyEnv(loadEnvFile(path.join(ROOT_CONSULTA, '.env')), { overwrite: false });
  const pyEnvPath = process.env.AR_MIG_SOURCE_ENV || DEFAULT_PY_ENV;
  applyEnv(loadEnvFile(pyEnvPath), { overwrite: false });

  try {
    require('dotenv').config({ path: path.join(ROOT_CONSULTA, '.env') });
  } catch (_e) { /* dotenv opcional se já carregamos manualmente */ }

  await migrar(opts);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[AR-MIG] ERRO:', err.message);
    process.exitCode = 1;
  });
}

module.exports = { migrar, mapStatus, mapTipoCarga, parseArgs };

/*
 * ============================================================================
 * Como rodar
 * ----------
 * Na pasta do Consulta NF-e (`C:\consulta_nfe - Desktop`):
 *
 *   node modulos/agenda-recebimento/scripts/migrar-agenda-python.js --dry-run
 *   node modulos/agenda-recebimento/scripts/migrar-agenda-python.js --loja=CNPJDALOJA
 *   node modulos/agenda-recebimento/scripts/migrar-agenda-python.js
 *
 * Variáveis (opcional): AR_MIG_SOURCE_*, AR_MIG_DEST_*, AR_MIG_SOURCE_ENV=caminho\.env
 * Enrich nomes: tenta sac.fornece (mesmo host) ou AR_MIG_SAC_* / DB_* — só SELECT.
 * Reexecução: segura (upserts); não duplica fornecedor/motorista/parametro/carga (via log migracao_python).
 * Não altera nem dropa tabelas ar_*; não escreve no sac.
 */
