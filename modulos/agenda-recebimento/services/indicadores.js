'use strict';

/**
 * Indicadores de recebimento (hoje / 7 / 30 / 90 dias).
 */

const ctrl = require('./controle');
const hist = require('./historico');

const DIAS_SEMANA = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];

function diaSemanaDe(dataRef) {
  const m = String(dataRef || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return 0;
  const dt = new Date(`${m[1]}-${m[2]}-${m[3]}T12:00:00-03:00`);
  return dt.getDay();
}

function horaLocal(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Sao_Paulo',
    hour: 'numeric',
    hour12: false
  }).formatToParts(d);
  const h = parts.find((p) => p.type === 'hour');
  let n = h ? parseInt(h.value, 10) : NaN;
  if (n === 24) n = 0;
  return Number.isFinite(n) ? n : null;
}

function resumir(itens, tolMs) {
  const comInicio = itens.filter((c) => c.inicio_em);
  const comDesc = itens.filter((c) => c.descarga_ms != null);
  const ag = itens.filter((c) => c.agendado_para && c.chegada_em);
  return {
    n: itens.length,
    espera_ms: hist.mediaMs(comInicio.map((c) => c.espera_ms)),
    descarga_ms: hist.mediaMs(comDesc.map((c) => c.descarga_ms)),
    divergencias: itens.filter((c) => c.divergencia).length,
    recusas: itens.filter((c) => c.status === 'recusado').length,
    atraso_ms: hist.mediaMs(ag.map((c) => c.atraso_ms)),
    pontuais: ag.filter((c) => c.atraso_ms != null && c.atraso_ms <= tolMs).length,
    agendadas: ag.length
  };
}

/**
 * @param {object} pool
 * @param {string} lojaId
 * @param {{ dias?: number, de?: string, ate?: string }} opts
 */
async function calcular(pool, lojaId, opts = {}) {
  const dias = Math.max(1, parseInt(opts.dias, 10) || 30);
  const ate = opts.ate || ctrl.dataRefHoje();
  const de = opts.de || hist.dataRefPadrao(-(dias - 1));

  const param = await ctrl.garantirParametro(pool, lojaId, 'sistema');
  const tolMin = param.tolerancia_agenda_min == null ? 30 : Number(param.tolerancia_agenda_min);
  const tolMs = Math.max(0, tolMin) * 60000;

  const todos = await hist.listarPeriodo(pool, lojaId, { de, ate });
  // Cargas "reais" para a maioria dos KPIs (exclui só marcadores agendado sem chegada)
  const lista = todos.filter((c) => c.status !== 'agendado');
  const recebidas = lista.filter((c) => c.status !== 'nao_compareceu');
  const base = resumir(recebidas, tolMs);

  const k = {
    cargas: base.n,
    espera_ms: base.espera_ms,
    descarga_ms: base.descarga_ms,
    agendadas: base.agendadas,
    pontuais: base.pontuais,
    pontualidade_pct: base.agendadas
      ? Math.round((base.pontuais / base.agendadas) * 1000) / 10
      : null,
    divergencias: base.divergencias,
    divergencias_pct: base.n
      ? Math.round((base.divergencias / base.n) * 1000) / 10
      : 0,
    recusas: base.recusas,
    recusas_pct: base.n ? Math.round((base.recusas / base.n) * 1000) / 10 : 0,
    parciais: recebidas.filter((c) => c.status === 'parcial').length,
    prioridades: recebidas.filter((c) => c.prioridade).length,
    nao_comparecimentos: lista.filter((c) => c.status === 'nao_compareceu').length,
    atraso_medio_ms: base.atraso_ms
  };

  const grupos = new Map();
  for (const c of recebidas) {
    const nome = String(c.fornecedor_nome || '—').trim() || '—';
    const k2 = String(nome).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    if (!grupos.has(k2)) grupos.set(k2, { nome, itens: [] });
    grupos.get(k2).itens.push(c);
  }

  const porFornecedor = [...grupos.values()]
    .map((g) => {
      const r = resumir(g.itens, tolMs);
      return {
        nome: g.nome,
        cargas: r.n,
        espera_ms: r.espera_ms,
        descarga_ms: r.descarga_ms,
        atraso_ms: r.atraso_ms,
        divergencias: r.divergencias,
        recusas: r.recusas,
        agendadas: r.agendadas,
        pontuais: r.pontuais
      };
    })
    .sort((a, b) => b.cargas - a.cargas);

  const porDiaSemana = DIAS_SEMANA.map((nome, i) => {
    const itens = recebidas.filter((c) => diaSemanaDe(c.data_ref) === i);
    const r = resumir(itens, tolMs);
    return {
      dia: i,
      nome,
      cargas: r.n,
      espera_ms: r.espera_ms,
      descarga_ms: r.descarga_ms
    };
  });

  const porHora = Array.from({ length: 24 }, (_, h) => ({
    hora: h,
    n: recebidas.filter((c) => horaLocal(c.chegada_em) === h).length
  }));

  const divTipos = [...ctrl.DIV_TIPOS].map((key) => ({
    tipo: key,
    nome: hist.DIV_LABEL[key] || key,
    n: recebidas.filter((c) => (c.div_tipos || []).includes(key)).length
  }));

  return {
    ok: true,
    dias,
    de,
    ate,
    tolerancia_agenda_min: tolMin,
    k,
    por_fornecedor: porFornecedor,
    por_dia_semana: porDiaSemana,
    por_hora: porHora,
    divergencias_por_tipo: divTipos
  };
}

module.exports = { calcular, DIAS_SEMANA };
