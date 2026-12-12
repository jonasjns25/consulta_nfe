'use strict';

/**
 * Adaptador de sessão / função do módulo Agenda de Recebimento.
 * Lê cookie JWT lumi_nfe (espelho de auth-erp) sem alterar auth-erp.js.
 * Default de função: lancador (quando não há linha em ar_usuario_funcao).
 */

const jwt = require('jsonwebtoken');
const { cnpjEfetivo } = require('../../../auth-erp');

const COOKIE = 'lumi_nfe';
const FUNCAO_PADRAO = 'lancador';
const FUNCOES_VALIDAS = new Set(['lancador', 'conferente', 'encarregado']);

function jwtSecret() {
  return process.env.AUTH_JWT_SECRET || process.env.CONFNF_JWT_SECRET || 'lumi-nfe-auth';
}

function pularLoginAtivo() {
  const v = String(process.env.NFE_PULAR_LOGIN || '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'sim' || v === 'yes';
}

function parseCookies(req) {
  const header = req && req.headers && req.headers.cookie;
  if (!header) return {};
  const out = {};
  String(header).split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i < 0) return;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  });
  return out;
}

function usuarioPularLogin() {
  return {
    matricula: '',
    nome: 'Acesso local',
    cnpj: '',
    fantasia: '',
    admin: true,
    todasLojas: true,
    serverId: '',
    pularLogin: true
  };
}

function lerSessao(req) {
  if (req && req.usuario) return req.usuario;
  const token = parseCookies(req)[COOKIE];
  if (token) {
    try {
      return jwt.verify(token, jwtSecret());
    } catch (_e) {
      /* token inválido */
    }
  }
  if (pularLoginAtivo()) return usuarioPularLogin();
  return null;
}

function matriculaDe(usuario) {
  return String((usuario && usuario.matricula) || '').trim();
}

function lojaIdDe(req, usuario) {
  const u = usuario || lerSessao(req);
  if (!u) return '';
  // CNPJ escolhido no login manda — mesmo com JWT todasLojas=true
  // (cnpjDaSessao zera o escopo NF-e, mas a loja do AR continua a do login).
  const daSessao = String(u.cnpj || '').replace(/\D/g, '').slice(0, 14);
  if (daSessao) return daSessao;
  if (typeof cnpjEfetivo === 'function') {
    const cnpj = String(cnpjEfetivo(req, '') || '').replace(/\D/g, '');
    if (cnpj) return cnpj.slice(0, 14);
  }
  return '';
}

/**
 * Função no módulo. Linha em ar_usuario_funcao prevalece.
 * Sem linha: admin do Consulta NF-e (ou NFE_PULAR_LOGIN) → encarregado;
 * demais → lancador (permite o primeiro acesso a Ajustes).
 */
async function obterFuncao(getConfNfPool, lojaId, usuarioId, opts = {}) {
  const uid = String(usuarioId || '').trim();
  const loja = String(lojaId || '').replace(/\D/g, '').slice(0, 14);
  const adminFallback = Boolean(opts.admin || opts.pularLogin);

  if ((!uid || !loja || typeof getConfNfPool !== 'function') && adminFallback) {
    return { funcao: 'encarregado', origem: 'admin' };
  }
  if (!uid || !loja || typeof getConfNfPool !== 'function') {
    return { funcao: FUNCAO_PADRAO, origem: 'default' };
  }
  try {
    const pool = getConfNfPool();
    const db = process.env.CONFNF_DB_NAME || 'confnf';
    const [rows] = await pool.query(
      `SELECT funcao FROM \`${db}\`.\`ar_usuario_funcao\` WHERE loja_id = ? AND usuario_id = ? LIMIT 1`,
      [loja, uid]
    );
    const raw = rows && rows[0] && String(rows[0].funcao || '').trim().toLowerCase();
    if (raw && FUNCOES_VALIDAS.has(raw)) {
      return { funcao: raw, origem: 'ar_usuario_funcao' };
    }
  } catch (err) {
    console.warn('[AR] obterFuncao:', err.message);
  }
  if (adminFallback) {
    return { funcao: 'encarregado', origem: 'admin' };
  }
  return { funcao: FUNCAO_PADRAO, origem: 'default' };
}

function tokenMonitorOk(req) {
  const esperado = String(process.env.AR_MONITOR_TOKEN || '').trim();
  if (!esperado) return false;
  const header = String((req.headers && (req.headers['x-ar-monitor-token'] || req.headers['x-monitor-token'])) || '').trim();
  const query = String((req.query && req.query.token) || '').trim();
  return header === esperado || query === esperado;
}

/** Ações → funções permitidas (seção 4.3). */
const PERMISSOES = {
  registrar: ['lancador', 'conferente', 'encarregado'],
  editar: ['lancador', 'conferente', 'encarregado'],
  chamar: ['lancador', 'conferente', 'encarregado'],
  whatsapp: ['lancador', 'conferente', 'encarregado'],
  agenda: ['lancador', 'conferente', 'encarregado'],
  iniciar: ['conferente', 'encarregado'],
  finalizar: ['conferente', 'encarregado'],
  devolver: ['conferente', 'encarregado'],
  recusar: ['conferente', 'encarregado'],
  prioridade: ['encarregado'],
  reabrir: ['encarregado'],
  encerrar_dia: ['encarregado'],
  ajustes: ['encarregado'],
  historico: ['lancador', 'conferente', 'encarregado'],
  indicadores: ['lancador', 'conferente', 'encarregado']
};

function pode(acao, funcao) {
  const f = String(funcao || FUNCAO_PADRAO).toLowerCase();
  const lista = PERMISSOES[acao];
  if (!lista) return false;
  return lista.includes(f);
}

function exigirPermissao(acao, funcao) {
  if (pode(acao, funcao)) return null;
  return `Sua função (${funcao || FUNCAO_PADRAO}) não permite: ${acao}.`;
}

module.exports = {
  FUNCAO_PADRAO,
  FUNCOES_VALIDAS,
  PERMISSOES,
  lerSessao,
  matriculaDe,
  lojaIdDe,
  obterFuncao,
  tokenMonitorOk,
  pode,
  exigirPermissao,
  cnpjEfetivo
};
