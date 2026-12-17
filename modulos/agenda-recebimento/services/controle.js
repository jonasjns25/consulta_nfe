'use strict';

/**
 * Regras de negócio do Controle (fila, chegada, portão, ações).
 */

const nfe = require('../adapters/nfe');
const agendaSvc = require('./agenda');

const STATUS_FILA = new Set(['aguardando', 'em_descarga']);
const STATUS_FINAL = new Set(['concluido', 'parcial', 'recusado']);

/** Máximo de pendências antigas mostradas na fila e no monitor. */
const LIMITE_PENDENTES = 10;
const TIPOS_CARGA = new Set(['S', 'R', 'C', 'H', 'O']);
const DIV_TIPOS = new Set([
  'falta', 'sobra', 'avaria', 'validade', 'produto_errado', 'documento', 'outro'
]);

const CHAMADA_SEGUNDOS = 25;

function dbName() {
  return process.env.CONFNF_DB_NAME || 'confnf';
}

function t(nome) {
  return `\`${dbName()}\`.\`${nome}\``;
}

function dataRefHoje() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
}

/** Minutos desde a meia-noite no fuso da loja. */
function agoraSpMin() {
  const s = new Date().toLocaleTimeString('en-CA', {
    timeZone: 'America/Sao_Paulo',
    hour12: false
  });
  const m = String(s).match(/^(\d{1,2}):(\d{2})/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** TIME do MySQL (string ou Date) → minutos desde a meia-noite. */
function horaMinDe(v) {
  if (v == null) return null;
  let s;
  if (typeof v === 'string') s = v;
  else if (v instanceof Date && !Number.isNaN(v.getTime())) {
    s = `${String(v.getUTCHours()).padStart(2, '0')}:${String(v.getUTCMinutes()).padStart(2, '0')}`;
  } else s = String(v);
  const m = s.match(/^(\d{1,2}):(\d{2})/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** O instante UTC caiu no mesmo dia (fuso da loja) que dataRef? */
function mesmoDiaSp(utcSql, dataRef) {
  if (!utcSql || !dataRef) return false;
  let ms;
  if (utcSql instanceof Date) ms = utcSql.getTime();
  else {
    const s = String(utcSql).trim();
    ms = Date.parse(
      /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(s) && !/[zZ]|[+-]\d{2}:?\d{2}$/.test(s)
        ? s.replace(' ', 'T') + 'Z'
        : s
    );
  }
  if (!Number.isFinite(ms)) return false;
  return new Date(ms).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }) === dataRef;
}

/** DATE/DATETIME → YYYY-MM-DD no fuso da loja (para logs). */
function diaSql(v) {
  if (v == null) return '';
  if (v instanceof Date) {
    return Number.isNaN(v.getTime())
      ? ''
      : v.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
  }
  const m = String(v).match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : String(v).slice(0, 10);
}

function agoraUtcSql() {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

function telefoneDigitos(v) {
  return nfe.soDigitos(v).slice(0, 15);
}

function placaNorm(v) {
  if (v == null) return '';
  const s = String(v).trim();
  if (!s || s === 'undefined' || s === 'null') return '';
  const norm = s.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  // Evita lixo de template `${undefined}` (ex.: FUNDEFIN / UNDEFINE)
  if (!norm || norm.includes('UNDEF')) return '';
  return norm;
}

function parseConferentes(str) {
  return String(str || '')
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean);
}

function joinConferentes(arr) {
  return (Array.isArray(arr) ? arr : [])
    .map((s) => String(s || '').trim())
    .filter(Boolean)
    .join('|');
}

async function garantirParametro(pool, lojaId, matricula) {
  const por = String(matricula || 'sistema').slice(0, 20);
  const [rows] = await pool.query(
    `SELECT * FROM ${t('ar_parametro')} WHERE loja_id = ? LIMIT 1`,
    [lojaId]
  );
  if (!rows || !rows[0]) {
    await pool.query(
      `INSERT INTO ${t('ar_parametro')}
        (loja_id, criado_em, atualizado_em, criado_por, atualizado_por)
       VALUES (?, UTC_TIMESTAMP(), UTC_TIMESTAMP(), ?, ?)`,
      [lojaId, por, por]
    );
  }
  // Seed conferentes padrão se a loja ainda não tiver nenhum
  const [[{ nConf }]] = await pool.query(
    `SELECT COUNT(*) AS nConf FROM ${t('ar_conferente')} WHERE loja_id = ?`,
    [lojaId]
  );
  if (!Number(nConf)) {
    let ordem = 1;
    for (const nome of ['Rafael', 'José', 'Ana']) {
      await pool.query(
        `INSERT INTO ${t('ar_conferente')}
          (loja_id, nome, ativo, ordem_exibicao, criado_em, atualizado_em, criado_por, atualizado_por)
         VALUES (?, ?, 1, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP(), ?, ?)`,
        [lojaId, nome, ordem, por, por]
      );
      ordem += 1;
    }
  }
  const [again] = await pool.query(
    `SELECT * FROM ${t('ar_parametro')} WHERE loja_id = ? LIMIT 1`,
    [lojaId]
  );
  return again[0];
}

async function registrarLog(pool, { lojaId, cargaId, acao, detalhe, usuarioId }) {
  await pool.query(
    `INSERT INTO ${t('ar_carga_log')}
      (loja_id, carga_id, acao, detalhe, usuario_id, em)
     VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP())`,
    [
      lojaId,
      cargaId,
      String(acao || '').slice(0, 80),
      String(detalhe || '').slice(0, 500),
      String(usuarioId || '').slice(0, 20)
    ]
  );
}

async function proximarOrdem(pool, lojaId, dataRef) {
  const [[row]] = await pool.query(
    `SELECT COALESCE(MAX(ordem), 0) + 1 AS prox FROM ${t('ar_carga')}
     WHERE loja_id = ? AND data_ref = ?`,
    [lojaId, dataRef]
  );
  return Number(row.prox) || 1;
}

async function chaveJaUsada(pool, chave) {
  if (!chave || chave.length !== 44) return null;
  const [rows] = await pool.query(
    `SELECT nf.carga_id, c.ordem, c.status, c.data_ref
     FROM ${t('ar_carga_nf')} nf
     JOIN ${t('ar_carga')} c ON c.id = nf.carga_id
     WHERE nf.chave = ? LIMIT 1`,
    [chave]
  );
  return rows && rows[0] ? rows[0] : null;
}

async function duplicataFilaAtiva(pool, lojaId, { telefone, placa, excluirCargaId, dataRef }) {
  const tel = telefoneDigitos(telefone);
  const pl = placaNorm(placa);
  const params = [lojaId];
  // Só bloqueia duplicata do MESMO dia: registro esquecido em data anterior
  // não pode travar a chegada de hoje (use "Finalizar pendências" para limpar).
  let sql = `SELECT id, ordem, status, telefone, placa, motorista_nome, data_ref FROM ${t('ar_carga')}
    WHERE loja_id = ? AND status IN ('aguardando','em_descarga') AND dia_encerrado = 0`;
  if (dataRef) {
    sql += ' AND data_ref = ?';
    params.push(dataRef);
  }
  if (excluirCargaId) {
    sql += ' AND id <> ?';
    params.push(excluirCargaId);
  }
  const [rows] = await pool.query(sql, params);
  for (const r of rows || []) {
    if (tel && telefoneDigitos(r.telefone) === tel) {
      return { tipo: 'telefone', carga: r };
    }
    if (pl && placaNorm(r.placa) === pl) {
      return { tipo: 'placa', carga: r };
    }
  }
  return null;
}

async function upsertMotorista(pool, lojaId, { telefone, nome, placa, transportadora }, matricula) {
  const tel = telefoneDigitos(telefone);
  if (!tel) return;
  const por = String(matricula || '').slice(0, 20);
  const [exist] = await pool.query(
    `SELECT id FROM ${t('ar_motorista')} WHERE loja_id = ? AND telefone = ? LIMIT 1`,
    [lojaId, tel]
  );
  if (exist && exist[0]) {
    await pool.query(
      `UPDATE ${t('ar_motorista')} SET
        nome = IF(? <> '', ?, nome),
        placa = IF(? <> '', ?, placa),
        transportadora = IF(? <> '', ?, transportadora),
        usos = usos + 1,
        ultimo_em = UTC_TIMESTAMP(),
        atualizado_em = UTC_TIMESTAMP(),
        atualizado_por = ?
       WHERE id = ?`,
      [
        nome || '', nome || '',
        placaNorm(placa), placaNorm(placa),
        transportadora || '', transportadora || '',
        por,
        exist[0].id
      ]
    );
  } else {
    await pool.query(
      `INSERT INTO ${t('ar_motorista')}
        (loja_id, telefone, nome, placa, transportadora, usos, ultimo_em,
         ativo, criado_em, atualizado_em, criado_por, atualizado_por)
       VALUES (?, ?, ?, ?, ?, 1, UTC_TIMESTAMP(), 1, UTC_TIMESTAMP(), UTC_TIMESTAMP(), ?, ?)`,
      [lojaId, tel, nome || '', placaNorm(placa), transportadora || '', por, por]
    );
  }
}

async function upsertFornecedor(pool, lojaId, { cnpj, nome, tipoCarga, transportadora }, matricula) {
  const c = nfe.soDigitos(cnpj).slice(0, 14);
  if (!c) return;
  const por = String(matricula || '').slice(0, 20);
  const tipo = TIPOS_CARGA.has(tipoCarga) ? tipoCarga : 'S';
  const [exist] = await pool.query(
    `SELECT id FROM ${t('ar_fornecedor')} WHERE loja_id = ? AND cnpj = ? LIMIT 1`,
    [lojaId, c]
  );
  if (exist && exist[0]) {
    await pool.query(
      `UPDATE ${t('ar_fornecedor')} SET
        nome = IF(? <> '', ?, nome),
        tipo_carga = ?,
        transportadora = IF(? <> '', ?, transportadora),
        usos = usos + 1,
        ultimo_em = UTC_TIMESTAMP(),
        atualizado_em = UTC_TIMESTAMP(),
        atualizado_por = ?
       WHERE id = ?`,
      [nome || '', nome || '', tipo, transportadora || '', transportadora || '', por, exist[0].id]
    );
  } else {
    await pool.query(
      `INSERT INTO ${t('ar_fornecedor')}
        (loja_id, cnpj, nome, tipo_carga, transportadora, usos, ultimo_em,
         ativo, criado_em, atualizado_em, criado_por, atualizado_por)
       VALUES (?, ?, ?, ?, ?, 1, UTC_TIMESTAMP(), 1, UTC_TIMESTAMP(), UTC_TIMESTAMP(), ?, ?)`,
      [lojaId, c, nome || '', tipo, transportadora || '', por, por]
    );
  }
}

async function buscarMotorista(pool, lojaId, telefone) {
  const tel = telefoneDigitos(telefone);
  if (tel.length < 10) return null;
  const [rows] = await pool.query(
    `SELECT telefone, nome, placa, transportadora FROM ${t('ar_motorista')}
     WHERE loja_id = ? AND telefone = ? AND ativo = 1 LIMIT 1`,
    [lojaId, tel]
  );
  return rows && rows[0] ? rows[0] : null;
}

async function listarNfs(pool, cargaId) {
  const [rows] = await pool.query(
    `SELECT id, chave, numero, serie, cnpj, volumes, valor_nf, sefaz_situacao, sefaz_label
     FROM ${t('ar_carga_nf')} WHERE carga_id = ? ORDER BY id`,
    [cargaId]
  );
  return (rows || []).map((r) => {
    const semChave = String(r.sefaz_situacao || '') === 'sem_chave'
      || (r.chave && /^0{20}/.test(r.chave));
    return {
      ...r,
      sem_chave: Boolean(semChave),
      links: (!semChave && r.chave && nfe.validarChave(r.chave).ok)
        ? nfe.linksDocumento(r.chave)
        : null
    };
  });
}

async function listarLogs(pool, cargaId) {
  const [rows] = await pool.query(
    `SELECT acao, detalhe, usuario_id, em FROM ${t('ar_carga_log')}
     WHERE carga_id = ? ORDER BY em ASC, id ASC`,
    [cargaId]
  );
  return rows || [];
}

function mapCarga(row, nfs, extras = {}) {
  return {
    id: row.id,
    ordem: row.ordem,
    status: row.status,
    tipo_carga: row.tipo_carga,
    motorista_nome: row.motorista_nome,
    telefone: row.telefone,
    placa: row.placa,
    transportadora: row.transportadora,
    fornecedor_nome: row.fornecedor_nome,
    fornecedor_cnpj: row.fornecedor_cnpj,
    vol_nf: row.vol_nf,
    vol_rec: row.vol_rec,
    chegada_em: row.chegada_em,
    agenda_id: row.agenda_id,
    agendado_para: row.agendado_para,
    prioridade: Boolean(row.prioridade),
    justificativa_prioridade: row.justificativa_prioridade,
    prioridade_em: row.prioridade_em,
    chamada_em: row.chamada_em,
    chamadas: row.chamadas,
    whatsapp_em: row.whatsapp_em,
    inicio_em: row.inicio_em,
    fim_em: row.fim_em,
    conferentes: parseConferentes(row.conferentes),
    divergencia: Boolean(row.divergencia),
    div_tipos: String(row.div_tipos || '').split('|').filter(Boolean),
    div_obs: row.div_obs || '',
    motivo_recusa: row.motivo_recusa || '',
    checkin_em: row.checkin_em || null,
    sefaz_pendente: Boolean(row.sefaz_pendente),
    dia_encerrado: Boolean(row.dia_encerrado),
    data_ref: diaSql(row.data_ref),
    nfs: nfs || [],
    ...extras
  };
}

async function carregarCarga(pool, lojaId, cargaId) {
  const [rows] = await pool.query(
    `SELECT * FROM ${t('ar_carga')} WHERE loja_id = ? AND id = ? LIMIT 1`,
    [lojaId, cargaId]
  );
  if (!rows || !rows[0]) return null;
  const nfs = await listarNfs(pool, cargaId);
  return mapCarga(rows[0], nfs);
}

/**
 * Pendências de dias anteriores sem check-in: passada a janela do dia, viram
 * nao_compareceu (o motorista precisa reagendar). Rodada de forma lazy no listarDia.
 */
async function expirarPendenciasAntigas(pool, lojaId, param) {
  const hoje = dataRefHoje();
  const limite = horaMinDe(param && param.janela_inicio);
  const agora = agoraSpMin();
  const tol = Math.max(0, Number(param && param.tolerancia_agenda_min) || 0);
  if (limite == null || agora == null || agora <= limite + tol) {
    return { ok: true, expiradas: 0, pulado: true };
  }

  const [rows] = await pool.query(
    `SELECT id, ordem, data_ref, checkin_em FROM ${t('ar_carga')}
     WHERE loja_id = ? AND data_ref < ? AND dia_encerrado = 0
       AND status = 'aguardando'`,
    [lojaId, hoje]
  );
  const cargas = (rows || []).filter((c) => !mesmoDiaSp(c.checkin_em, hoje));
  if (!cargas.length) return { ok: true, expiradas: 0, pulado: false };

  const ids = cargas.map((c) => c.id);
  const placeholders = ids.map(() => '?').join(',');
  await pool.query(
    `UPDATE ${t('ar_carga')}
     SET status = 'nao_compareceu', fim_em = UTC_TIMESTAMP(),
         dia_encerrado = 1, atualizado_em = UTC_TIMESTAMP(), atualizado_por = 'sistema'
     WHERE loja_id = ? AND id IN (${placeholders})`,
    [lojaId, ...ids]
  );

  for (const c of cargas) {
    await registrarLog(pool, {
      lojaId,
      cargaId: c.id,
      acao: 'Pendência expirou sem check-in',
      detalhe: `Dia ${diaSql(c.data_ref)} · ordem ${String(c.ordem).padStart(2, '0')} → não compareceu`,
      usuarioId: 'sistema'
    });
  }

  return { ok: true, expiradas: ids.length, pulado: false, ids };
}

/**
 * Carrega em aberto de dias ANTERIORES: ainda aguardam (ou descarregam) e o dia
 * não foi encerrado. Elas mantêm a prioridade e são chamadas antes da fila do dia.
 */
async function listarPendentesAnteriores(pool, lojaId, dataRef, limite) {
  const dia = dataRef || dataRefHoje();
  const lim = Number.isFinite(limite) && limite > 0 ? Math.floor(limite) : 0;
  const params = [lojaId, dia];
  let sql = `SELECT * FROM ${t('ar_carga')}
     WHERE loja_id = ? AND data_ref < ? AND dia_encerrado = 0
       AND status IN ('aguardando','em_descarga')
     ORDER BY data_ref ASC, ordem ASC`;
  if (lim) {
    sql += ' LIMIT ?';
    params.push(lim);
  }
  const [rows] = await pool.query(sql, params);
  const out = [];
  for (const row of rows || []) {
    const nfs = await listarNfs(pool, row.id);
    out.push(mapCarga(row, nfs));
  }
  return out;
}

/** Existe pendência anterior (em aberto, dia não encerrado) para este telefone/placa? */
async function temPendenciaAnterior(pool, lojaId, { telefone, placa }) {
  const tel = telefoneDigitos(telefone);
  const pl = placaNorm(placa);
  if (!tel && !pl) return null;
  const [rows] = await pool.query(
    `SELECT id, ordem, data_ref, telefone, placa, motorista_nome FROM ${t('ar_carga')}
     WHERE loja_id = ? AND data_ref < ? AND dia_encerrado = 0
       AND status IN ('aguardando','em_descarga')`,
    [lojaId, dataRefHoje()]
  );
  for (const r of rows || []) {
    if (tel && telefoneDigitos(r.telefone) === tel) return r;
    if (pl && placaNorm(r.placa) === pl) return r;
  }
  return null;
}

/**
 * Check-in de pendência de dia anterior: confirma a presença do motorista no
 * primeiro horário. Dentro da janela marca checkin_em; fora dela recusa.
 */
async function checkinPendente(pool, { lojaId, matricula, id }) {
  const carga = await carregarCarga(pool, lojaId, id);
  if (!carga) return { ok: false, status: 404, erro: 'Carga não encontrada.' };

  const hoje = dataRefHoje();
  if (String(carga.data_ref) >= hoje) {
    return { ok: false, status: 400, erro: 'Esta carga não é pendência de dia anterior.' };
  }
  if (!STATUS_FILA.has(carga.status) || carga.dia_encerrado) {
    return { ok: false, status: 400, erro: 'Só há check-in em pendência ainda em aberto.' };
  }
  if (carga.status === 'em_descarga') {
    return { ok: true, ja_descarga: true, carga };
  }

  const param = await garantirParametro(pool, lojaId, matricula);
  const limite = horaMinDe(param.janela_inicio);
  const agora = agoraSpMin();
  const tol = Math.max(0, Number(param.tolerancia_agenda_min) || 0);
  if (limite != null && agora != null && agora > limite + tol) {
    const hhmm = `${String(Math.floor(limite / 60)).padStart(2, '0')}:${String(limite % 60).padStart(2, '0')}`;
    return {
      ok: false,
      status: 409,
      fora_da_janela: true,
      erro: `Check-in de pendência só até ${hhmm} + ${tol} min. Fora disso, finalize a pendência e agende de novo.`
    };
  }

  const por = String(matricula || '').slice(0, 20);
  await pool.query(
    `UPDATE ${t('ar_carga')}
     SET checkin_em = UTC_TIMESTAMP(), atualizado_em = UTC_TIMESTAMP(), atualizado_por = ?
     WHERE id = ? AND loja_id = ?`,
    [por, carga.id, lojaId]
  );
  await registrarLog(pool, {
    lojaId,
    cargaId: carga.id,
    acao: 'Confirmou presença da pendência',
    detalhe: `Pendência de ${diaSql(carga.data_ref)}, ordem ${String(carga.ordem).padStart(2, '0')}`,
    usuarioId: matricula
  });

  return {
    ok: true,
    checkin_em: agoraUtcSql(),
    carga: await carregarCarga(pool, lojaId, carga.id)
  };
}

function ordenarFila(lista) {
  const prioridade = [];
  const comuns = [];
  for (let i = 0; i < lista.length; i += 1) {
    const item = lista[i];
    if (!item || String(item.status) !== 'aguardando') continue;
    if (item.prioridade) prioridade.push(item);
    else comuns.push(item);
  }
  prioridade.sort((a, b) =>
    String(a.prioridade_em || '').localeCompare(String(b.prioridade_em || ''))
  );
  comuns.sort((a, b) => Number(a.ordem) - Number(b.ordem));
  return prioridade.concat(comuns);
}

async function listarDia(pool, lojaId, dataRef) {
  const dia = dataRef || dataRefHoje();
  const param = await garantirParametro(pool, lojaId, 'sistema');

  // Pendências de dias anteriores sem check-in expiram após a janela do dia
  try {
    await expirarPendenciasAntigas(pool, lojaId, param);
  } catch (err) {
    console.error('[AR] expirar pendências:', err.message || err);
  }

  // Não compareceu (lazy): após janela do dia ou em data passada
  try {
    await agendaSvc.marcarNaoCompareceu(pool, {
      lojaId,
      matricula: 'sistema',
      dataRef: dia,
      param
    });
  } catch (err) {
    console.error('[AR] marcar nao_compareceu:', err.message || err);
  }

  const [cargasRows] = await pool.query(
    `SELECT * FROM ${t('ar_carga')}
     WHERE loja_id = ? AND data_ref = ? AND dia_encerrado = 0
     ORDER BY ordem ASC`,
    [lojaId, dia]
  );
  const cargas = [];
  for (const row of cargasRows || []) {
    const nfs = await listarNfs(pool, row.id);
    cargas.push(mapCarga(row, nfs));
  }

  let agendados = [];
  try {
    agendados = await agendaSvc.enriquecerDoDia(pool, lojaId, dia, cargas, param);
  } catch (err) {
    console.error('[AR] agenda do dia:', err.message || err);
    agendados = [];
  }

  const emDescarga = cargas.filter((c) => c.status === 'em_descarga');
  const fila = ordenarFila(cargas);

  // Pendências de dias anteriores: mesma carga/ordem, mas chamadas antes da fila do dia.
  let pendentes = [];
  try {
    pendentes = await listarPendentesAnteriores(pool, lojaId, dia, LIMITE_PENDENTES);
  } catch (err) {
    console.error('[AR] pendentes anteriores:', err.message || err);
    pendentes = [];
  }
  pendentes.forEach((p) => {
    p.checkin_ok = mesmoDiaSp(p.checkin_em, dia);
  });
  const horaMin = horaMinDe(param.janela_inicio);
  const agoraMin = agoraSpMin();
  const checkinLimiteMin = horaMin == null
    ? null
    : horaMin + Math.max(0, Number(param.tolerancia_agenda_min) || 0);
  const possoCheckin = checkinLimiteMin == null || agoraMin == null || agoraMin <= checkinLimiteMin;

  const finalizados = cargas
    .filter((c) => STATUS_FINAL.has(c.status))
    .sort((a, b) => String(b.fim_em || '').localeCompare(String(a.fim_em || '')));

  const [confRows] = await pool.query(
    `SELECT id, nome, ativo, ordem_exibicao,
            turno_inicio, turno_fim, almoco_inicio, almoco_fim
     FROM ${t('ar_conferente')}
     WHERE loja_id = ? AND ativo = 1 ORDER BY ordem_exibicao ASC, nome ASC`,
    [lojaId]
  );

  const ocupados = new Set();
  for (const c of emDescarga) {
    for (const nome of c.conferentes) ocupados.add(nome);
  }
  const hhmm = (v) => {
    if (v == null) return '';
    if (typeof v === 'string') {
      const m = v.match(/^(\d{1,2}):(\d{2})/);
      return m ? `${String(m[1]).padStart(2, '0')}:${m[2]}` : v.slice(0, 5);
    }
    if (v instanceof Date && !Number.isNaN(v.getTime())) {
      return `${String(v.getUTCHours()).padStart(2, '0')}:${String(v.getUTCMinutes()).padStart(2, '0')}`;
    }
    return String(v).slice(0, 5);
  };
  const conferentes = (confRows || []).map((r) => ({
    id: r.id,
    nome: r.nome,
    ocupado: ocupados.has(r.nome),
    carga_id: emDescarga.find((c) => c.conferentes.includes(r.nome))?.id || null,
    turno_inicio: hhmm(r.turno_inicio) || '08:00',
    turno_fim: hhmm(r.turno_fim) || '18:00',
    almoco_inicio: hhmm(r.almoco_inicio) || '12:00',
    almoco_fim: hhmm(r.almoco_fim) || '13:00'
  }));

  const capacidade = Number(param.capacidade_portao) || 1;
  const portaoCheio = emDescarga.length >= capacidade;

  const agoraMs = Date.now();
  const esperaDe = (c) => {
    if (!c.chegada_em) return 0;
    const ini = Date.parse(c.chegada_em);
    if (!Number.isFinite(ini)) return 0;
    // Em fila (sem início): espera até agora; após início: chegada→início
    const ate =
      c.status === 'aguardando' || !c.inicio_em
        ? agoraMs
        : Date.parse(c.inicio_em);
    if (!Number.isFinite(ate)) return 0;
    return Math.max(0, ate - ini);
  };
  const comEspera = cargas.filter(
    (c) =>
      c.chegada_em &&
      (c.status === 'aguardando' ||
        c.status === 'em_descarga' ||
        c.status === 'concluido' ||
        c.status === 'parcial' ||
        c.status === 'recusado')
  );
  const esperaMediaMs = comEspera.length
    ? Math.round(comEspera.reduce((s, c) => s + esperaDe(c), 0) / comEspera.length)
    : 0;
  const maiorEsperaMs = comEspera.reduce((m, c) => Math.max(m, esperaDe(c)), 0);

  const numeros = {
    recebidos: cargas.filter((c) => c.status !== 'agendado' && c.status !== 'nao_compareceu').length,
    fila: fila.length,
    descarga: emDescarga.length,
    concluidos: cargas.filter((c) => c.status === 'concluido' || c.status === 'parcial').length,
    recusados: cargas.filter((c) => c.status === 'recusado').length,
    prioridade: fila.filter((c) => c.prioridade).length,
    sefaz_pendente: cargas.filter((c) => c.sefaz_pendente).length,
    divergencia: cargas.filter((c) => c.divergencia).length,
    espera_media_ms: esperaMediaMs,
    maior_espera_ms: maiorEsperaMs
  };

  const proxOrdem = await proximarOrdem(pool, lojaId, dia);

  return {
    data_ref: dia,
    numeros,
    parametros: {
      espera_atencao_min: param.espera_atencao_min,
      espera_critico_min: param.espera_critico_min,
      descarga_atencao_min: param.descarga_atencao_min,
      descarga_critico_min: param.descarga_critico_min,
      tolerancia_agenda_min: param.tolerancia_agenda_min == null ? 30 : Number(param.tolerancia_agenda_min),
      janela_inicio: param.janela_inicio,
      janela_fim: param.janela_fim,
      capacidade_portao: capacidade,
      voz_monitor: param.voz_monitor == null ? 1 : Number(param.voz_monitor),
      chamada_carga_id: param.chamada_carga_id,
      chamada_ate: param.chamada_ate
    },
    portao: {
      ocupado: portaoCheio,
      capacidade,
      em_descarga: emDescarga,
      livre_slots: Math.max(0, capacidade - emDescarga.length)
    },
    fila,
    pendentes,
    pendentes_checkin: {
      permitido: possoCheckin,
      limite: checkinLimiteMin,
      agora: agoraMin
    },
    checkin_hoje: dataRefHoje(),
    finalizados,
    agendados,
    conferentes,
    proxima_ordem: proxOrdem
  };
}

async function registrarChegada(pool, ctx) {
  const {
    lojaId,
    matricula,
    body,
    getPool,
    estab
  } = ctx;

  const telefone = telefoneDigitos(body.telefone);
  const nome = String(body.motorista_nome || body.motorista || '').trim();
  const placa = placaNorm(body.placa);
  const transportadora = String(body.transportadora || '').trim().slice(0, 120);
  let fornecedor = String(body.fornecedor_nome || body.fornecedor || '').trim().slice(0, 120);
  let fornecedorCnpj = nfe.soDigitos(body.fornecedor_cnpj || body.cnpj || '').slice(0, 14);
  const tipo = TIPOS_CARGA.has(String(body.tipo_carga || body.tipo || '').toUpperCase())
    ? String(body.tipo_carga || body.tipo).toUpperCase()
    : 'S';
  const prioridade = Boolean(body.prioridade);
  const justificativa = String(body.justificativa_prioridade || body.justificativa || '').trim().slice(0, 500);
  const nfsIn = Array.isArray(body.nfs) ? body.nfs : [];

  if (telefone.length < 10 || telefone.length > 11) {
    return { ok: false, status: 400, erro: 'Informe o telefone com DDD (10 ou 11 dígitos).' };
  }
  if (!nome) return { ok: false, status: 400, erro: 'Informe o nome do motorista.' };
  if (!nfsIn.length) return { ok: false, status: 400, erro: 'Informe pelo menos uma NF-e.' };

  if (prioridade && !justificativa) {
    return { ok: false, status: 400, erro: 'Prioridade exige justificativa.' };
  }

  const nfsNorm = [];
  const chavesNoLote = new Set();
  let sefazPendente = false;
  for (const item of nfsIn) {
    const chave = nfe.normalizarChave(item.chave || '');
    const numero = String(item.numero || '').trim().slice(0, 12);
    if (!chave && !numero) {
      return { ok: false, status: 400, erro: 'Cada NF precisa de chave ou número.' };
    }
    if (chave) {
      const v = nfe.validarChave(chave);
      if (!v.ok) return { ok: false, status: 400, erro: v.erro };
      if (chavesNoLote.has(chave)) {
        return {
          ok: false,
          status: 409,
          erro: `NF-e ${chave} repetida na mesma chegada.`
        };
      }
      chavesNoLote.add(chave);
      const usada = await chaveJaUsada(pool, chave);
      if (usada) {
        return {
          ok: false,
          status: 409,
          erro: `NF-e ${chave} já registrada (ordem ${String(usada.ordem).padStart(2, '0')}, ${usada.data_ref}).`
        };
      }
      // Bloqueio SEFAZ no servidor (não confiar só no bipar do front)
      let situacao = String(
        item.sefaz_situacao || (item.sefaz && item.sefaz.situacao) || ''
      ).toLowerCase();
      let label = item.sefaz_label || (item.sefaz && item.sefaz.label) || null;
      if (situacao === 'cancelada' || situacao === 'denegada') {
        return {
          ok: false,
          status: 422,
          erro: `NF-e ${label || situacao} na SEFAZ — não pode ser registrada.`,
          bloqueado: true
        };
      }
      if (typeof getPool === 'function') {
        const sefaz = await nfe.consultarSefazStatus(
          getPool,
          chave,
          nfe.soDigitos(estab) || lojaId
        );
        if (sefaz.bloqueia) {
          return {
            ok: false,
            status: 422,
            erro: sefaz.motivoBloqueio || `NF-e ${sefaz.label || 'bloqueada'} na SEFAZ.`,
            bloqueado: true,
            sefaz
          };
        }
        if (sefaz.pendente) sefazPendente = true;
        if (sefaz.situacao) situacao = sefaz.situacao;
        if (sefaz.label) label = sefaz.label;
        item.sefaz_situacao = situacao || item.sefaz_situacao;
        item.sefaz_label = label || item.sefaz_label;
      }
    }
    if (item.sefaz_pendente) sefazPendente = true;
    if (!fornecedor && item.emitente) fornecedor = String(item.emitente).slice(0, 120);
    if (!fornecedorCnpj && item.cnpj) fornecedorCnpj = nfe.soDigitos(item.cnpj).slice(0, 14);
    let chaveFinal = chave;
    if (!chaveFinal) {
      // CHAR(44) UNIQUE — placeholder só dígitos para NF digitada sem chave
      const seed = `${Date.now()}${Math.floor(Math.random() * 1e12)}${nfsNorm.length}`;
      chaveFinal = (`00000000000000000000000000000000000000000000${seed}`).slice(-44);
    }
    nfsNorm.push({
      chave: chaveFinal,
      sem_chave: !chave,
      numero: numero || (chave ? nfe.extrairPreviewChave(chave).numero : ''),
      serie: String(item.serie || '').slice(0, 5),
      cnpj: nfe.soDigitos(item.cnpj || '').slice(0, 14),
      volumes: Math.max(0, parseInt(item.volumes != null ? item.volumes : item.vol, 10) || 0),
      valor_nf: item.valor_nf != null ? Number(item.valor_nf) : null,
      sefaz_situacao: item.sefaz_situacao || (item.sefaz && item.sefaz.situacao) || null,
      sefaz_label: item.sefaz_label || (item.sefaz && item.sefaz.label) || null
    });
  }

  if (!fornecedor) return { ok: false, status: 400, erro: 'Informe o fornecedor.' };

  const dup = await duplicataFilaAtiva(pool, lojaId, { telefone, placa, dataRef: dataRefHoje() });
  if (dup) {
    const quem = dup.carga.motorista_nome || 'Esse motorista';
    const onde = dup.carga.status === 'aguardando' ? 'na fila' : 'descarregando';
    return {
      ok: false,
      status: 409,
      erro: dup.tipo === 'telefone'
        ? `${quem} já está ${onde}, ordem ${String(dup.carga.ordem).padStart(2, '0')}.`
        : `A placa ${dup.carga.placa} já está ${onde}, ordem ${String(dup.carga.ordem).padStart(2, '0')}.`
    };
  }

  // Pendência de dia anterior: em vez de registrar de novo, o motorista faz o
  // check-in na carga que já existe (mantém a ordem dele).
  const pend = await temPendenciaAnterior(pool, lojaId, { telefone, placa });
  if (pend) {
    return {
      ok: false,
      status: 409,
      erro: pend.placa
        ? `A placa ${pend.placa} tem pendência de ${diaSql(pend.data_ref)} (ordem ${String(pend.ordem).padStart(2, '0')}). Faça o check-in no Controle.`
        : `${pend.motorista_nome || 'Esse motorista'} tem pendência de ${diaSql(pend.data_ref)} (ordem ${String(pend.ordem).padStart(2, '0')}). Faça o check-in no Controle.`,
      pendente: { id: pend.id, ordem: pend.ordem, data_ref: diaSql(pend.data_ref) }
    };
  }

  const volNf = nfsNorm.reduce((s, x) => s + (x.volumes || 0), 0)
    || Math.max(0, parseInt(body.vol_nf, 10) || 0);
  const dataRef = dataRefHoje();
  const ordem = await proximarOrdem(pool, lojaId, dataRef);
  const por = String(matricula || '').slice(0, 20);

  let chegadaEm = agoraUtcSql();
  if (body.hora) {
    const [hh, mm] = String(body.hora).split(':').map((x) => parseInt(x, 10));
    if (Number.isFinite(hh) && Number.isFinite(mm)) {
      // Horário informado = horário de São Paulo no dia de hoje
      const hm = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
      const asSp = new Date(`${dataRef}T${hm}:00-03:00`);
      if (!Number.isNaN(asSp.getTime())) {
        chegadaEm = asSp.toISOString().slice(0, 19).replace('T', ' ');
      }
    }
  }
  if (body.chegada_em) {
    const d = new Date(body.chegada_em);
    if (!Number.isNaN(d.getTime())) {
      chegadaEm = d.toISOString().slice(0, 19).replace('T', ' ');
    }
  }

  // Liga à agenda: botão Chegou (agenda_id) ou auto (mesmo fornecedor, ≤ 3 h)
  let agendaId = body.agenda_id ? Number(body.agenda_id) : null;
  let agendadoPara = null;
  try {
    const param = await garantirParametro(pool, lojaId, matricula);
    const [cargaAgRows] = await pool.query(
      `SELECT id, agenda_id, status, chegada_em, fornecedor_nome, fornecedor_cnpj
       FROM ${t('ar_carga')}
       WHERE loja_id = ? AND data_ref = ? AND dia_encerrado = 0`,
      [lojaId, dataRef]
    );
    const cargasAg = (cargaAgRows || []).map((r) => ({
      id: r.id,
      agenda_id: r.agenda_id,
      status: r.status,
      chegada_em: r.chegada_em,
      fornecedor_nome: r.fornecedor_nome,
      fornecedor_cnpj: r.fornecedor_cnpj
    }));
    const agendados = await agendaSvc.enriquecerDoDia(
      pool, lojaId, dataRef, cargasAg, param
    );
    const chegadaMs = agendaSvc.parseUtcMs(chegadaEm);
    const match = agendaSvc.resolverMatch(agendados, {
      agendaId,
      fornecedorNome: fornecedor,
      fornecedorCnpj,
      chegadaMs
    });
    if (match) {
      agendaId = Number(match.id);
      agendadoPara = match.agendado_para
        || agendaSvc.agendadoParaUtcSql(dataRef, match.hora);
    } else if (agendaId) {
      const ag = await agendaSvc.buscarPorId(pool, lojaId, agendaId);
      if (ag) agendadoPara = agendaSvc.agendadoParaUtcSql(dataRef, ag.hora);
    }
  } catch (err) {
    console.error('[AR] match agenda na chegada:', err.message || err);
  }

  const conn = await pool.getConnection();
  let cargaId;
  try {
    await conn.beginTransaction();
    const [ins] = await conn.query(
      `INSERT INTO ${t('ar_carga')}
        (loja_id, doca_id, data_ref, ordem, status, tipo_carga,
         motorista_nome, telefone, placa, transportadora,
         fornecedor_nome, fornecedor_cnpj, vol_nf, chegada_em,
         agenda_id, agendado_para, prioridade, justificativa_prioridade, prioridade_em,
         sefaz_pendente, criado_em, atualizado_em, criado_por, atualizado_por)
       VALUES (?, 1, ?, ?, 'aguardando', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
               UTC_TIMESTAMP(), UTC_TIMESTAMP(), ?, ?)`,
      [
        lojaId,
        dataRef,
        ordem,
        tipo,
        nome,
        telefone,
        placa,
        transportadora,
        fornecedor,
        fornecedorCnpj,
        volNf,
        chegadaEm,
        agendaId || null,
        agendadoPara,
        prioridade ? 1 : 0,
        prioridade ? justificativa : '',
        prioridade ? agoraUtcSql() : null,
        sefazPendente ? 1 : 0,
        por,
        por
      ]
    );
    cargaId = ins.insertId;

    for (const nf of nfsNorm) {
      await conn.query(
        `INSERT INTO ${t('ar_carga_nf')}
          (loja_id, carga_id, chave, numero, serie, cnpj, volumes, valor_nf,
           sefaz_situacao, sefaz_label, criado_em, atualizado_em, criado_por, atualizado_por)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP(), ?, ?)`,
        [
          lojaId,
          cargaId,
          nf.chave,
          nf.numero,
          nf.serie,
          nf.cnpj,
          nf.volumes,
          nf.valor_nf,
          nf.sem_chave ? 'sem_chave' : nf.sefaz_situacao,
          nf.sem_chave ? 'Digitada sem chave' : nf.sefaz_label,
          por,
          por
        ]
      );
    }

    await conn.commit();
  } catch (err) {
    try { await conn.rollback(); } catch (_e) { /* ignore */ }
    conn.release();
    if (err && err.code === 'ER_DUP_ENTRY') {
      return { ok: false, status: 409, erro: 'Nota fiscal já registrada na fila.' };
    }
    throw err;
  }
  conn.release();

  await registrarLog(pool, {
    lojaId,
    cargaId,
    acao: 'Registrou a chegada',
    detalhe: `${nfsNorm.length} NF-e (${nfsNorm.map((n) => n.numero).filter(Boolean).join(', ')})`,
    usuarioId: matricula
  });

  await upsertMotorista(pool, lojaId, { telefone, nome, placa, transportadora }, matricula);
  await upsertFornecedor(pool, lojaId, {
    cnpj: fornecedorCnpj,
    nome: fornecedor,
    tipoCarga: tipo,
    transportadora
  }, matricula);

  const carga = await carregarCarga(pool, lojaId, cargaId);
  return { ok: true, carga };
}

function lojaNomeWhatsApp(fallback) {
  const env = String(process.env.AR_LOJA_NOME || process.env.AR_LOJA || '').trim();
  if (env) return env;
  const fb = String(fallback || '').trim();
  if (fb && !/^todas as lojas$/i.test(fb) && !/^loja$/i.test(fb)) return fb;
  return 'Hiper Neto';
}

function placaFmtWhatsApp(placa) {
  const p = placaNorm(placa);
  if (!p) return '';
  if (/^[A-Z]{3}\d[A-Z]\d{2}$/.test(p)) return p; // Mercosul
  if (/^[A-Z]{3}\d{4}$/.test(p)) return `${p.slice(0, 3)}-${p.slice(3)}`;
  return p;
}

function mensagemWhatsApp(carga, lojaNome) {
  const loja = lojaNomeWhatsApp(lojaNome);
  const ordem = String(carga.ordem != null ? carga.ordem : '').padStart(2, '0');
  const nomeCompleto = String(carga.motorista_nome || '').trim();
  const primeiro = (nomeCompleto.split(/\s+/).filter(Boolean)[0] || 'motorista').toUpperCase();
  const placa = placaFmtWhatsApp(carga.placa);
  const forn = String(carga.fornecedor_nome || '').trim();
  const tipoLbl = { S: 'Seca', R: 'Refrigerada', C: 'Congelada', H: 'Hortifrúti', O: 'Outros' };
  const tipo = tipoLbl[String(carga.tipo_carga || '').toUpperCase()] || '';

  const linhas = [
    `Olá, ${primeiro}!`,
    '',
    `Sua vez de descarregar no *${loja}*.`,
    `Ordem *${ordem}*` + (placa ? ` · Placa *${placa}*` : '')
  ];
  if (forn) linhas.push(`Fornecedor: ${forn}`);
  if (tipo) linhas.push(`Tipo de carga: ${tipo}`);
  linhas.push('', 'Por favor, dirija-se ao portão de descarga.', '', 'Hiper Neto — Recebimento');
  return linhas.join('\n');
}

function urlWhatsApp(telefone, texto) {
  let tel = telefoneDigitos(telefone);
  if (tel.length === 10 || tel.length === 11) tel = '55' + tel;
  return `https://wa.me/${tel}?text=${encodeURIComponent(texto)}`;
}

module.exports = {
  STATUS_FILA,
  STATUS_FINAL,
  TIPOS_CARGA,
  DIV_TIPOS,
  CHAMADA_SEGUNDOS,
  dbName,
  t,
  dataRefHoje,
  telefoneDigitos,
  placaNorm,
  parseConferentes,
  joinConferentes,
  garantirParametro,
  registrarLog,
  chaveJaUsada,
  duplicataFilaAtiva,
  temPendenciaAnterior,
  checkinPendente,
  expirarPendenciasAntigas,
  listarPendentesAnteriores,
  mesmoDiaSp,
  diaSql,
  LIMITE_PENDENTES,
  horaMinDe,
  agoraSpMin,
  buscarMotorista,
  carregarCarga,
  listarLogs,
  listarDia,
  registrarChegada,
  mensagemWhatsApp,
  urlWhatsApp,
  lojaNomeWhatsApp,
  placaFmtWhatsApp,
  ordenarFila
};
