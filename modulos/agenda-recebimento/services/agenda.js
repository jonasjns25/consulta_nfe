'use strict';

/**
 * Agenda de entregas: CRUD, situação do dia, match de chegada e não compareceu.
 * dias_semana: 1=Dom … 7=Sáb (como em ar_agenda / SQL).
 */

const nfe = require('../adapters/nfe');

const JANELA_MATCH_MS = 3 * 60 * 60 * 1000;
const SEMANA_LABEL = ['', 'Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];

function dbName() {
  return process.env.CONFNF_DB_NAME || 'confnf';
}

function t(nome) {
  return `\`${dbName()}\`.\`${nome}\``;
}

function dataRefHoje() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
}

function agoraLocalSp() {
  return new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
}

function diaSemanaSp(dataRef) {
  // 1=Dom … 7=Sáb
  if (dataRef && /^\d{4}-\d{2}-\d{2}$/.test(dataRef)) {
    const [y, m, d] = dataRef.split('-').map(Number);
    const utc = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
    // America/Sao_Paulo ≈ UTC-3; meio-dia UTC evita virada de dia
    const local = new Date(utc.toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
    return local.getDay() + 1;
  }
  return agoraLocalSp().getDay() + 1;
}

function horaStr(v) {
  const s = String(v || '');
  const m = s.match(/(\d{1,2}):(\d{2})/);
  if (!m) return '';
  return `${String(m[1]).padStart(2, '0')}:${m[2]}`;
}

function parseHoraMin(hora) {
  const m = String(hora || '').match(/(\d{1,2}):(\d{2})/);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

function normNome(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function parseDiasSemana(raw) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map(Number).filter((n) => n >= 1 && n <= 7))].sort((a, b) => a - b);
  }
  return String(raw || '')
    .split(/[,;\s]+/)
    .map((x) => parseInt(x, 10))
    .filter((n) => n >= 1 && n <= 7)
    .filter((n, i, arr) => arr.indexOf(n) === i)
    .sort((a, b) => a - b);
}

function diasSemanaSql(dias) {
  return parseDiasSemana(dias).join(',');
}

function quandoLabel(row) {
  if (row.data_unica) {
    const [y, m, d] = String(row.data_unica).slice(0, 10).split('-');
    return `${d}/${m}/${y}`;
  }
  const dias = parseDiasSemana(row.dias_semana);
  if (!dias.length) return '—';
  if (dias.length === 7) return 'Todos os dias';
  return dias.map((i) => SEMANA_LABEL[i] || i).join(', ');
}

/** Instantâneo local SP → DATETIME UTC (string MySQL). */
function agendadoParaUtcSql(dataRef, hora) {
  const hm = horaStr(hora);
  if (!dataRef || !hm) return null;
  // Interpretar dataRef+hora como horário de São Paulo (UTC−3)
  const asSp = new Date(`${dataRef}T${hm}:00-03:00`);
  if (Number.isNaN(asSp.getTime())) return null;
  return asSp.toISOString().slice(0, 19).replace('T', ' ');
}

function agendadoParaMs(dataRef, hora) {
  const hm = horaStr(hora);
  if (!dataRef || !hm) return NaN;
  const asSp = new Date(`${dataRef}T${hm}:00-03:00`);
  return asSp.getTime();
}

function parseUtcMs(v) {
  if (v == null) return NaN;
  if (v instanceof Date) return v.getTime();
  const s = String(v).trim();
  if (!s) return NaN;
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(s) && !/[zZ]|[+-]\d{2}:?\d{2}$/.test(s)) {
    return Date.parse(s.replace(' ', 'T') + 'Z');
  }
  return Date.parse(s);
}

function mapRow(row) {
  const dias = parseDiasSemana(row.dias_semana);
  const dataUnica = row.data_unica
    ? String(row.data_unica).slice(0, 10)
    : null;
  return {
    id: row.id,
    fornecedor_cnpj: row.fornecedor_cnpj || '',
    fornecedor_nome: row.fornecedor_nome || '',
    hora: horaStr(row.hora),
    dias_semana: dias,
    dias_semana_sql: diasSemanaSql(dias),
    data_unica: dataUnica,
    observacao: row.observacao || '',
    ativo: Number(row.ativo) !== 0,
    quando: quandoLabel({ ...row, dias_semana: dias, data_unica: dataUnica }),
    criado_em: row.criado_em,
    atualizado_em: row.atualizado_em
  };
}

async function listarTodos(pool, lojaId, { incluirInativos = false } = {}) {
  const [rows] = await pool.query(
    `SELECT * FROM ${t('ar_agenda')}
     WHERE loja_id = ? ${incluirInativos ? '' : 'AND ativo = 1'}
     ORDER BY
       CASE WHEN data_unica IS NULL THEN 0 ELSE 1 END ASC,
       data_unica ASC,
       hora ASC,
       id ASC`,
    [lojaId]
  );
  return (rows || []).map(mapRow);
}

async function buscarPorId(pool, lojaId, id) {
  const [rows] = await pool.query(
    `SELECT * FROM ${t('ar_agenda')} WHERE loja_id = ? AND id = ? LIMIT 1`,
    [lojaId, Number(id)]
  );
  if (!rows || !rows[0]) return null;
  return mapRow(rows[0]);
}

async function listarRowsDoDia(pool, lojaId, dataRef) {
  const dia = dataRef || dataRefHoje();
  const ds = diaSemanaSp(dia);
  const [rows] = await pool.query(
    `SELECT * FROM ${t('ar_agenda')}
     WHERE loja_id = ? AND ativo = 1
       AND (
         data_unica = ?
         OR (data_unica IS NULL AND FIND_IN_SET(?, REPLACE(dias_semana, ' ', '')))
       )
     ORDER BY hora ASC, id ASC`,
    [lojaId, dia, String(ds)]
  );
  return rows || [];
}

function situacaoDe(agendaRow, cargasDoDia, param, agoraMs, dataRef) {
  const id = Number(agendaRow.id);
  const ligado = (cargasDoDia || []).find(
    (c) => c.agenda_id && Number(c.agenda_id) === id && c.status !== 'nao_compareceu'
  );
  const nc = (cargasDoDia || []).find(
    (c) => c.agenda_id && Number(c.agenda_id) === id && c.status === 'nao_compareceu'
  );

  const agMs = agendadoParaMs(dataRef, agendaRow.hora);
  const tolMin = Math.max(0, Number(param && param.tolerancia_agenda_min) || 30);

  if (ligado) {
    const chegadaMs = parseUtcMs(ligado.chegada_em);
    const atrasoMs = Number.isFinite(chegadaMs) && Number.isFinite(agMs)
      ? chegadaMs - agMs
      : null;
    const pontual = atrasoMs == null ? null : atrasoMs <= tolMin * 60000;
    return {
      situacao: 'chegou',
      carga_id: ligado.id,
      chegada_em: ligado.chegada_em || null,
      atraso_ms: atrasoMs,
      pontual,
      agendado_para: Number.isFinite(agMs)
        ? new Date(agMs).toISOString().slice(0, 19).replace('T', ' ')
        : null
    };
  }

  if (nc) {
    return {
      situacao: 'nao_compareceu',
      carga_id: nc.id,
      chegada_em: null,
      atraso_ms: Number.isFinite(agMs) ? agoraMs - agMs : null,
      pontual: false,
      agendado_para: Number.isFinite(agMs)
        ? new Date(agMs).toISOString().slice(0, 19).replace('T', ' ')
        : null
    };
  }

  const atrasoMs = Number.isFinite(agMs) ? agoraMs - agMs : 0;
  const atrasado = atrasoMs > tolMin * 60000;
  return {
    situacao: atrasado ? 'atrasado' : 'previsto',
    carga_id: null,
    chegada_em: null,
    atraso_ms: atrasoMs,
    pontual: null,
    agendado_para: Number.isFinite(agMs)
      ? new Date(agMs).toISOString().slice(0, 19).replace('T', ' ')
      : null
  };
}

async function enriquecerDoDia(pool, lojaId, dataRef, cargasDoDia, param) {
  const dia = dataRef || dataRefHoje();
  const rows = await listarRowsDoDia(pool, lojaId, dia);
  const agoraMs = Date.now();
  return rows.map((row) => {
    const base = mapRow(row);
    const st = situacaoDe(row, cargasDoDia, param, agoraMs, dia);
    return { ...base, ...st };
  });
}

function validarBody(body) {
  const fornecedorNome = String(body.fornecedor_nome || body.fornecedor || '').trim().slice(0, 120);
  const fornecedorCnpj = nfe.soDigitos(body.fornecedor_cnpj || body.cnpj || '').slice(0, 14);
  const hora = horaStr(body.hora);
  const obs = String(body.observacao || body.obs || '').trim().slice(0, 500);
  const rep = String(body.repeticao || body.rep || '').toLowerCase();
  let dataUnica = body.data_unica || body.data || null;
  if (dataUnica) dataUnica = String(dataUnica).slice(0, 10);
  if (dataUnica === '') dataUnica = null;

  const soUmDia = rep === 'dia' || rep === 'unica' || Boolean(dataUnica && !body.dias_semana && !body.dias);
  let dias = [];
  if (soUmDia || dataUnica) {
    if (!dataUnica || !/^\d{4}-\d{2}-\d{2}$/.test(dataUnica)) {
      return { ok: false, erro: 'Escolha a data do agendamento.' };
    }
    dias = [];
  } else {
    dias = parseDiasSemana(body.dias_semana != null ? body.dias_semana : body.dias);
    dataUnica = null;
    if (!dias.length) {
      return { ok: false, erro: 'Marque pelo menos um dia da semana.' };
    }
  }

  if (!fornecedorNome) return { ok: false, erro: 'Informe o fornecedor.' };
  if (!hora) return { ok: false, erro: 'Informe o horário.' };

  return {
    ok: true,
    data: {
      fornecedor_nome: fornecedorNome,
      fornecedor_cnpj: fornecedorCnpj,
      hora: `${hora}:00`,
      dias_semana: diasSemanaSql(dias),
      data_unica: dataUnica,
      observacao: obs
    }
  };
}

async function criar(pool, { lojaId, matricula, body }) {
  const v = validarBody(body || {});
  if (!v.ok) return { ok: false, status: 400, erro: v.erro };
  const por = String(matricula || '').slice(0, 20);
  const d = v.data;
  const [ins] = await pool.query(
    `INSERT INTO ${t('ar_agenda')}
      (loja_id, fornecedor_cnpj, fornecedor_nome, hora, dias_semana, data_unica,
       observacao, ativo, criado_em, atualizado_em, criado_por, atualizado_por)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, UTC_TIMESTAMP(), UTC_TIMESTAMP(), ?, ?)`,
    [
      lojaId,
      d.fornecedor_cnpj,
      d.fornecedor_nome,
      d.hora,
      d.dias_semana,
      d.data_unica,
      d.observacao,
      por,
      por
    ]
  );
  const item = await buscarPorId(pool, lojaId, ins.insertId);
  return { ok: true, agenda: item };
}

async function atualizar(pool, { lojaId, matricula, id, body }) {
  const atual = await buscarPorId(pool, lojaId, id);
  if (!atual || !atual.ativo) {
    return { ok: false, status: 404, erro: 'Agendamento não encontrado.' };
  }
  const v = validarBody(body || {});
  if (!v.ok) return { ok: false, status: 400, erro: v.erro };
  const por = String(matricula || '').slice(0, 20);
  const d = v.data;
  await pool.query(
    `UPDATE ${t('ar_agenda')}
     SET fornecedor_cnpj = ?, fornecedor_nome = ?, hora = ?, dias_semana = ?,
         data_unica = ?, observacao = ?,
         atualizado_em = UTC_TIMESTAMP(), atualizado_por = ?
     WHERE loja_id = ? AND id = ? AND ativo = 1`,
    [
      d.fornecedor_cnpj,
      d.fornecedor_nome,
      d.hora,
      d.dias_semana,
      d.data_unica,
      d.observacao,
      por,
      lojaId,
      Number(id)
    ]
  );
  return { ok: true, agenda: await buscarPorId(pool, lojaId, id) };
}

async function excluir(pool, { lojaId, matricula, id }) {
  const atual = await buscarPorId(pool, lojaId, id);
  if (!atual || !atual.ativo) {
    return { ok: false, status: 404, erro: 'Agendamento não encontrado.' };
  }
  const por = String(matricula || '').slice(0, 20);
  await pool.query(
    `UPDATE ${t('ar_agenda')}
     SET ativo = 0, atualizado_em = UTC_TIMESTAMP(), atualizado_por = ?
     WHERE loja_id = ? AND id = ?`,
    [por, lojaId, Number(id)]
  );
  return { ok: true };
}

/**
 * Encontra agendamento do dia para ligar à chegada (explícito ou auto ≤ 3 h).
 */
function resolverMatch(agendados, { agendaId, fornecedorNome, fornecedorCnpj, chegadaMs }) {
  const pendentes = (agendados || []).filter(
    (a) => a.situacao !== 'chegou' && a.situacao !== 'nao_compareceu'
  );

  if (agendaId) {
    const hit = (agendados || []).find((a) => Number(a.id) === Number(agendaId));
    if (hit) return hit;
  }

  const cnpj = nfe.soDigitos(fornecedorCnpj || '');
  const nome = normNome(fornecedorNome);
  const candidatos = pendentes.filter((a) => {
    if (cnpj && a.fornecedor_cnpj && a.fornecedor_cnpj === cnpj) return true;
    if (nome && normNome(a.fornecedor_nome) === nome) return true;
    return false;
  });

  if (!candidatos.length || !Number.isFinite(chegadaMs)) return null;

  let melhor = null;
  let melhorDiff = Infinity;
  for (const a of candidatos) {
    const agMs = a.agendado_para
      ? parseUtcMs(a.agendado_para)
      : NaN;
    if (!Number.isFinite(agMs)) continue;
    const diff = Math.abs(chegadaMs - agMs);
    if (diff <= JANELA_MATCH_MS && diff < melhorDiff) {
      melhor = a;
      melhorDiff = diff;
    }
  }
  return melhor;
}

function janelaFimMinutos(param) {
  const raw = param && param.janela_fim != null ? String(param.janela_fim) : '18:00:00';
  const m = raw.match(/(\d{1,2}):(\d{2})/);
  if (!m) return 18 * 60;
  return Number(m[1]) * 60 + Number(m[2]);
}

function diaEncerradoParaNaoCompareceu(dataRef, param) {
  const hoje = dataRefHoje();
  if (dataRef < hoje) return true;
  if (dataRef > hoje) return false;
  const agora = agoraLocalSp();
  const minAgora = agora.getHours() * 60 + agora.getMinutes();
  return minAgora > janelaFimMinutos(param);
}

/**
 * Cria cargas status=nao_compareceu para agendas do dia sem chegada,
 * quando o dia já encerrou (data passada ou após janela_fim).
 */
async function marcarNaoCompareceu(pool, {
  lojaId,
  matricula,
  dataRef,
  param,
  forcar = false
}) {
  const dia = dataRef || dataRefHoje();
  if (!forcar && !diaEncerradoParaNaoCompareceu(dia, param)) {
    return { ok: true, criados: 0, pulado: true };
  }

  const [cargasRows] = await pool.query(
    `SELECT id, agenda_id, status FROM ${t('ar_carga')}
     WHERE loja_id = ? AND data_ref = ? AND agenda_id IS NOT NULL`,
    [lojaId, dia]
  );
  const porAgenda = new Map();
  for (const c of cargasRows || []) {
    const aid = Number(c.agenda_id);
    if (!porAgenda.has(aid)) porAgenda.set(aid, []);
    porAgenda.get(aid).push(c);
  }

  const rows = await listarRowsDoDia(pool, lojaId, dia);
  const por = String(matricula || 'sistema').slice(0, 20);
  let criados = 0;

  for (const row of rows) {
    const ligadas = porAgenda.get(Number(row.id)) || [];
    if (ligadas.some((c) => c.status !== 'nao_compareceu')) continue;
    if (ligadas.some((c) => c.status === 'nao_compareceu')) continue;

    const [[prox]] = await pool.query(
      `SELECT COALESCE(MAX(ordem), 0) + 1 AS prox FROM ${t('ar_carga')}
       WHERE loja_id = ? AND data_ref = ?`,
      [lojaId, dia]
    );
    const ordem = Number(prox.prox) || 1;
    const agPara = agendadoParaUtcSql(dia, row.hora);

    const [ins] = await pool.query(
      `INSERT INTO ${t('ar_carga')}
        (loja_id, doca_id, data_ref, ordem, status, tipo_carga,
         motorista_nome, telefone, placa, transportadora,
         fornecedor_nome, fornecedor_cnpj, vol_nf,
         agenda_id, agendado_para,
         criado_em, atualizado_em, criado_por, atualizado_por)
       VALUES (?, 1, ?, ?, 'nao_compareceu', 'O',
               '', '', '', '',
               ?, ?, 0,
               ?, ?,
               UTC_TIMESTAMP(), UTC_TIMESTAMP(), ?, ?)`,
      [
        lojaId,
        dia,
        ordem,
        row.fornecedor_nome || '',
        row.fornecedor_cnpj || '',
        row.id,
        agPara,
        por,
        por
      ]
    );

    await pool.query(
      `INSERT INTO ${t('ar_carga_log')}
        (loja_id, carga_id, acao, detalhe, usuario_id, em)
       VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP())`,
      [
        lojaId,
        ins.insertId,
        'Não compareceu',
        `Agenda ${horaStr(row.hora)} — ${row.fornecedor_nome || ''}`,
        por
      ]
    );
    criados += 1;
  }

  return { ok: true, criados, pulado: false, data_ref: dia };
}

/**
 * Liga carga existente (mesmo fornecedor, sem agenda) ao agendamento.
 */
async function tentarLigarCargaExistente(pool, {
  lojaId,
  matricula,
  agenda,
  dataRef
}) {
  const dia = dataRef || dataRefHoje();
  const cnpj = nfe.soDigitos(agenda.fornecedor_cnpj || '');
  const nome = normNome(agenda.fornecedor_nome);

  const [rows] = await pool.query(
    `SELECT * FROM ${t('ar_carga')}
     WHERE loja_id = ? AND data_ref = ?
       AND status IN ('aguardando', 'em_descarga', 'concluido', 'parcial', 'recusado')
       AND (agenda_id IS NULL OR agenda_id = 0)
     ORDER BY chegada_em ASC, id ASC`,
    [lojaId, dia]
  );

  const agMs = agendadoParaMs(dia, agenda.hora);
  let melhor = null;
  let melhorDiff = Infinity;
  for (const c of rows || []) {
    const okCnpj = cnpj && c.fornecedor_cnpj && c.fornecedor_cnpj === cnpj;
    const okNome = nome && normNome(c.fornecedor_nome) === nome;
    if (!okCnpj && !okNome) continue;
    const chegadaMs = parseUtcMs(c.chegada_em);
    if (!Number.isFinite(chegadaMs) || !Number.isFinite(agMs)) continue;
    const diff = Math.abs(chegadaMs - agMs);
    if (diff <= JANELA_MATCH_MS && diff < melhorDiff) {
      melhor = c;
      melhorDiff = diff;
    }
  }
  if (!melhor) return null;

  const agPara = agendadoParaUtcSql(dia, agenda.hora);
  const por = String(matricula || '').slice(0, 20);
  await pool.query(
    `UPDATE ${t('ar_carga')}
     SET agenda_id = ?, agendado_para = ?,
         atualizado_em = UTC_TIMESTAMP(), atualizado_por = ?
     WHERE id = ? AND loja_id = ?`,
    [agenda.id, agPara, por, melhor.id, lojaId]
  );
  await pool.query(
    `INSERT INTO ${t('ar_carga_log')}
      (loja_id, carga_id, acao, detalhe, usuario_id, em)
     VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP())`,
    [
      lojaId,
      melhor.id,
      'Ligou à agenda',
      `${agenda.fornecedor_nome} às ${horaStr(agenda.hora)}`,
      por
    ]
  );
  return melhor.id;
}

async function acaoChegou(pool, {
  lojaId,
  matricula,
  id,
  param,
  cargasDoDia
}) {
  const agenda = await buscarPorId(pool, lojaId, id);
  if (!agenda || !agenda.ativo) {
    return { ok: false, status: 404, erro: 'Agendamento não encontrado.' };
  }

  const dia = dataRefHoje();
  const agMs = agendadoParaMs(dia, agenda.hora);
  const enriquecidos = await enriquecerDoDia(
    pool,
    lojaId,
    dia,
    cargasDoDia || [],
    param || { tolerancia_agenda_min: 30 }
  );
  const atual = enriquecidos.find((a) => Number(a.id) === Number(id));
  if (atual && atual.situacao === 'chegou') {
    return {
      ok: true,
      ja_ligado: true,
      carga_id: atual.carga_id,
      preencher: {
        agenda_id: agenda.id,
        fornecedor_nome: agenda.fornecedor_nome,
        fornecedor_cnpj: agenda.fornecedor_cnpj,
        hora: agenda.hora
      },
      mensagem: 'Este agendamento já está ligado a uma carga.'
    };
  }

  const ligadoId = await tentarLigarCargaExistente(pool, {
    lojaId,
    matricula,
    agenda,
    dataRef: dia
  });

  return {
    ok: true,
    ja_ligado: Boolean(ligadoId),
    carga_id: ligadoId || null,
    preencher: {
      agenda_id: agenda.id,
      fornecedor_nome: agenda.fornecedor_nome,
      fornecedor_cnpj: agenda.fornecedor_cnpj,
      hora: agenda.hora,
      agendado_para: Number.isFinite(agMs)
        ? new Date(agMs).toISOString()
        : null
    },
    mensagem: ligadoId
      ? 'Carga do dia ligada ao agendamento.'
      : 'Preencha o formulário de chegada e registre para criar a carga na fila.'
  };
}

async function listarFornecedoresSugestao(pool, lojaId) {
  const [rows] = await pool.query(
    `SELECT nome, cnpj FROM ${t('ar_fornecedor')}
     WHERE loja_id = ? AND ativo = 1
     ORDER BY usos DESC, nome ASC
     LIMIT 200`,
    [lojaId]
  );
  return (rows || []).map((r) => ({
    nome: r.nome || '',
    cnpj: r.cnpj || ''
  }));
}

module.exports = {
  JANELA_MATCH_MS,
  SEMANA_LABEL,
  t,
  dataRefHoje,
  horaStr,
  parseDiasSemana,
  diasSemanaSql,
  quandoLabel,
  agendadoParaUtcSql,
  agendadoParaMs,
  parseUtcMs,
  normNome,
  mapRow,
  listarTodos,
  buscarPorId,
  listarRowsDoDia,
  enriquecerDoDia,
  situacaoDe,
  validarBody,
  criar,
  atualizar,
  excluir,
  resolverMatch,
  marcarNaoCompareceu,
  diaEncerradoParaNaoCompareceu,
  tentarLigarCargaExistente,
  acaoChegou,
  listarFornecedoresSugestao
};
