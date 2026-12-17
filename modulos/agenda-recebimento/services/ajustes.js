'use strict';

/**
 * Ajustes do módulo: parâmetros, conferentes, funções, cadastros e encerrar/reabrir dia.
 * Mutações exigem função encarregado (checada nas rotas).
 */

const ctrl = require('./controle');
const nfe = require('../adapters/nfe');
const auth = require('../adapters/auth');

const TIPOS = ctrl.TIPOS_CARGA;

function t(nome) {
  return ctrl.t(nome);
}

function timeToHhmm(v) {
  if (v == null) return '';
  if (typeof v === 'string') {
    const m = v.match(/^(\d{1,2}):(\d{2})/);
    if (m) return `${String(m[1]).padStart(2, '0')}:${m[2]}`;
    return v.slice(0, 5);
  }
  // TIME do mysql2 pode vir como Date
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    return `${String(v.getUTCHours()).padStart(2, '0')}:${String(v.getUTCMinutes()).padStart(2, '0')}`;
  }
  return String(v).slice(0, 5);
}

function parseTimeInput(v, fallback) {
  const s = String(v || '').trim();
  const m = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return fallback;
  const hh = Math.min(23, Math.max(0, parseInt(m[1], 10)));
  const mm = Math.min(59, Math.max(0, parseInt(m[2], 10)));
  const ss = m[3] != null ? Math.min(59, Math.max(0, parseInt(m[3], 10))) : 0;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

function intPos(v, min, max) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

function mapParametro(row) {
  if (!row) return null;
  return {
    espera_atencao_min: Number(row.espera_atencao_min) || 45,
    espera_critico_min: Number(row.espera_critico_min) || 90,
    descarga_atencao_min: Number(row.descarga_atencao_min) || 60,
    descarga_critico_min: Number(row.descarga_critico_min) || 120,
    tolerancia_agenda_min: row.tolerancia_agenda_min == null ? 30 : Number(row.tolerancia_agenda_min),
    capacidade_portao: Math.max(1, Number(row.capacidade_portao) || 1),
    voz_monitor: row.voz_monitor == null ? 1 : Number(row.voz_monitor) ? 1 : 0,
    janela_inicio: timeToHhmm(row.janela_inicio) || '06:00',
    janela_fim: timeToHhmm(row.janela_fim) || '18:00'
  };
}

function mapConferente(r) {
  return {
    id: r.id,
    nome: r.nome,
    ativo: Boolean(r.ativo),
    ordem_exibicao: r.ordem_exibicao,
    turno_inicio: timeToHhmm(r.turno_inicio) || '08:00',
    turno_fim: timeToHhmm(r.turno_fim) || '18:00',
    almoco_inicio: timeToHhmm(r.almoco_inicio) || '12:00',
    almoco_fim: timeToHhmm(r.almoco_fim) || '13:00'
  };
}

async function obterTudo(pool, { lojaId, matricula, meNome, meFuncao }) {
  const param = await ctrl.garantirParametro(pool, lojaId, matricula || 'sistema');
  const [confs] = await pool.query(
    `SELECT id, nome, ativo, ordem_exibicao,
            turno_inicio, turno_fim, almoco_inicio, almoco_fim
     FROM ${t('ar_conferente')}
     WHERE loja_id = ? ORDER BY ordem_exibicao ASC, nome ASC`,
    [lojaId]
  );
  const [funcs] = await pool.query(
    `SELECT id, usuario_id, funcao, atualizado_em FROM ${t('ar_usuario_funcao')}
     WHERE loja_id = ? ORDER BY usuario_id ASC`,
    [lojaId]
  );
  const [forns] = await pool.query(
    `SELECT id, cnpj, nome, tipo_carga, transportadora, tempo_medio_descarga_min,
            usos, ultimo_em, ativo
     FROM ${t('ar_fornecedor')}
     WHERE loja_id = ? AND ativo = 1
     ORDER BY nome ASC`,
    [lojaId]
  );
  const [mots] = await pool.query(
    `SELECT id, telefone, nome, placa, transportadora, usos, ultimo_em, ativo
     FROM ${t('ar_motorista')}
     WHERE loja_id = ? AND ativo = 1
     ORDER BY nome ASC`,
    [lojaId]
  );

  const equipe = (funcs || []).map((r) => ({
    id: r.id,
    usuario_id: r.usuario_id,
    funcao: r.funcao,
    atualizado_em: r.atualizado_em,
    voce: String(r.usuario_id) === String(matricula || '')
  }));

  // Garante que o usuário atual aparece na lista mesmo sem linha salva
  if (matricula && !equipe.some((e) => e.usuario_id === String(matricula))) {
    equipe.unshift({
      id: null,
      usuario_id: String(matricula),
      nome: meNome || '',
      funcao: meFuncao || auth.FUNCAO_PADRAO,
      atualizado_em: null,
      voce: true,
      origem: 'sessao'
    });
  } else if (matricula && meNome) {
    const eu = equipe.find((e) => e.usuario_id === String(matricula));
    if (eu) eu.nome = meNome;
  }

  return {
    ok: true,
    parametros: mapParametro(param),
    conferentes: (confs || []).map(mapConferente),
    equipe,
    funcoes_validas: [...auth.FUNCOES_VALIDAS],
    fornecedores: (forns || []).map((r) => ({
      id: r.id,
      cnpj: r.cnpj,
      nome: r.nome,
      tipo_carga: r.tipo_carga,
      transportadora: r.transportadora || '',
      tempo_medio_descarga_min: r.tempo_medio_descarga_min,
      usos: Number(r.usos) || 0,
      ultimo_em: r.ultimo_em
    })),
    motoristas: (mots || []).map((r) => ({
      id: r.id,
      telefone: r.telefone,
      nome: r.nome,
      placa: r.placa || '',
      transportadora: r.transportadora || '',
      usos: Number(r.usos) || 0,
      ultimo_em: r.ultimo_em
    }))
  };
}

async function salvarParametros(pool, { lojaId, matricula, body }) {
  await ctrl.garantirParametro(pool, lojaId, matricula);
  const b = body || {};
  const esperaAtencao = intPos(b.espera_atencao_min != null ? b.espera_atencao_min : b.esperaAtencao, 1, 999);
  const esperaCritico = intPos(b.espera_critico_min != null ? b.espera_critico_min : b.esperaCritico, 1, 999);
  const descargaAtencao = intPos(b.descarga_atencao_min != null ? b.descarga_atencao_min : b.descargaAtencao, 1, 999);
  const descargaCritico = intPos(b.descarga_critico_min != null ? b.descarga_critico_min : b.descargaCritico, 1, 999);
  const tolerancia = intPos(b.tolerancia_agenda_min != null ? b.tolerancia_agenda_min : b.toleranciaAgenda, 1, 999);
  const capacidade = intPos(b.capacidade_portao != null ? b.capacidade_portao : b.capacidadePortao, 1, 20);
  if ([esperaAtencao, esperaCritico, descargaAtencao, descargaCritico, tolerancia, capacidade].some((x) => x == null)) {
    return { ok: false, status: 400, erro: 'Preencha todos os campos com números maiores que zero.' };
  }
  if (esperaCritico <= esperaAtencao || descargaCritico <= descargaAtencao) {
    return { ok: false, status: 400, erro: 'O limite vermelho precisa ser maior que o amarelo.' };
  }

  let voz = b.voz_monitor != null ? b.voz_monitor : b.vozMonitor;
  if (voz === undefined) voz = 1;
  const vozMonitor = (voz === true || voz === 1 || voz === '1' || voz === 'true') ? 1 : 0;

  const janelaInicio = parseTimeInput(
    b.janela_inicio != null ? b.janela_inicio : b.janelaInicio,
    '06:00:00'
  );
  const janelaFim = parseTimeInput(
    b.janela_fim != null ? b.janela_fim : b.janelaFim,
    '18:00:00'
  );
  if (janelaFim <= janelaInicio) {
    return { ok: false, status: 400, erro: 'A janela de recebimento precisa ter fim depois do início.' };
  }

  const por = String(matricula || '').slice(0, 20);
  await pool.query(
    `UPDATE ${t('ar_parametro')} SET
      espera_atencao_min = ?, espera_critico_min = ?,
      descarga_atencao_min = ?, descarga_critico_min = ?,
      tolerancia_agenda_min = ?, capacidade_portao = ?,
      voz_monitor = ?, janela_inicio = ?, janela_fim = ?,
      atualizado_em = UTC_TIMESTAMP(), atualizado_por = ?
     WHERE loja_id = ?`,
    [
      esperaAtencao, esperaCritico,
      descargaAtencao, descargaCritico,
      tolerancia, capacidade,
      vozMonitor, janelaInicio, janelaFim,
      por, lojaId
    ]
  );

  const [again] = await pool.query(
    `SELECT * FROM ${t('ar_parametro')} WHERE loja_id = ? LIMIT 1`,
    [lojaId]
  );
  return { ok: true, parametros: mapParametro(again[0]) };
}

/* ---- Conferentes ---- */

async function listarConferentes(pool, lojaId) {
  await ctrl.garantirParametro(pool, lojaId, 'sistema');
  const [rows] = await pool.query(
    `SELECT id, nome, ativo, ordem_exibicao,
            turno_inicio, turno_fim, almoco_inicio, almoco_fim
     FROM ${t('ar_conferente')}
     WHERE loja_id = ? ORDER BY ordem_exibicao ASC, nome ASC`,
    [lojaId]
  );
  return {
    ok: true,
    conferentes: (rows || []).map(mapConferente)
  };
}

async function adicionarConferente(pool, { lojaId, matricula, nome, body }) {
  const b = body || {};
  const n = String(nome || b.nome || '').trim().toUpperCase().slice(0, 80);
  if (!n) return { ok: false, status: 400, erro: 'Informe o nome do conferente.' };
  const turnoIni = parseTimeInput(b.turno_inicio, '08:00:00');
  const turnoFim = parseTimeInput(b.turno_fim, '18:00:00');
  const almocoIni = parseTimeInput(b.almoco_inicio, '12:00:00');
  const almocoFim = parseTimeInput(b.almoco_fim, '13:00:00');
  await ctrl.garantirParametro(pool, lojaId, matricula);
  const [[max]] = await pool.query(
    `SELECT COALESCE(MAX(ordem_exibicao), 0) + 1 AS prox FROM ${t('ar_conferente')} WHERE loja_id = ?`,
    [lojaId]
  );
  const por = String(matricula || '').slice(0, 20);
  try {
    const [ins] = await pool.query(
      `INSERT INTO ${t('ar_conferente')}
        (loja_id, nome, ativo, ordem_exibicao,
         turno_inicio, turno_fim, almoco_inicio, almoco_fim,
         criado_em, atualizado_em, criado_por, atualizado_por)
       VALUES (?, ?, 1, ?, ?, ?, ?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP(), ?, ?)`,
      [lojaId, n, Number(max.prox) || 1, turnoIni, turnoFim, almocoIni, almocoFim, por, por]
    );
    return {
      ok: true,
      conferente: mapConferente({
        id: ins.insertId,
        nome: n,
        ativo: 1,
        ordem_exibicao: Number(max.prox) || 1,
        turno_inicio: turnoIni,
        turno_fim: turnoFim,
        almoco_inicio: almocoIni,
        almoco_fim: almocoFim
      })
    };
  } catch (err) {
    if (err && err.code === 'ER_DUP_ENTRY') {
      return { ok: false, status: 409, erro: 'Esse nome já está na lista.' };
    }
    throw err;
  }
}

async function atualizarConferente(pool, { lojaId, matricula, id, body }) {
  const cid = Number(id);
  if (!cid) return { ok: false, status: 400, erro: 'Id inválido.' };
  const b = body || {};
  const [rows] = await pool.query(
    `SELECT id, nome, ativo, ordem_exibicao, turno_inicio, turno_fim, almoco_inicio, almoco_fim
     FROM ${t('ar_conferente')} WHERE loja_id = ? AND id = ? LIMIT 1`,
    [lojaId, cid]
  );
  if (!rows || !rows[0]) return { ok: false, status: 404, erro: 'Conferente não encontrado.' };
  const atual = rows[0];
  const n = b.nome != null
    ? String(b.nome).trim().toUpperCase().slice(0, 80)
    : atual.nome;
  if (!n) return { ok: false, status: 400, erro: 'Informe o nome do conferente.' };
  const turnoIni = parseTimeInput(b.turno_inicio, timeToHhmm(atual.turno_inicio) || '08:00:00');
  const turnoFim = parseTimeInput(b.turno_fim, timeToHhmm(atual.turno_fim) || '18:00:00');
  const almocoIni = parseTimeInput(b.almoco_inicio, timeToHhmm(atual.almoco_inicio) || '12:00:00');
  const almocoFim = parseTimeInput(b.almoco_fim, timeToHhmm(atual.almoco_fim) || '13:00:00');
  const por = String(matricula || '').slice(0, 20);
  try {
    await pool.query(
      `UPDATE ${t('ar_conferente')}
       SET nome = ?, turno_inicio = ?, turno_fim = ?, almoco_inicio = ?, almoco_fim = ?,
           atualizado_em = UTC_TIMESTAMP(), atualizado_por = ?
       WHERE loja_id = ? AND id = ?`,
      [n, turnoIni, turnoFim, almocoIni, almocoFim, por, lojaId, cid]
    );
  } catch (err) {
    if (err && err.code === 'ER_DUP_ENTRY') {
      return { ok: false, status: 409, erro: 'Esse nome já está na lista.' };
    }
    throw err;
  }
  return {
    ok: true,
    conferente: mapConferente({
      id: cid,
      nome: n,
      ativo: atual.ativo,
      ordem_exibicao: atual.ordem_exibicao,
      turno_inicio: turnoIni,
      turno_fim: turnoFim,
      almoco_inicio: almocoIni,
      almoco_fim: almocoFim
    })
  };
}

async function removerConferente(pool, { lojaId, matricula, id }) {
  const cid = Number(id);
  if (!cid) return { ok: false, status: 400, erro: 'Id inválido.' };
  const [rows] = await pool.query(
    `SELECT id, nome FROM ${t('ar_conferente')} WHERE loja_id = ? AND id = ? LIMIT 1`,
    [lojaId, cid]
  );
  if (!rows || !rows[0]) return { ok: false, status: 404, erro: 'Conferente não encontrado.' };
  await pool.query(
    `DELETE FROM ${t('ar_conferente')} WHERE loja_id = ? AND id = ?`,
    [lojaId, cid]
  );
  return { ok: true, removido: rows[0].nome, por: String(matricula || '') };
}

/* ---- Funções de usuário ---- */

async function salvarUsuarioFuncao(pool, { lojaId, matricula, usuarioId, funcao }) {
  const uid = String(usuarioId || '').trim().slice(0, 20);
  const f = String(funcao || '').trim().toLowerCase();
  if (!uid) return { ok: false, status: 400, erro: 'Informe a matrícula do usuário.' };
  if (!auth.FUNCOES_VALIDAS.has(f)) {
    return { ok: false, status: 400, erro: 'Função inválida. Use lancador, conferente ou encarregado.' };
  }
  const por = String(matricula || '').slice(0, 20);
  const [exist] = await pool.query(
    `SELECT id FROM ${t('ar_usuario_funcao')} WHERE loja_id = ? AND usuario_id = ? LIMIT 1`,
    [lojaId, uid]
  );
  if (exist && exist[0]) {
    await pool.query(
      `UPDATE ${t('ar_usuario_funcao')}
       SET funcao = ?, atualizado_em = UTC_TIMESTAMP(), atualizado_por = ?
       WHERE id = ?`,
      [f, por, exist[0].id]
    );
    return { ok: true, usuario_funcao: { id: exist[0].id, usuario_id: uid, funcao: f } };
  }
  const [ins] = await pool.query(
    `INSERT INTO ${t('ar_usuario_funcao')}
      (loja_id, usuario_id, funcao, criado_em, atualizado_em, criado_por, atualizado_por)
     VALUES (?, ?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP(), ?, ?)`,
    [lojaId, uid, f, por, por]
  );
  return { ok: true, usuario_funcao: { id: ins.insertId, usuario_id: uid, funcao: f } };
}

async function removerUsuarioFuncao(pool, { lojaId, id }) {
  const uid = Number(id);
  if (!uid) return { ok: false, status: 400, erro: 'Id inválido.' };
  const [r] = await pool.query(
    `DELETE FROM ${t('ar_usuario_funcao')} WHERE loja_id = ? AND id = ?`,
    [lojaId, uid]
  );
  if (!r || !r.affectedRows) return { ok: false, status: 404, erro: 'Registro não encontrado.' };
  return { ok: true };
}

/* ---- Fornecedores ---- */

async function salvarFornecedor(pool, { lojaId, matricula, id, body }) {
  const b = body || {};
  const nome = String(b.nome || '').trim().slice(0, 120);
  if (!nome) return { ok: false, status: 400, erro: 'Informe o nome.' };
  const cnpj = nfe.soDigitos(b.cnpj || '').slice(0, 14);
  if (cnpj && cnpj.length !== 14) {
    return { ok: false, status: 400, erro: 'O CNPJ precisa ter 14 dígitos.' };
  }
  if (!cnpj) {
    return { ok: false, status: 400, erro: 'Informe o CNPJ (chave do cadastro no módulo).' };
  }
  const tipo = TIPOS.has(String(b.tipo_carga || b.tipo || '').toUpperCase())
    ? String(b.tipo_carga || b.tipo).toUpperCase()
    : 'S';
  const transportadora = String(b.transportadora || '').trim().slice(0, 120);
  const tempo = b.tempo_medio_descarga_min != null && b.tempo_medio_descarga_min !== ''
    ? intPos(b.tempo_medio_descarga_min, 1, 999)
    : null;
  if (b.tempo_medio_descarga_min != null && b.tempo_medio_descarga_min !== '' && tempo == null) {
    return { ok: false, status: 400, erro: 'Tempo médio de descarga inválido.' };
  }
  const por = String(matricula || '').slice(0, 20);
  const fid = id ? Number(id) : null;

  if (fid) {
    const [rows] = await pool.query(
      `SELECT id FROM ${t('ar_fornecedor')} WHERE loja_id = ? AND id = ? LIMIT 1`,
      [lojaId, fid]
    );
    if (!rows || !rows[0]) return { ok: false, status: 404, erro: 'Fornecedor não encontrado.' };
    try {
      await pool.query(
        `UPDATE ${t('ar_fornecedor')} SET
          cnpj = ?, nome = ?, tipo_carga = ?, transportadora = ?,
          tempo_medio_descarga_min = ?, ativo = 1,
          atualizado_em = UTC_TIMESTAMP(), atualizado_por = ?
         WHERE id = ? AND loja_id = ?`,
        [cnpj, nome, tipo, transportadora, tempo, por, fid, lojaId]
      );
    } catch (err) {
      if (err && err.code === 'ER_DUP_ENTRY') {
        return { ok: false, status: 409, erro: 'Já existe fornecedor com esse CNPJ.' };
      }
      throw err;
    }
    return { ok: true, id: fid };
  }

  try {
    const [ins] = await pool.query(
      `INSERT INTO ${t('ar_fornecedor')}
        (loja_id, cnpj, nome, tipo_carga, transportadora, tempo_medio_descarga_min,
         usos, ativo, criado_em, atualizado_em, criado_por, atualizado_por)
       VALUES (?, ?, ?, ?, ?, ?, 0, 1, UTC_TIMESTAMP(), UTC_TIMESTAMP(), ?, ?)`,
      [lojaId, cnpj, nome, tipo, transportadora, tempo, por, por]
    );
    return { ok: true, id: ins.insertId };
  } catch (err) {
    if (err && err.code === 'ER_DUP_ENTRY') {
      // Reativa / atualiza se já existia inativo
      const [exist] = await pool.query(
        `SELECT id FROM ${t('ar_fornecedor')} WHERE loja_id = ? AND cnpj = ? LIMIT 1`,
        [lojaId, cnpj]
      );
      if (exist && exist[0]) {
        await pool.query(
          `UPDATE ${t('ar_fornecedor')} SET
            nome = ?, tipo_carga = ?, transportadora = ?,
            tempo_medio_descarga_min = ?, ativo = 1,
            atualizado_em = UTC_TIMESTAMP(), atualizado_por = ?
           WHERE id = ?`,
          [nome, tipo, transportadora, tempo, por, exist[0].id]
        );
        return { ok: true, id: exist[0].id };
      }
      return { ok: false, status: 409, erro: 'Já existe fornecedor com esse CNPJ.' };
    }
    throw err;
  }
}

async function excluirFornecedor(pool, { lojaId, matricula, id }) {
  const fid = Number(id);
  if (!fid) return { ok: false, status: 400, erro: 'Id inválido.' };
  const por = String(matricula || '').slice(0, 20);
  const [r] = await pool.query(
    `UPDATE ${t('ar_fornecedor')}
     SET ativo = 0, atualizado_em = UTC_TIMESTAMP(), atualizado_por = ?
     WHERE loja_id = ? AND id = ?`,
    [por, lojaId, fid]
  );
  if (!r || !r.affectedRows) return { ok: false, status: 404, erro: 'Fornecedor não encontrado.' };
  return { ok: true };
}

/* ---- Motoristas ---- */

async function salvarMotorista(pool, { lojaId, matricula, id, body }) {
  const b = body || {};
  const nome = String(b.nome || '').trim().slice(0, 120);
  const telefone = ctrl.telefoneDigitos(b.telefone);
  const placa = ctrl.placaNorm(b.placa);
  const transportadora = String(b.transportadora || '').trim().slice(0, 120);
  if (!nome) return { ok: false, status: 400, erro: 'Informe o nome.' };
  if (telefone.length < 10 || telefone.length > 11) {
    return { ok: false, status: 400, erro: 'Informe o telefone com DDD.' };
  }
  const por = String(matricula || '').slice(0, 20);
  const mid = id ? Number(id) : null;

  if (mid) {
    const [rows] = await pool.query(
      `SELECT id, telefone FROM ${t('ar_motorista')} WHERE loja_id = ? AND id = ? LIMIT 1`,
      [lojaId, mid]
    );
    if (!rows || !rows[0]) return { ok: false, status: 404, erro: 'Motorista não encontrado.' };
    try {
      await pool.query(
        `UPDATE ${t('ar_motorista')} SET
          telefone = ?, nome = ?, placa = ?, transportadora = ?, ativo = 1,
          atualizado_em = UTC_TIMESTAMP(), atualizado_por = ?
         WHERE id = ? AND loja_id = ?`,
        [telefone, nome, placa, transportadora, por, mid, lojaId]
      );
    } catch (err) {
      if (err && err.code === 'ER_DUP_ENTRY') {
        return { ok: false, status: 409, erro: 'Esse telefone já está cadastrado.' };
      }
      throw err;
    }
    return { ok: true, id: mid };
  }

  try {
    const [ins] = await pool.query(
      `INSERT INTO ${t('ar_motorista')}
        (loja_id, telefone, nome, placa, transportadora, usos, ativo,
         criado_em, atualizado_em, criado_por, atualizado_por)
       VALUES (?, ?, ?, ?, ?, 0, 1, UTC_TIMESTAMP(), UTC_TIMESTAMP(), ?, ?)`,
      [lojaId, telefone, nome, placa, transportadora, por, por]
    );
    return { ok: true, id: ins.insertId };
  } catch (err) {
    if (err && err.code === 'ER_DUP_ENTRY') {
      const [exist] = await pool.query(
        `SELECT id FROM ${t('ar_motorista')} WHERE loja_id = ? AND telefone = ? LIMIT 1`,
        [lojaId, telefone]
      );
      if (exist && exist[0]) {
        await pool.query(
          `UPDATE ${t('ar_motorista')} SET
            nome = ?, placa = ?, transportadora = ?, ativo = 1,
            atualizado_em = UTC_TIMESTAMP(), atualizado_por = ?
           WHERE id = ?`,
          [nome, placa, transportadora, por, exist[0].id]
        );
        return { ok: true, id: exist[0].id };
      }
      return { ok: false, status: 409, erro: 'Esse telefone já está cadastrado.' };
    }
    throw err;
  }
}

async function excluirMotorista(pool, { lojaId, matricula, id }) {
  const mid = Number(id);
  if (!mid) return { ok: false, status: 400, erro: 'Id inválido.' };
  const por = String(matricula || '').slice(0, 20);
  const [r] = await pool.query(
    `UPDATE ${t('ar_motorista')}
     SET ativo = 0, atualizado_em = UTC_TIMESTAMP(), atualizado_por = ?
     WHERE loja_id = ? AND id = ?`,
    [por, lojaId, mid]
  );
  if (!r || !r.affectedRows) return { ok: false, status: 404, erro: 'Motorista não encontrado.' };
  return { ok: true };
}

/* ---- Encerrar / reabrir ---- */

/**
 * Encerra o dia: marca dia_encerrado=1 só nos registros já finalizados.
 * As cargas ainda em aberto (aguardando/em_descarga) NÃO são encerradas —
 * elas passam a ser pendências do dia seguinte (fila prioritária com check-in).
 */
async function encerrarDia(pool, { lojaId, matricula, dataRef }) {
  const dia = dataRef || ctrl.dataRefHoje();
  const por = String(matricula || '').slice(0, 20);

  const [rows] = await pool.query(
    `SELECT id, status, ordem FROM ${t('ar_carga')}
     WHERE loja_id = ? AND data_ref = ? AND dia_encerrado = 0`,
    [lojaId, dia]
  );
  const cargas = rows || [];
  if (!cargas.length) {
    return { ok: true, data_ref: dia, encerrados: 0, pendentes: 0, ids: [] };
  }

  const abertos = cargas.filter((c) => ctrl.STATUS_FILA.has(c.status));
  const ids = cargas
    .filter((c) => !ctrl.STATUS_FILA.has(c.status))
    .map((c) => c.id);

  if (ids.length) {
    const placeholders = ids.map(() => '?').join(',');
    await pool.query(
      `UPDATE ${t('ar_carga')}
       SET dia_encerrado = 1, atualizado_em = UTC_TIMESTAMP(), atualizado_por = ?
       WHERE loja_id = ? AND id IN (${placeholders})`,
      [por, lojaId, ...ids]
    );

    for (const id of ids) {
      await ctrl.registrarLog(pool, {
        lojaId,
        cargaId: id,
        acao: 'Encerrou o dia',
        detalhe: `Dia ${dia}`,
        usuarioId: matricula
      });
    }
  }

  for (const c of abertos) {
    await ctrl.registrarLog(pool, {
      lojaId,
      cargaId: c.id,
      acao: 'Pendência para o dia seguinte',
      detalhe: `Dia ${dia} · ordem ${String(c.ordem).padStart(2, '0')} segue em aberto`,
      usuarioId: matricula
    });
  }

  return {
    ok: true,
    data_ref: dia,
    encerrados: ids.length,
    pendentes: abertos.length,
    manter_abertos: abertos.length,
    ids
  };
}

/**
 * Finaliza pendências antigas: cargas em aberto (aguardando/em_descarga) de
 * dias anteriores viram nao_compareceu, liberando o bloqueio de duplicata.
 * Preserva o dia atual.
 */
async function finalizarPendenciasAntigas(pool, { lojaId, matricula, ateData }) {
  const hoje = ctrl.dataRefHoje();
  const corte = /^\d{4}-\d{2}-\d{2}$/.test(String(ateData || ''))
    ? String(ateData)
    : hoje;
  const por = String(matricula || '').slice(0, 20);

  const [rows] = await pool.query(
    `SELECT id, ordem, data_ref, status FROM ${t('ar_carga')}
     WHERE loja_id = ? AND status IN ('aguardando','em_descarga') AND data_ref < ?
     ORDER BY data_ref ASC`,
    [lojaId, corte]
  );
  const cargas = rows || [];
  if (!cargas.length) {
    return { ok: true, finalizadas: 0, ids: [], ate: corte };
  }

  const ids = cargas.map((c) => c.id);
  const placeholders = ids.map(() => '?').join(',');
  await pool.query(
    `UPDATE ${t('ar_carga')}
     SET status = 'nao_compareceu',
         fim_em = UTC_TIMESTAMP(),
         dia_encerrado = 1,
         atualizado_em = UTC_TIMESTAMP(),
         atualizado_por = ?
     WHERE loja_id = ? AND id IN (${placeholders})`,
    [por, lojaId, ...ids]
  );

  for (const c of cargas) {
    await ctrl.registrarLog(pool, {
      lojaId,
      cargaId: c.id,
      acao: 'Finalizou pendência antiga',
      detalhe: `Dia ${ctrl.diaSql(c.data_ref)} · ordem ${String(c.ordem).padStart(2, '0')} → não compareceu`,
      usuarioId: matricula
    });
  }

  return {
    ok: true,
    ate: corte,
    finalizadas: ids.length,
    dias: [...new Set(cargas.map((c) => ctrl.diaSql(c.data_ref)))],
    ids
  };
}

/**
 * Reabre carga finalizada (concluido/parcial/recusado/nao_compareceu) → aguardando ou em_descarga.
 */
async function reabrirCarga(pool, { lojaId, matricula, id }) {
  const carga = await ctrl.carregarCarga(pool, lojaId, id);
  if (!carga) return { ok: false, status: 404, erro: 'Carga não encontrada.' };

  const finais = new Set(['concluido', 'parcial', 'recusado', 'nao_compareceu']);
  if (!finais.has(carga.status) && !carga.dia_encerrado) {
    return { ok: false, status: 400, erro: 'Só reabre registro finalizado ou encerrado.' };
  }

  const destino = carga.inicio_em ? 'em_descarga' : 'aguardando';
  const por = String(matricula || '').slice(0, 20);

  if (destino === 'aguardando') {
    const dup = await ctrl.duplicataFilaAtiva(pool, lojaId, {
      telefone: carga.telefone,
      placa: carga.placa,
      excluirCargaId: carga.id,
      dataRef: carga.data_ref
    });
    if (dup) {
      return {
        ok: false,
        status: 409,
        erro: `Já existe ${dup.tipo} na fila ativa (ordem ${String(dup.carga.ordem).padStart(2, '0')}).`
      };
    }
  }

  await pool.query(
    `UPDATE ${t('ar_carga')}
     SET status = ?,
         fim_em = NULL,
         motivo_recusa = '',
         dia_encerrado = 0,
         vol_rec = CASE WHEN ? = 'aguardando' THEN NULL ELSE vol_rec END,
         divergencia = CASE WHEN ? = 'aguardando' THEN 0 ELSE divergencia END,
         div_tipos = CASE WHEN ? = 'aguardando' THEN '' ELSE div_tipos END,
         div_obs = CASE WHEN ? = 'aguardando' THEN NULL ELSE div_obs END,
         atualizado_em = UTC_TIMESTAMP(),
         atualizado_por = ?
     WHERE id = ? AND loja_id = ?`,
    [destino, destino, destino, destino, destino, por, carga.id, lojaId]
  );

  await ctrl.registrarLog(pool, {
    lojaId,
    cargaId: carga.id,
    acao: 'Reabriu o registro',
    detalhe: `Status → ${destino}`,
    usuarioId: matricula
  });

  return {
    ok: true,
    carga: await ctrl.carregarCarga(pool, lojaId, carga.id)
  };
}

module.exports = {
  mapParametro,
  obterTudo,
  salvarParametros,
  listarConferentes,
  adicionarConferente,
  atualizarConferente,
  removerConferente,
  salvarUsuarioFuncao,
  removerUsuarioFuncao,
  salvarFornecedor,
  excluirFornecedor,
  salvarMotorista,
  excluirMotorista,
  encerrarDia,
  finalizarPendenciasAntigas,
  reabrirCarga
};
