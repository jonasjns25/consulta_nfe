'use strict';

/**
 * Payload só-leitura do Monitor da TV.
 * Nunca inclui telefone nem nome completo do motorista.
 */

const ctrl = require('./controle');

const TIPOS_LABEL = {
  S: 'Seca',
  R: 'Refrigerada',
  C: 'Congelada',
  H: 'Hortifrúti',
  O: 'Outros'
};

// ponytail: soft-cap TV; AR_MONITOR_MAX_* = 0 → sem corte
function maxTv(envKey, fallback) {
  const raw = process.env[envKey];
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}
const MAX_FILA_TV = maxTv('AR_MONITOR_MAX_FILA', 12);
const MAX_AGENDA_TV = maxTv('AR_MONITOR_MAX_AGENDA', 0); // 0 = todas
const CHAMADO_RECENTE_MS = 15 * 60 * 1000;

function nomeCurto(nome) {
  const p = String(nome || '').trim().split(/\s+/).filter(Boolean);
  if (!p.length) return '';
  if (p.length === 1) return p[0];
  return `${p[0]} ${p[p.length - 1][0]}.`;
}

function primeiroNome(nome) {
  return String(nome || '').trim().split(/\s+/).filter(Boolean)[0] || '';
}

/** Placa Mercosul (ABC1D23) ou antiga (ABC-1234). */
function placaDisplay(placa) {
  const p = ctrl.placaNorm(placa);
  if (!p) return '';
  if (/^[A-Z]{3}\d[A-Z]\d{2}$/.test(p)) return p;
  if (/^[A-Z]{3}\d{4}$/.test(p)) return `${p.slice(0, 3)}-${p.slice(3)}`;
  return p;
}

function displayDeCarga(carga) {
  const placa = ctrl.placaNorm(carga && carga.placa);
  if (placa) {
    return {
      tipo: 'placa',
      placa,
      placa_fmt: placaDisplay(placa),
      display: placaDisplay(placa),
      primeiro_nome: primeiroNome(carga.motorista_nome)
    };
  }
  const curto = nomeCurto(carga && carga.motorista_nome);
  return {
    tipo: 'nome',
    placa: '',
    placa_fmt: '',
    display: curto || 'Sem placa',
    primeiro_nome: primeiroNome(carga && carga.motorista_nome)
  };
}

function parseUtcMs(v) {
  if (v == null || v === '') return NaN;
  // Pool ConfNF usa timezone:'Z' — Date do mysql2 já é instante absoluto (getTime).
  // Remontar com getHours() local quebrava chamada no monitor (BRT −3h → ate no passado).
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    return v.getTime();
  }
  const s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/.test(s)) {
    const iso = s.replace(' ', 'T');
    const withZ = /Z$|[+-]\d{2}:?\d{2}$/.test(iso) ? iso : `${iso}Z`;
    return Date.parse(withZ);
  }
  return Date.parse(s);
}

function nivelAlerta(ms, atencaoMin, criticoMin) {
  const min = ms / 60000;
  if (min >= criticoMin) return 2;
  if (min >= atencaoMin) return 1;
  return 0;
}

function esperaMs(carga, agoraMs) {
  if (!carga || !carga.chegada_em) return 0;
  const ini = parseUtcMs(carga.chegada_em);
  if (!Number.isFinite(ini)) return 0;
  const fim = carga.inicio_em ? parseUtcMs(carga.inicio_em) : agoraMs;
  return Math.max(0, fim - ini);
}

function descargaMs(carga, agoraMs) {
  if (!carga || !carga.inicio_em) return 0;
  const ini = parseUtcMs(carga.inicio_em);
  if (!Number.isFinite(ini)) return 0;
  const fim = carga.fim_em ? parseUtcMs(carga.fim_em) : agoraMs;
  return Math.max(0, fim - ini);
}

function fracaoDescarga(carga, param, agoraMs) {
  const crit = Math.max(1, Number(param.descarga_critico_min) || 120);
  return Math.min(1, descargaMs(carga, agoraMs) / (crit * 60000));
}

function horaAgenda(v) {
  const s = String(v || '');
  const m = s.match(/(\d{2}):(\d{2})/);
  return m ? `${m[1]}:${m[2]}` : s.slice(0, 5);
}

function agendaAtrasada(hora, agoraLocal) {
  const m = String(hora || '').match(/(\d{2}):(\d{2})/);
  if (!m) return false;
  const h = Number(m[1]);
  const min = Number(m[2]);
  const agoraMin = agoraLocal.getHours() * 60 + agoraLocal.getMinutes();
  return agoraMin > h * 60 + min;
}

async function resolverLojaId(pool, req) {
  // Mesma ordem canônica do ctxReq autenticado: env (loja física) > ?loja=
  // Não sorteia o 1º ar_parametro — isso gerava TV vazia / outra loja.
  const env = String(process.env.AR_LOJA_ID || '').replace(/\D/g, '').slice(0, 14);
  if (env) return env;
  const q = String((req.query && (req.query.loja || req.query.loja_id)) || '')
    .replace(/\D/g, '')
    .slice(0, 14);
  if (q) return q;
  return '';
}

function lojaNome() {
  return String(process.env.AR_LOJA_NOME || process.env.AR_LOJA || 'Hiper Neto').trim() || 'Hiper Neto';
}

function lojaSubtitulo() {
  return String(process.env.AR_MONITOR_SUBTITULO || 'Recebimento de mercadorias').trim()
    || 'Recebimento de mercadorias';
}

/**
 * Monta o JSON público do monitor (sem dados sensíveis).
 * @param {import('mysql2/promise').Pool} pool
 * @param {import('express').Request} req
 */
async function montarPayload(pool, req) {
  const lojaId = await resolverLojaId(pool, req);
  if (!lojaId) {
    const err = new Error('Loja não configurada. Defina AR_LOJA_ID ou ?loja=.');
    err.status = 400;
    throw err;
  }

  const agoraMs = Date.now();
  const agoraLocal = new Date(
    new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' })
  );
  const dia = await ctrl.listarDia(pool, lojaId, null);
  const param = dia.parametros || {};
  const esperaAten = Number(param.espera_atencao_min) || 45;
  const esperaCrit = Number(param.espera_critico_min) || 90;
  const descAten = Number(param.descarga_atencao_min) || 60;
  const descCrit = Number(param.descarga_critico_min) || 120;

  const filaFull = dia.fila || [];
  const pendFull = dia.pendentes || [];
  const emDescarga = (dia.portao && dia.portao.em_descarga) || [];

  const portaoItens = emDescarga.map((c) => {
    const ident = displayDeCarga(c);
    const tempo = descargaMs(c, agoraMs);
    return {
      id: c.id,
      display: ident.display,
      placa: ident.placa || null,
      placa_fmt: ident.placa_fmt || null,
      fornecedor: c.fornecedor_nome || '',
      tipo_carga: c.tipo_carga || 'O',
      tipo_label: TIPOS_LABEL[c.tipo_carga] || TIPOS_LABEL.O,
      inicio_em: c.inicio_em || null,
      tempo_ms: tempo,
      nivel: nivelAlerta(tempo, descAten, descCrit),
      fracao: fracaoDescarga(c, { descarga_critico_min: descCrit }, agoraMs),
      marca_atencao: descAten / descCrit
    };
  });

  // Pendências de dias anteriores entram na frente da fila (mantêm a ordem delas).
  const pendentes = pendFull.map((c) => {
    const ident = displayDeCarga(c);
    const espera = esperaMs(c, agoraMs);
    return {
      id: c.id,
      display: ident.display,
      placa: ident.placa || null,
      placa_fmt: ident.placa_fmt || null,
      fornecedor: c.fornecedor_nome || '',
      transportadora: c.transportadora || '',
      tipo_carga: c.tipo_carga || 'O',
      tipo_label: TIPOS_LABEL[c.tipo_carga] || TIPOS_LABEL.O,
      chegada_em: c.chegada_em || null,
      espera_ms: espera,
      nivel: nivelAlerta(espera, esperaAten, esperaCrit),
      prioridade: true,
      pendente: true,
      data_ref: c.data_ref || null,
      checkin_ok: Boolean(c.checkin_ok),
      chamado_recente: false
    };
  });

  const filaLimite = MAX_FILA_TV > 0 ? filaFull.slice(0, MAX_FILA_TV) : filaFull;
  const filaDoDia = filaLimite.map((c) => {
    const ident = displayDeCarga(c);
    const espera = esperaMs(c, agoraMs);
    const chamadaMs = parseUtcMs(c.chamada_em);
    const chamadoRecente = Number.isFinite(chamadaMs)
      && (agoraMs - chamadaMs) < CHAMADO_RECENTE_MS;
    return {
      id: c.id,
      display: ident.display,
      placa: ident.placa || null,
      placa_fmt: ident.placa_fmt || null,
      fornecedor: c.fornecedor_nome || '',
      transportadora: c.transportadora || '',
      tipo_carga: c.tipo_carga || 'O',
      tipo_label: TIPOS_LABEL[c.tipo_carga] || TIPOS_LABEL.O,
      chegada_em: c.chegada_em || null,
      espera_ms: espera,
      nivel: nivelAlerta(espera, esperaAten, esperaCrit),
      prioridade: Boolean(c.prioridade),
      pendente: false,
      chamado_recente: Boolean(chamadoRecente)
    };
  });

  const fila = pendentes.concat(filaDoDia).map((c, i) => ({
    ...c,
    vez: i + 1,
    proximo: i === 0
  }));

  const agendadosFull = (dia.agendados || [])
    .filter((a) => a.situacao !== 'chegou' && a.situacao !== 'nao_compareceu');
  const agendadosSlice = MAX_AGENDA_TV > 0
    ? agendadosFull.slice(0, MAX_AGENDA_TV)
    : agendadosFull;
  const agendados = agendadosSlice.map((a) => {
      const hora = horaAgenda(a.hora);
      const situacao = a.situacao
        || (agendaAtrasada(hora, agoraLocal) ? 'atrasado' : 'previsto');
      return {
        id: a.id,
        hora,
        fornecedor: a.fornecedor_nome || '',
        situacao,
        atrasado: situacao === 'atrasado'
      };
    });

  let esperaMedia = 0;
  if (filaFull.length) {
    const soma = filaFull.reduce((acc, c) => acc + esperaMs(c, agoraMs), 0);
    esperaMedia = Math.round(soma / filaFull.length);
  }

  const prox = filaFull[0] ? displayDeCarga(filaFull[0]) : null;
  const ocupado = Boolean(dia.portao && dia.portao.ocupado);
  const capacidade = (dia.portao && dia.portao.capacidade) || 1;

  // Chamada ativa: chamada_ate no futuro
  let chamada = null;
  const chamadaId = param.chamada_carga_id ? Number(param.chamada_carga_id) : null;
  const ateMs = parseUtcMs(param.chamada_ate);
  if (chamadaId && Number.isFinite(ateMs) && ateMs > agoraMs) {
    let carga = filaFull.find((c) => Number(c.id) === chamadaId)
      || emDescarga.find((c) => Number(c.id) === chamadaId)
      || pendFull.find((c) => Number(c.id) === chamadaId)
      || null;
    if (!carga) {
      carga = await ctrl.carregarCarga(pool, lojaId, chamadaId);
    }
    if (carga && carga.status === 'aguardando') {
      const ident = displayDeCarga(carga);
      const nfs = Array.isArray(carga.nfs) ? carga.nfs : [];
      const volNfs = nfs.reduce((s, n) => s + (Number(n.volumes) || 0), 0);
      const volNf = Number(carga.vol_nf);
      const volumes = (Number.isFinite(volNf) && volNf > 0)
        ? volNf
        : (volNfs > 0 ? volNfs : (Number.isFinite(volNf) ? volNf : null));
      chamada = {
        carga_id: chamadaId,
        ate: param.chamada_ate,
        ate_ms: ateMs,
        segundos_restantes: Math.max(0, Math.ceil((ateMs - agoraMs) / 1000)),
        segundos: ctrl.CHAMADA_SEGUNDOS,
        display: ident.display,
        placa: ident.placa || null,
        placa_fmt: ident.placa_fmt || null,
        tipo_display: ident.tipo,
        tipo_carga: carga.tipo_carga || 'O',
        tipo_label: TIPOS_LABEL[carga.tipo_carga] || TIPOS_LABEL.O,
        fornecedor: carga.fornecedor_nome || '',
        transportadora: carga.transportadora || '',
        vol_nf: volumes,
        ordem: carga.ordem != null ? Number(carga.ordem) : null,
        primeiro_nome: ident.primeiro_nome,
        voz: Boolean(Number(param.voz_monitor !== undefined ? param.voz_monitor : 1))
      };
    }
  }

  const vozMonitor = param.voz_monitor == null
    ? true
    : Boolean(Number(param.voz_monitor));
  if (chamada) chamada.voz = vozMonitor;

  return {
    ok: true,
    server_time: new Date(agoraMs).toISOString(),
    server_time_ms: agoraMs,
    loja: {
      id: lojaId,
      nome: lojaNome(),
      subtitulo: lojaSubtitulo()
    },
    data_ref: dia.data_ref,
    parametros: {
      espera_atencao_min: esperaAten,
      espera_critico_min: esperaCrit,
      descarga_atencao_min: descAten,
      descarga_critico_min: descCrit,
      voz_monitor: vozMonitor,
      chamada_segundos: ctrl.CHAMADA_SEGUNDOS,
      max_fila: MAX_FILA_TV,
      max_agenda: MAX_AGENDA_TV
    },
    portao: {
      ocupado,
      capacidade,
      livre_slots: Math.max(0, capacidade - emDescarga.length),
      em_descarga: portaoItens,
      proximo: !ocupado && prox
        ? {
          display: prox.display,
          placa: prox.placa || null,
          placa_fmt: prox.placa_fmt || null,
          fornecedor: (filaFull[0] && filaFull[0].fornecedor_nome) || '',
          tipo_carga: (filaFull[0] && filaFull[0].tipo_carga) || 'O',
          tipo_label: TIPOS_LABEL[(filaFull[0] && filaFull[0].tipo_carga) || 'O'] || TIPOS_LABEL.O
        }
        : null
    },
    fila,
    fila_total: pendFull.length + filaFull.length,
    pendentes_total: pendFull.length,
    agendados,
    agendados_total: agendadosFull.length,
    numeros: {
      fila: pendFull.length + filaFull.length,
      descarga: emDescarga.length,
      concluidos: (dia.numeros && dia.numeros.concluidos) || 0,
      espera_media_ms: esperaMedia,
      prioridade: (dia.numeros && dia.numeros.prioridade) || 0
    },
    chamada,
    privacidade: {
      semTelefone: true,
      semNomeCompleto: true,
      exibe: ['placa', 'nome_curto', 'ordem', 'tipo_carga', 'fornecedor_nome', 'status', 'espera']
    }
  };
}

module.exports = {
  montarPayload,
  nomeCurto,
  primeiroNome,
  placaDisplay,
  displayDeCarga,
  MAX_FILA_TV
};
