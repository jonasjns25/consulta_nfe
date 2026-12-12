'use strict';

/**
 * Histórico de cargas: listagem por período, detalhe, export CSV.
 */

const ctrl = require('./controle');
const nfe = require('../adapters/nfe');

const TIPOS = { S: 'Seca', R: 'Refrigerada', C: 'Congelada', H: 'Hortifrúti', O: 'Outros' };
const STATUS_LABEL = {
  agendado: 'Agendado',
  aguardando: 'Aguardando',
  em_descarga: 'Em descarga',
  concluido: 'Concluído',
  parcial: 'Recebido parcial',
  recusado: 'Recusado',
  nao_compareceu: 'Não compareceu'
};
const DIV_LABEL = {
  falta: 'Falta',
  sobra: 'Sobra',
  avaria: 'Avaria',
  validade: 'Validade/vencido',
  produto_errado: 'Produto errado',
  documento: 'Problema de documento',
  outro: 'Outro'
};

function norm(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function esperaMs(c) {
  if (!c.chegada_em || !c.inicio_em) return null;
  const ms = Date.parse(c.inicio_em) - Date.parse(c.chegada_em);
  return Number.isFinite(ms) ? ms : null;
}

function descargaMs(c) {
  if (!c.inicio_em || !c.fim_em) return null;
  if (c.status !== 'concluido' && c.status !== 'parcial') return null;
  const ms = Date.parse(c.fim_em) - Date.parse(c.inicio_em);
  return Number.isFinite(ms) ? ms : null;
}

function atrasoMs(c) {
  if (!c.agendado_para || !c.chegada_em) return null;
  const ms = Date.parse(c.chegada_em) - Date.parse(c.agendado_para);
  return Number.isFinite(ms) ? ms : null;
}

function minFromMs(ms) {
  if (ms == null || !Number.isFinite(ms)) return '';
  return Math.round(ms / 60000);
}

function telFmt(d) {
  const t = String(d || '').replace(/\D/g, '');
  if (t.length === 11) return `(${t.slice(0, 2)}) ${t.slice(2, 7)}-${t.slice(7)}`;
  if (t.length === 10) return `(${t.slice(0, 2)}) ${t.slice(2, 6)}-${t.slice(6)}`;
  return t;
}

function diaBR(isoOrDia) {
  const s = String(isoOrDia || '');
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[3]}/${m[2]}/${m[1]}`;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s;
  return d.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
}

function hhmm(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function dataRefPadrao(offsetDias) {
  const base = ctrl.dataRefHoje();
  const [y, m, d] = base.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + (offsetDias || 0)));
  return dt.toISOString().slice(0, 10);
}

async function carregarNfsPorCargas(pool, ids) {
  const map = new Map();
  if (!ids.length) return map;
  const placeholders = ids.map(() => '?').join(',');
  const [rows] = await pool.query(
    `SELECT carga_id, id, chave, numero, serie, cnpj, volumes, valor_nf, sefaz_situacao, sefaz_label
     FROM ${ctrl.t('ar_carga_nf')}
     WHERE carga_id IN (${placeholders})
     ORDER BY id`,
    ids
  );
  for (const r of rows || []) {
    const semChave = String(r.sefaz_situacao || '') === 'sem_chave'
      || (r.chave && /^0{20}/.test(r.chave));
    const item = {
      ...r,
      sem_chave: Boolean(semChave),
      links: (!semChave && r.chave && nfe.validarChave(r.chave).ok)
        ? nfe.linksDocumento(r.chave)
        : null
    };
    if (!map.has(r.carga_id)) map.set(r.carga_id, []);
    map.get(r.carga_id).push(item);
  }
  return map;
}

/**
 * Lista cargas no período [de, ate] (data_ref).
 * @returns {Promise<object[]>}
 */
async function listarPeriodo(pool, lojaId, { de, ate } = {}) {
  const ateDia = ate || ctrl.dataRefHoje();
  const deDia = de || dataRefPadrao(-29);
  const [rows] = await pool.query(
    `SELECT * FROM ${ctrl.t('ar_carga')}
     WHERE loja_id = ? AND data_ref >= ? AND data_ref <= ?
     ORDER BY data_ref DESC, ordem DESC, id DESC
     LIMIT 5000`,
    [lojaId, deDia, ateDia]
  );
  const ids = (rows || []).map((r) => r.id);
  const nfsMap = await carregarNfsPorCargas(pool, ids);
  return (rows || []).map((row) => {
    const nfs = nfsMap.get(row.id) || [];
    const c = {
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
      inicio_em: row.inicio_em,
      fim_em: row.fim_em,
      conferentes: ctrl.parseConferentes(row.conferentes),
      divergencia: Boolean(row.divergencia),
      div_tipos: String(row.div_tipos || '').split('|').filter(Boolean),
      div_obs: row.div_obs || '',
      motivo_recusa: row.motivo_recusa || '',
      data_ref: row.data_ref,
      dia_encerrado: Boolean(row.dia_encerrado),
      nfs
    };
    c.espera_ms = esperaMs(c);
    c.descarga_ms = descargaMs(c);
    c.atraso_ms = atrasoMs(c);
    c.aberto = !c.dia_encerrado
      && (c.status === 'aguardando' || c.status === 'em_descarga');
    return c;
  });
}

function filtrar(itens, { q, status } = {}) {
  const st = String(status || '').trim();
  const rawQ = String(q || '').trim();
  const qn = norm(rawQ);
  const qp = ctrl.placaNorm(rawQ);
  const qt = String(rawQ).replace(/\D/g, '');

  return (itens || []).filter((c) => {
    if (st === 'div') {
      if (!c.divergencia) return false;
    } else if (st && c.status !== st) {
      return false;
    }
    if (!qn && !qp && qt.length < 4) return true;

    if (qp && ctrl.placaNorm(c.placa).includes(qp)) return true;
    if (qt.length >= 4 && String(c.telefone || '').includes(qt)) return true;
    if (qn && norm(c.motorista_nome).includes(qn)) return true;
    if (qn && norm(c.fornecedor_nome).includes(qn)) return true;
    if (qn && norm(c.transportadora).includes(qn)) return true;
    if (qn && norm((c.conferentes || []).join(' ')).includes(qn)) return true;
    if ((c.nfs || []).some((n) => {
      const num = String(n.numero || '');
      const chave = String(n.chave || '');
      if (qn && (num.includes(rawQ) || norm(num).includes(qn))) return true;
      if (qt.length >= 6 && chave.includes(qt)) return true;
      if (qp.length > 5 && chave.includes(qp)) return true;
      return false;
    })) return true;
    return false;
  });
}

async function listar(pool, lojaId, opts = {}) {
  const de = opts.de || dataRefPadrao(-29);
  const ate = opts.ate || ctrl.dataRefHoje();
  const itens = await listarPeriodo(pool, lojaId, { de, ate });
  const filtrados = filtrar(itens, { q: opts.q, status: opts.status });
  const max = Math.min(Math.max(parseInt(opts.limit, 10) || 300, 1), 2000);
  return {
    ok: true,
    de,
    ate,
    total: filtrados.length,
    limit: max,
    itens: filtrados.slice(0, max)
  };
}

async function detalhe(pool, lojaId, id) {
  const carga = await ctrl.carregarCarga(pool, lojaId, Number(id));
  if (!carga) return { ok: false, status: 404, erro: 'Carga não encontrada.' };
  const logs = await ctrl.listarLogs(pool, carga.id);
  carga.espera_ms = esperaMs(carga);
  carga.descarga_ms = descargaMs(carga);
  carga.atraso_ms = atrasoMs(carga);
  return { ok: true, carga, logs };
}

function csvCell(v) {
  const s = String(v == null ? '' : v);
  if (/[",\n\r;]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function linhasCsv(itens) {
  const cols = [
    'Data', 'Ordem', 'Placa', 'Motorista', 'Telefone', 'Transportadora', 'Fornecedor', 'CNPJ',
    'NF-e', 'Chaves NF-e', 'Tipo', 'Status', 'Agendado', 'Chegada', 'Início', 'Fim',
    'Espera (min)', 'Descarga (min)', 'Atraso agenda (min)',
    'Vol. NF', 'Vol. recebido', 'Conferentes',
    'Divergência', 'Tipos de divergência', 'Descrição divergência',
    'Prioridade', 'Justificativa', 'Motivo recusa'
  ];
  const lines = [cols.join(';')];
  const sorted = [...itens].sort((a, b) =>
    String(b.chegada_em || b.data_ref).localeCompare(String(a.chegada_em || a.data_ref))
  );
  for (const c of sorted) {
    const nfs = c.nfs || [];
    lines.push([
      diaBR(c.data_ref),
      c.ordem,
      c.placa || '',
      c.motorista_nome || '',
      telFmt(c.telefone),
      c.transportadora || '',
      c.fornecedor_nome || '',
      c.fornecedor_cnpj || '',
      nfs.map((n) => n.numero + (n.serie ? '/' + n.serie : '')).join(', '),
      nfs.map((n) => n.chave).filter(Boolean).join(' | '),
      TIPOS[c.tipo_carga] || c.tipo_carga || '',
      STATUS_LABEL[c.status] || c.status || '',
      c.agendado_para ? hhmm(c.agendado_para) : '',
      hhmm(c.chegada_em),
      hhmm(c.inicio_em),
      hhmm(c.fim_em),
      minFromMs(c.espera_ms),
      minFromMs(c.descarga_ms),
      minFromMs(c.atraso_ms),
      c.vol_nf != null ? c.vol_nf : '',
      c.vol_rec != null ? c.vol_rec : '',
      (c.conferentes || []).join(', '),
      c.divergencia ? 'S' : 'N',
      (c.div_tipos || []).map((k) => DIV_LABEL[k] || k).join(', '),
      c.div_obs || '',
      c.prioridade ? 'S' : 'N',
      c.justificativa_prioridade || '',
      c.motivo_recusa || ''
    ].map(csvCell).join(';'));
  }
  return '\ufeff' + lines.join('\r\n');
}

async function exportar(pool, lojaId, opts = {}) {
  const de = opts.de || dataRefPadrao(-29);
  const ate = opts.ate || ctrl.dataRefHoje();
  const itens = filtrar(
    await listarPeriodo(pool, lojaId, { de, ate }),
    { q: opts.q, status: opts.status }
  );
  const nome = `recebimentos_${de}_a_${ate}.csv`;
  return { ok: true, nome, csv: linhasCsv(itens), total: itens.length };
}

module.exports = {
  STATUS_LABEL,
  DIV_LABEL,
  TIPOS,
  dataRefPadrao,
  listarPeriodo,
  filtrar,
  listar,
  detalhe,
  exportar,
  esperaMs,
  descargaMs,
  atrasoMs,
  mediaMs(arr) {
    const vals = (arr || []).filter((x) => x != null && Number.isFinite(x));
    if (!vals.length) return null;
    return vals.reduce((a, b) => a + b, 0) / vals.length;
  }
};
