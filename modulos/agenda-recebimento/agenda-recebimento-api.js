'use strict';

const path = require('path');
const express = require('express');
const auth = require('./adapters/auth');
const nfe = require('./adapters/nfe');
const ctrl = require('./services/controle');
const monitorSvc = require('./services/monitor');
const agendaSvc = require('./services/agenda');
const historicoSvc = require('./services/historico');
const indicadoresSvc = require('./services/indicadores');
const ajustesSvc = require('./services/ajustes');
const { aplicarMigracoes } = require('./migracao');

const PUBLIC_DIR = path.join(__dirname, 'public');

/** checkin_em caiu no dia de São Paulo de hoje? */
function mesmoDiaCheckin(utcSql) {
  if (!utcSql) return false;
  const ms = Date.parse(String(utcSql).replace(' ', 'T') + 'Z');
  if (!Number.isFinite(ms)) return false;
  return new Date(ms).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }) === ctrl.dataRefHoje();
}

function noStore(res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
}

function requireSessao(req, res, next) {
  const usuario = auth.lerSessao(req);
  if (!usuario) {
    return res.status(401).json({ erro: 'Faça login para continuar.' });
  }
  req.usuario = usuario;
  return next();
}

async function ctxReq(req, getConfNfPool, cnpjEfetivoFn) {
  const usuario = req.usuario;
  const lojaQuery = String((req.query && (req.query.loja || req.query.loja_id)) || '')
    .replace(/\D/g, '')
    .slice(0, 14);
  // AR_LOJA_ID = loja física do recebimento: todos os usuários e o monitor
  // leem/gravam a mesma partição (evita “só eu vejo o que cadastrei”).
  const envLoja = String(process.env.AR_LOJA_ID || '').replace(/\D/g, '').slice(0, 14);
  const lojaId = envLoja
    || auth.lojaIdDe(req, usuario)
    || lojaQuery;
  const matricula = auth.matriculaDe(usuario) || 'local';
  const { funcao } = await auth.obterFuncao(getConfNfPool, lojaId, matricula, {
    admin: Boolean(usuario && usuario.admin),
    pularLogin: Boolean(usuario && usuario.pularLogin)
  });
  let estab = '';
  if (typeof cnpjEfetivoFn === 'function') {
    estab = String(cnpjEfetivoFn(req, usuario.cnpj) || '').replace(/\D/g, '');
  } else {
    estab = String(usuario.cnpj || '').replace(/\D/g, '');
  }
  if (!lojaId) {
    const err = new Error('Loja não identificada na sessão. Defina CNPJ do usuário, AR_LOJA_ID ou ?loja=.');
    err.status = 400;
    throw err;
  }
  return { usuario, lojaId, matricula, funcao, estab: estab || lojaId, pool: getConfNfPool() };
}

function negar(res, msg) {
  return res.status(403).json({ erro: msg || 'Sem permissão.' });
}

/**
 * @param {import('express').Express} app
 * @param {{ getPool?: Function, getConfNfPool?: Function, xml2js?: unknown, cnpjEfetivo?: Function }} options
 */
function registerAgendaRecebimentoRoutes(app, options = {}) {
  const {
    getPool,
    getConfNfPool,
    xml2js,
    cnpjEfetivo
  } = options;

  // --- HTML / assets ---
  app.get('/agenda-recebimento.html', (_req, res) => {
    noStore(res);
    res.sendFile(path.join(PUBLIC_DIR, 'agenda-recebimento.html'));
  });

  app.get('/agenda-recebimento/monitor.html', (_req, res) => {
    noStore(res);
    res.sendFile(path.join(PUBLIC_DIR, 'monitor.html'));
  });

  // Entrada dedicada para Android TV / kiosk (mesma UI, meta PWA + wake lock)
  app.get('/agenda-recebimento/tv.html', (_req, res) => {
    noStore(res);
    res.sendFile(path.join(PUBLIC_DIR, 'tv.html'));
  });
  app.get(['/monitor-tv', '/monitor-tv.html'], (req, res) => {
    const i = String(req.url || '').indexOf('?');
    const qs = i >= 0 ? String(req.url).slice(i) : '';
    res.redirect(302, `/agenda-recebimento/tv.html${qs}`);
  });

  app.use('/agenda-recebimento', express.static(PUBLIC_DIR, {
    index: false,
    fallthrough: true,
    setHeaders(res) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  }));

  // --- Health / me ---
  app.get('/api/ar/health', (_req, res) => {
    res.json({
      ok: true,
      modulo: 'agenda-recebimento',
      etapa: 6,
      monitorTokenConfigurado: Boolean(String(process.env.AR_MONITOR_TOKEN || '').trim())
    });
  });

  app.get('/api/ar/me', requireSessao, async (req, res) => {
    try {
      const usuario = req.usuario;
      const lojaId = String(process.env.AR_LOJA_ID || '').replace(/\D/g, '').slice(0, 14)
        || auth.lojaIdDe(req, usuario);
      const matricula = auth.matriculaDe(usuario);
      const { funcao, origem } = await auth.obterFuncao(getConfNfPool, lojaId, matricula, {
        admin: Boolean(usuario.admin),
        pularLogin: Boolean(usuario.pularLogin)
      });
      res.json({
        matricula,
        nome: usuario.nome || '',
        cnpj: usuario.cnpj || '',
        fantasia: usuario.fantasia || '',
        lojaId,
        funcao,
        funcaoOrigem: origem,
        admin: Boolean(usuario.admin),
        todasLojas: Boolean(usuario.todasLojas),
        serverId: usuario.serverId || '',
        funcoesValidas: [...auth.FUNCOES_VALIDAS],
        permissoes: Object.fromEntries(
          Object.keys(auth.PERMISSOES).map((acao) => [acao, auth.pode(acao, funcao)])
        )
      });
    } catch (err) {
      console.error('[AR] /api/ar/me:', err);
      res.status(500).json({ erro: 'Falha ao obter perfil do módulo.' });
    }
  });

  // --- Bipar / validar NF ---
  app.get('/api/ar/nfe/validar-chave', requireSessao, (req, res) => {
    const resultado = nfe.validarChave(req.query.chave || req.query.q || '');
    if (!resultado.ok) {
      return res.status(400).json({ ok: false, erro: resultado.erro, chave: resultado.chave });
    }
    return res.json({
      ok: true,
      chave: resultado.chave,
      preview: nfe.extrairPreviewChave(resultado.chave),
      links: nfe.linksDocumento(resultado.chave)
    });
  });

  app.post('/api/ar/nfe/bipar', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const chave = (req.body && (req.body.chave || req.body.q)) || '';
      const resultado = await nfe.biparChave({
        getPool,
        xml2js,
        chaveRaw: chave,
        estab: ctx.estab || ctx.lojaId,
        consultarSefaz: req.body && req.body.sefaz === false ? false : true
      });

      if (resultado.ok && resultado.chave) {
        const usada = await ctrl.chaveJaUsada(ctx.pool, resultado.chave);
        if (usada) {
          return res.status(409).json({
            ok: false,
            erro: `NF-e já na ordem ${String(usada.ordem).padStart(2, '0')} (${usada.data_ref}, ${usada.status}).`,
            carga: usada
          });
        }
      }

      if (!resultado.ok) {
        return res.status(resultado.bloqueado ? 422 : 400).json(resultado);
      }
      return res.json(resultado);
    } catch (err) {
      console.error('[AR] bipar:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha ao bipar NF-e.' });
    }
  });

  // --- Motorista conhecido ---
  app.get('/api/ar/motorista', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const mot = await ctrl.buscarMotorista(ctx.pool, ctx.lojaId, req.query.telefone || '');
      res.json({ ok: true, motorista: mot });
    } catch (err) {
      console.error('[AR] motorista:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha.' });
    }
  });

  // --- Dia / lista ---
  app.get('/api/ar/dia', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      await ctrl.garantirParametro(ctx.pool, ctx.lojaId, ctx.matricula);
      const data = await ctrl.listarDia(ctx.pool, ctx.lojaId, req.query.data || null);
      res.json({ ok: true, funcao: ctx.funcao, ...data });
    } catch (err) {
      console.error('[AR] dia:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha ao listar o dia.' });
    }
  });

  // --- Registrar chegada ---
  app.post('/api/ar/carga', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('registrar', ctx.funcao);
      if (neg) return negar(res, neg);

      if (req.body && req.body.prioridade) {
        const negP = auth.exigirPermissao('prioridade', ctx.funcao);
        if (negP) return negar(res, 'Só o encarregado pode passar à frente da fila.');
      }

      const out = await ctrl.registrarChegada(ctx.pool, {
        lojaId: ctx.lojaId,
        matricula: ctx.matricula,
        body: req.body || {},
        getPool,
        estab: ctx.estab || ctx.lojaId
      });
      if (!out.ok) return res.status(out.status || 400).json(out);
      return res.status(201).json(out);
    } catch (err) {
      console.error('[AR] carga POST:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha ao registrar chegada.' });
    }
  });

  // --- Detalhe ---
  app.get('/api/ar/carga/:id', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const carga = await ctrl.carregarCarga(ctx.pool, ctx.lojaId, Number(req.params.id));
      if (!carga) return res.status(404).json({ erro: 'Carga não encontrada.' });
      const logs = await ctrl.listarLogs(ctx.pool, carga.id);
      res.json({ ok: true, carga, logs });
    } catch (err) {
      console.error('[AR] carga GET:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha.' });
    }
  });

  // --- Editar ---
  app.patch('/api/ar/carga/:id', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('editar', ctx.funcao);
      if (neg) return negar(res, neg);

      const id = Number(req.params.id);
      const carga = await ctrl.carregarCarga(ctx.pool, ctx.lojaId, id);
      if (!carga) return res.status(404).json({ erro: 'Carga não encontrada.' });

      const b = req.body || {};
      const telefone = b.telefone != null ? ctrl.telefoneDigitos(b.telefone) : carga.telefone;
      const placa = b.placa != null ? ctrl.placaNorm(b.placa) : carga.placa;
      const nome = b.motorista_nome != null ? String(b.motorista_nome).trim() : carga.motorista_nome;
      const transportadora = b.transportadora != null
        ? String(b.transportadora).trim().slice(0, 120)
        : carga.transportadora;
      const fornecedor = b.fornecedor_nome != null
        ? String(b.fornecedor_nome).trim().slice(0, 120)
        : carga.fornecedor_nome;
      const tipo = ctrl.TIPOS_CARGA.has(String(b.tipo_carga || '').toUpperCase())
        ? String(b.tipo_carga).toUpperCase()
        : carga.tipo_carga;
      const volNf = b.vol_nf != null ? Math.max(0, parseInt(b.vol_nf, 10) || 0) : carga.vol_nf;

      if (telefone.length < 10) {
        return res.status(400).json({ erro: 'Telefone inválido.' });
      }
      if (!nome || !fornecedor) {
        return res.status(400).json({ erro: 'Nome e fornecedor são obrigatórios.' });
      }

      if (ctrl.STATUS_FILA.has(carga.status)) {
        const dup = await ctrl.duplicataFilaAtiva(ctx.pool, ctx.lojaId, {
          telefone,
          placa,
          excluirCargaId: id,
          dataRef: carga.data_ref
        });
        if (dup) {
          return res.status(409).json({
            erro: `Já existe ${dup.tipo} na fila ativa (ordem ${String(dup.carga.ordem).padStart(2, '0')}).`
          });
        }
      }

      const sets = [
        'motorista_nome = ?', 'telefone = ?', 'placa = ?', 'transportadora = ?',
        'fornecedor_nome = ?', 'tipo_carga = ?', 'vol_nf = ?',
        'atualizado_em = UTC_TIMESTAMP()', 'atualizado_por = ?'
      ];
      const params = [nome, telefone, placa, transportadora, fornecedor, tipo, volNf, ctx.matricula];

      if (Array.isArray(b.conferentes) && carga.status === 'em_descarga') {
        sets.push('conferentes = ?');
        params.push(ctrl.joinConferentes(b.conferentes));
      }
      if (b.vol_rec != null && ctrl.STATUS_FINAL.has(carga.status)) {
        sets.push('vol_rec = ?');
        params.push(Math.max(0, parseInt(b.vol_rec, 10) || 0));
      }

      params.push(ctx.lojaId, id);
      await ctx.pool.query(
        `UPDATE ${ctrl.t('ar_carga')} SET ${sets.join(', ')} WHERE loja_id = ? AND id = ?`,
        params
      );

      await ctrl.registrarLog(ctx.pool, {
        lojaId: ctx.lojaId,
        cargaId: id,
        acao: 'Editou o registro',
        detalhe: '',
        usuarioId: ctx.matricula
      });

      const atualizada = await ctrl.carregarCarga(ctx.pool, ctx.lojaId, id);
      res.json({ ok: true, carga: atualizada });
    } catch (err) {
      console.error('[AR] carga PATCH:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha ao editar.' });
    }
  });

  // --- Chamar ---
  app.post('/api/ar/carga/:id/chamar', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('chamar', ctx.funcao);
      if (neg) return negar(res, neg);

      const id = Number(req.params.id);
      const carga = await ctrl.carregarCarga(ctx.pool, ctx.lojaId, id);
      if (!carga) return res.status(404).json({ erro: 'Carga não encontrada.' });
      if (carga.status !== 'aguardando') {
        return res.status(400).json({ erro: 'Só é possível chamar quem está aguardando.' });
      }

      // Pendência de dia anterior: exige check-in feito HOJE antes de ser chamada
      if (String(carga.data_ref) < ctrl.dataRefHoje() && !mesmoDiaCheckin(carga.checkin_em)) {
        return res.status(409).json({
          erro: `Pendência de ${carga.data_ref}: o motorista precisa fazer o check-in antes de ser chamado.`,
          exige_checkin: true
        });
      }

      const ate = new Date(Date.now() + ctrl.CHAMADA_SEGUNDOS * 1000)
        .toISOString()
        .slice(0, 19)
        .replace('T', ' ');

      await ctrl.garantirParametro(ctx.pool, ctx.lojaId, ctx.matricula);
      await ctx.pool.query(
        `UPDATE ${ctrl.t('ar_parametro')}
         SET chamada_carga_id = ?, chamada_ate = ?, atualizado_em = UTC_TIMESTAMP(), atualizado_por = ?
         WHERE loja_id = ?`,
        [id, ate, ctx.matricula, ctx.lojaId]
      );
      await ctx.pool.query(
        `UPDATE ${ctrl.t('ar_carga')}
         SET chamada_em = UTC_TIMESTAMP(), chamadas = chamadas + 1,
             atualizado_em = UTC_TIMESTAMP(), atualizado_por = ?
         WHERE id = ? AND loja_id = ?`,
        [ctx.matricula, id, ctx.lojaId]
      );
      await ctrl.registrarLog(ctx.pool, {
        lojaId: ctx.lojaId,
        cargaId: id,
        acao: 'Chamou o motorista',
        detalhe: `TV ${ctrl.CHAMADA_SEGUNDOS}s`,
        usuarioId: ctx.matricula
      });

      const atualizada = await ctrl.carregarCarga(ctx.pool, ctx.lojaId, id);
      res.json({
        ok: true,
        carga: atualizada,
        chamada: { carga_id: id, ate, segundos: ctrl.CHAMADA_SEGUNDOS }
      });
    } catch (err) {
      console.error('[AR] chamar:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha ao chamar.' });
    }
  });

  // --- Check-in de pendência de dia anterior ---
  app.post('/api/ar/carga/:id/checkin', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('chamar', ctx.funcao);
      if (neg) return negar(res, neg);

      const out = await ctrl.checkinPendente(ctx.pool, {
        lojaId: ctx.lojaId,
        matricula: ctx.matricula,
        id: Number(req.params.id)
      });
      if (!out.ok) return res.status(out.status || 400).json(out);
      return res.json(out);
    } catch (err) {
      console.error('[AR] checkin:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha no check-in.' });
    }
  });

  // --- WhatsApp ---
  app.post('/api/ar/carga/:id/whatsapp', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('whatsapp', ctx.funcao);
      if (neg) return negar(res, neg);

      const id = Number(req.params.id);
      const carga = await ctrl.carregarCarga(ctx.pool, ctx.lojaId, id);
      if (!carga) return res.status(404).json({ erro: 'Carga não encontrada.' });
      if (!carga.telefone) {
        return res.status(400).json({ erro: 'Carga sem telefone.' });
      }

      const lojaNome = ctrl.lojaNomeWhatsApp(ctx.usuario && ctx.usuario.fantasia);
      const texto = (req.body && req.body.mensagem)
        || ctrl.mensagemWhatsApp(carga, lojaNome);
      const url = ctrl.urlWhatsApp(carga.telefone, texto);

      await ctx.pool.query(
        `UPDATE ${ctrl.t('ar_carga')}
         SET whatsapp_em = UTC_TIMESTAMP(), atualizado_em = UTC_TIMESTAMP(), atualizado_por = ?
         WHERE id = ? AND loja_id = ?`,
        [ctx.matricula, id, ctx.lojaId]
      );
      await ctrl.registrarLog(ctx.pool, {
        lojaId: ctx.lojaId,
        cargaId: id,
        acao: 'Avisou pelo WhatsApp',
        detalhe: '',
        usuarioId: ctx.matricula
      });

      res.json({ ok: true, url, mensagem: texto });
    } catch (err) {
      console.error('[AR] whatsapp:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha.' });
    }
  });

  // --- Iniciar descarga ---
  app.post('/api/ar/carga/:id/iniciar', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('iniciar', ctx.funcao);
      if (neg) return negar(res, neg);

      const id = Number(req.params.id);
      const carga = await ctrl.carregarCarga(ctx.pool, ctx.lojaId, id);
      if (!carga) return res.status(404).json({ erro: 'Carga não encontrada.' });
      if (carga.status !== 'aguardando') {
        return res.status(400).json({ erro: 'Só inicia quem está aguardando.' });
      }

      const conferentes = Array.isArray(req.body && req.body.conferentes)
        ? req.body.conferentes.map((s) => String(s).trim()).filter(Boolean)
        : [];
      if (!conferentes.length) {
        return res.status(400).json({ erro: 'Selecione ao menos um conferente.' });
      }

      const dia = await ctrl.listarDia(ctx.pool, ctx.lojaId, carga.data_ref);
      if (dia.portao.ocupado && ctx.funcao !== 'encarregado') {
        return res.status(409).json({
          erro: 'Portão ocupado. Só o encarregado pode liberar outra descarga.',
          portao: dia.portao
        });
      }
      if (dia.portao.ocupado && !(req.body && req.body.forcar)) {
        return res.status(409).json({
          erro: 'Portão ocupado. Confirme forcar=true para liberar (encarregado).',
          portao: dia.portao,
          exigeForcar: true
        });
      }

      await ctx.pool.query(
        `UPDATE ${ctrl.t('ar_carga')}
         SET status = 'em_descarga', inicio_em = UTC_TIMESTAMP(), conferentes = ?,
             atualizado_em = UTC_TIMESTAMP(), atualizado_por = ?
         WHERE id = ? AND loja_id = ?`,
        [ctrl.joinConferentes(conferentes), ctx.matricula, id, ctx.lojaId]
      );      await ctrl.registrarLog(ctx.pool, {
        lojaId: ctx.lojaId,
        cargaId: id,
        acao: 'Iniciou a descarga',
        detalhe: `Conferentes: ${conferentes.join(', ')}`,
        usuarioId: ctx.matricula
      });

      res.json({ ok: true, carga: await ctrl.carregarCarga(ctx.pool, ctx.lojaId, id) });
    } catch (err) {
      console.error('[AR] iniciar:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha ao iniciar.' });
    }
  });

  // --- Finalizar ---
  app.post('/api/ar/carga/:id/finalizar', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('finalizar', ctx.funcao);
      if (neg) return negar(res, neg);

      const id = Number(req.params.id);
      const carga = await ctrl.carregarCarga(ctx.pool, ctx.lojaId, id);
      if (!carga) return res.status(404).json({ erro: 'Carga não encontrada.' });
      if (carga.status !== 'em_descarga') {
        return res.status(400).json({ erro: 'Só finaliza carga em descarga.' });
      }

      const b = req.body || {};
      const volRec = parseInt(b.vol_rec, 10);
      if (!Number.isFinite(volRec) || volRec < 0) {
        return res.status(400).json({ erro: 'Informe os volumes recebidos.' });
      }
      let conferentes = Array.isArray(b.conferentes)
        ? b.conferentes.map((s) => String(s).trim()).filter(Boolean)
        : carga.conferentes;
      if (!conferentes.length) {
        return res.status(400).json({ erro: 'Informe o(s) conferente(s).' });
      }

      const volNf = Number(carga.vol_nf) || 0;
      const diverge = volRec !== volNf;
      let divTipos = [];
      let divObs = String(b.div_obs || '').trim();
      if (diverge) {
        divTipos = (Array.isArray(b.div_tipos) ? b.div_tipos : String(b.div_tipos || '').split('|'))
          .map((x) => String(x).trim().toLowerCase())
          .filter((x) => ctrl.DIV_TIPOS.has(x));
        if (!divTipos.length) {
          return res.status(400).json({
            erro: 'Volumes diferentes da NF: escolha o tipo de divergência.'
          });
        }
        if (!divObs) {
          return res.status(400).json({ erro: 'Descreva a divergência.' });
        }
      }

      const status = diverge ? 'parcial' : 'concluido';
      await ctx.pool.query(
        `UPDATE ${ctrl.t('ar_carga')}
         SET status = ?, vol_rec = ?, conferentes = ?, divergencia = ?,
             div_tipos = ?, div_obs = ?, fim_em = UTC_TIMESTAMP(),
             atualizado_em = UTC_TIMESTAMP(), atualizado_por = ?
         WHERE id = ? AND loja_id = ?`,
        [
          status,
          volRec,
          ctrl.joinConferentes(conferentes),
          diverge ? 1 : 0,
          divTipos.join('|'),
          diverge ? divObs : '',
          ctx.matricula,
          id,
          ctx.lojaId
        ]
      );
      await ctrl.registrarLog(ctx.pool, {
        lojaId: ctx.lojaId,
        cargaId: id,
        acao: diverge ? 'Finalizou: recebido parcial' : 'Finalizou: concluído',
        detalhe: `${volRec} de ${volNf} volumes${diverge ? `. Divergência: ${divTipos.join(', ')}` : ''}`,
        usuarioId: ctx.matricula
      });

      res.json({ ok: true, carga: await ctrl.carregarCarga(ctx.pool, ctx.lojaId, id) });
    } catch (err) {
      console.error('[AR] finalizar:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha ao finalizar.' });
    }
  });

  // --- Devolver à fila ---
  app.post('/api/ar/carga/:id/devolver', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('devolver', ctx.funcao);
      if (neg) return negar(res, neg);

      const id = Number(req.params.id);
      const carga = await ctrl.carregarCarga(ctx.pool, ctx.lojaId, id);
      if (!carga) return res.status(404).json({ erro: 'Carga não encontrada.' });
      if (carga.status !== 'em_descarga') {
        return res.status(400).json({ erro: 'Só devolve quem está em descarga.' });
      }

      await ctx.pool.query(
        `UPDATE ${ctrl.t('ar_carga')}
         SET status = 'aguardando', inicio_em = NULL, conferentes = '',
             atualizado_em = UTC_TIMESTAMP(), atualizado_por = ?
         WHERE id = ? AND loja_id = ?`,
        [ctx.matricula, id, ctx.lojaId]
      );
      await ctrl.registrarLog(ctx.pool, {
        lojaId: ctx.lojaId,
        cargaId: id,
        acao: 'Devolveu para a fila',
        detalhe: '',
        usuarioId: ctx.matricula
      });

      res.json({ ok: true, carga: await ctrl.carregarCarga(ctx.pool, ctx.lojaId, id) });
    } catch (err) {
      console.error('[AR] devolver:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha.' });
    }
  });

  // --- Recusar ---
  app.post('/api/ar/carga/:id/recusar', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('recusar', ctx.funcao);
      if (neg) return negar(res, neg);

      const id = Number(req.params.id);
      const carga = await ctrl.carregarCarga(ctx.pool, ctx.lojaId, id);
      if (!carga) return res.status(404).json({ erro: 'Carga não encontrada.' });
      if (!ctrl.STATUS_FILA.has(carga.status)) {
        return res.status(400).json({ erro: 'Só recusa carga na fila ou em descarga.' });
      }
      const motivo = String((req.body && req.body.motivo) || '').trim().slice(0, 500);
      if (!motivo) return res.status(400).json({ erro: 'Informe o motivo da recusa.' });

      await ctx.pool.query(
        `UPDATE ${ctrl.t('ar_carga')}
         SET status = 'recusado', motivo_recusa = ?, fim_em = UTC_TIMESTAMP(),
             atualizado_em = UTC_TIMESTAMP(), atualizado_por = ?
         WHERE id = ? AND loja_id = ?`,
        [motivo, ctx.matricula, id, ctx.lojaId]
      );
      await ctrl.registrarLog(ctx.pool, {
        lojaId: ctx.lojaId,
        cargaId: id,
        acao: 'Recusou a carga',
        detalhe: motivo,
        usuarioId: ctx.matricula
      });

      res.json({ ok: true, carga: await ctrl.carregarCarga(ctx.pool, ctx.lojaId, id) });
    } catch (err) {
      console.error('[AR] recusar:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha.' });
    }
  });

  // --- Prioridade on/off ---
  app.post('/api/ar/carga/:id/prioridade', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('prioridade', ctx.funcao);
      if (neg) return negar(res, neg);

      const id = Number(req.params.id);
      const carga = await ctrl.carregarCarga(ctx.pool, ctx.lojaId, id);
      if (!carga) return res.status(404).json({ erro: 'Carga não encontrada.' });
      if (carga.status !== 'aguardando') {
        return res.status(400).json({ erro: 'Prioridade só na fila de espera.' });
      }

      let novo;
      if (req.body && Object.prototype.hasOwnProperty.call(req.body, 'prioridade')) {
        novo = Boolean(req.body.prioridade);
      } else {
        novo = !carga.prioridade;
      }

      const justificativa = String((req.body && req.body.justificativa) || '').trim().slice(0, 500);
      if (novo && !justificativa && !carga.justificativa_prioridade) {
        return res.status(400).json({ erro: 'Informe a justificativa da prioridade.' });
      }

      await ctx.pool.query(
        `UPDATE ${ctrl.t('ar_carga')}
         SET prioridade = ?, justificativa_prioridade = ?,
             prioridade_em = ${novo ? 'UTC_TIMESTAMP()' : 'NULL'},
             atualizado_em = UTC_TIMESTAMP(), atualizado_por = ?
         WHERE id = ? AND loja_id = ?`,
        [
          novo ? 1 : 0,
          novo ? (justificativa || carga.justificativa_prioridade) : '',
          ctx.matricula,
          id,
          ctx.lojaId
        ]
      );
      await ctrl.registrarLog(ctx.pool, {
        lojaId: ctx.lojaId,
        cargaId: id,
        acao: novo ? 'Deu prioridade' : 'Tirou a prioridade',
        detalhe: novo ? (justificativa || carga.justificativa_prioridade) : '',
        usuarioId: ctx.matricula
      });

      res.json({ ok: true, carga: await ctrl.carregarCarga(ctx.pool, ctx.lojaId, id) });
    } catch (err) {
      console.error('[AR] prioridade:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha.' });
    }
  });

  // --- Agenda CRUD ---
  app.get('/api/ar/agenda', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      await ctrl.garantirParametro(ctx.pool, ctx.lojaId, ctx.matricula);
      const dataRef = req.query.data || ctrl.dataRefHoje();
      const param = await ctrl.garantirParametro(ctx.pool, ctx.lojaId, ctx.matricula);

      await agendaSvc.marcarNaoCompareceu(ctx.pool, {
        lojaId: ctx.lojaId,
        matricula: ctx.matricula,
        dataRef,
        param
      });

      const [cargaRows] = await ctx.pool.query(
        `SELECT id, agenda_id, status, chegada_em, fornecedor_nome, fornecedor_cnpj
         FROM ${ctrl.t('ar_carga')}
         WHERE loja_id = ? AND data_ref = ? AND dia_encerrado = 0`,
        [ctx.lojaId, dataRef]
      );
      const cargas = (cargaRows || []).map((r) => ({
        id: r.id,
        agenda_id: r.agenda_id,
        status: r.status,
        chegada_em: r.chegada_em,
        fornecedor_nome: r.fornecedor_nome,
        fornecedor_cnpj: r.fornecedor_cnpj
      }));

      const hoje = await agendaSvc.enriquecerDoDia(
        ctx.pool, ctx.lojaId, dataRef, cargas, param
      );
      const todos = await agendaSvc.listarTodos(ctx.pool, ctx.lojaId);
      const fornecedores = await agendaSvc.listarFornecedoresSugestao(
        ctx.pool, ctx.lojaId
      );

      res.json({
        ok: true,
        data_ref: dataRef,
        tolerancia_agenda_min: param.tolerancia_agenda_min == null
          ? 30
          : Number(param.tolerancia_agenda_min),
        hoje,
        todos,
        fornecedores,
        funcao: ctx.funcao
      });
    } catch (err) {
      console.error('[AR] agenda GET:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha ao listar agenda.' });
    }
  });

  app.post('/api/ar/agenda', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('agenda', ctx.funcao);
      if (neg) return negar(res, neg);
      const out = await agendaSvc.criar(ctx.pool, {
        lojaId: ctx.lojaId,
        matricula: ctx.matricula,
        body: req.body || {}
      });
      if (!out.ok) return res.status(out.status || 400).json(out);
      return res.status(201).json(out);
    } catch (err) {
      console.error('[AR] agenda POST:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha ao criar agendamento.' });
    }
  });

  app.put('/api/ar/agenda/:id', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('agenda', ctx.funcao);
      if (neg) return negar(res, neg);
      const out = await agendaSvc.atualizar(ctx.pool, {
        lojaId: ctx.lojaId,
        matricula: ctx.matricula,
        id: Number(req.params.id),
        body: req.body || {}
      });
      if (!out.ok) return res.status(out.status || 400).json(out);
      return res.json(out);
    } catch (err) {
      console.error('[AR] agenda PUT:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha ao editar agendamento.' });
    }
  });

  app.patch('/api/ar/agenda/:id', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('agenda', ctx.funcao);
      if (neg) return negar(res, neg);
      const out = await agendaSvc.atualizar(ctx.pool, {
        lojaId: ctx.lojaId,
        matricula: ctx.matricula,
        id: Number(req.params.id),
        body: req.body || {}
      });
      if (!out.ok) return res.status(out.status || 400).json(out);
      return res.json(out);
    } catch (err) {
      console.error('[AR] agenda PATCH:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha ao editar agendamento.' });
    }
  });

  app.delete('/api/ar/agenda/:id', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('agenda', ctx.funcao);
      if (neg) return negar(res, neg);
      const out = await agendaSvc.excluir(ctx.pool, {
        lojaId: ctx.lojaId,
        matricula: ctx.matricula,
        id: Number(req.params.id)
      });
      if (!out.ok) return res.status(out.status || 400).json(out);
      return res.json(out);
    } catch (err) {
      console.error('[AR] agenda DELETE:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha ao excluir agendamento.' });
    }
  });

  // Job/endpoint leve — registrar antes de rotas :id genéricas futuras
  app.post('/api/ar/agenda/marcar-nao-compareceu', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('agenda', ctx.funcao);
      if (neg) return negar(res, neg);
      const param = await ctrl.garantirParametro(ctx.pool, ctx.lojaId, ctx.matricula);
      const dataRef = (req.body && req.body.data) || req.query.data || ctrl.dataRefHoje();
      const forcar = Boolean(req.body && (req.body.forcar || req.body.force));
      const out = await agendaSvc.marcarNaoCompareceu(ctx.pool, {
        lojaId: ctx.lojaId,
        matricula: ctx.matricula,
        dataRef,
        param,
        forcar
      });
      return res.json(out);
    } catch (err) {
      console.error('[AR] marcar-nao-compareceu:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha.' });
    }
  });

  app.post('/api/ar/agenda/:id/chegou', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('agenda', ctx.funcao);
      if (neg) return negar(res, neg);

      const param = await ctrl.garantirParametro(ctx.pool, ctx.lojaId, ctx.matricula);
      const dataRef = ctrl.dataRefHoje();
      const [cargaRows] = await ctx.pool.query(
        `SELECT id, agenda_id, status, chegada_em, fornecedor_nome, fornecedor_cnpj
         FROM ${ctrl.t('ar_carga')}
         WHERE loja_id = ? AND data_ref = ? AND dia_encerrado = 0`,
        [ctx.lojaId, dataRef]
      );
      const cargas = (cargaRows || []).map((r) => ({
        id: r.id,
        agenda_id: r.agenda_id,
        status: r.status,
        chegada_em: r.chegada_em,
        fornecedor_nome: r.fornecedor_nome,
        fornecedor_cnpj: r.fornecedor_cnpj
      }));

      const out = await agendaSvc.acaoChegou(ctx.pool, {
        lojaId: ctx.lojaId,
        matricula: ctx.matricula,
        id: Number(req.params.id),
        param,
        cargasDoDia: cargas
      });
      if (!out.ok) return res.status(out.status || 400).json(out);

      let carga = null;
      if (out.carga_id) {
        carga = await ctrl.carregarCarga(ctx.pool, ctx.lojaId, out.carga_id);
      }
      return res.json({ ...out, carga });
    } catch (err) {
      console.error('[AR] agenda chegou:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha.' });
    }
  });

  // --- Histórico ---
  app.get('/api/ar/historico/export', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('historico', ctx.funcao);
      if (neg) return negar(res, neg);
      const out = await historicoSvc.exportar(ctx.pool, ctx.lojaId, {
        de: req.query.de,
        ate: req.query.ate,
        q: req.query.q,
        status: req.query.status || req.query.st
      });
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${out.nome}"`);
      return res.send(out.csv);
    } catch (err) {
      console.error('[AR] historico export:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha ao exportar.' });
    }
  });

  app.get('/api/ar/historico/:id', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('historico', ctx.funcao);
      if (neg) return negar(res, neg);
      const out = await historicoSvc.detalhe(ctx.pool, ctx.lojaId, req.params.id);
      if (!out.ok) return res.status(out.status || 404).json(out);
      return res.json(out);
    } catch (err) {
      console.error('[AR] historico GET id:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha.' });
    }
  });

  app.get('/api/ar/historico', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('historico', ctx.funcao);
      if (neg) return negar(res, neg);
      const out = await historicoSvc.listar(ctx.pool, ctx.lojaId, {
        de: req.query.de,
        ate: req.query.ate,
        q: req.query.q,
        status: req.query.status || req.query.st,
        limit: req.query.limit
      });
      return res.json({ ...out, funcao: ctx.funcao });
    } catch (err) {
      console.error('[AR] historico GET:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha ao listar histórico.' });
    }
  });

  // --- Indicadores ---
  app.get('/api/ar/indicadores', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('indicadores', ctx.funcao);
      if (neg) return negar(res, neg);
      const out = await indicadoresSvc.calcular(ctx.pool, ctx.lojaId, {
        dias: req.query.dias,
        de: req.query.de,
        ate: req.query.ate
      });
      return res.json({ ...out, funcao: ctx.funcao });
    } catch (err) {
      console.error('[AR] indicadores:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha ao calcular indicadores.' });
    }
  });

  // --- Ajustes (só encarregado nas mutações) ---
  app.get('/api/ar/ajustes', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('ajustes', ctx.funcao);
      if (neg) return negar(res, neg);
      const out = await ajustesSvc.obterTudo(ctx.pool, {
        lojaId: ctx.lojaId,
        matricula: ctx.matricula,
        meNome: ctx.usuario.nome || '',
        meFuncao: ctx.funcao
      });
      return res.json({ ...out, funcao: ctx.funcao });
    } catch (err) {
      console.error('[AR] ajustes GET:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha ao carregar ajustes.' });
    }
  });

  app.put('/api/ar/ajustes', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('ajustes', ctx.funcao);
      if (neg) return negar(res, neg);
      const out = await ajustesSvc.salvarParametros(ctx.pool, {
        lojaId: ctx.lojaId,
        matricula: ctx.matricula,
        body: req.body || {}
      });
      if (!out.ok) return res.status(out.status || 400).json(out);
      return res.json(out);
    } catch (err) {
      console.error('[AR] ajustes PUT:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha ao salvar ajustes.' });
    }
  });

  app.patch('/api/ar/ajustes', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('ajustes', ctx.funcao);
      if (neg) return negar(res, neg);
      const out = await ajustesSvc.salvarParametros(ctx.pool, {
        lojaId: ctx.lojaId,
        matricula: ctx.matricula,
        body: req.body || {}
      });
      if (!out.ok) return res.status(out.status || 400).json(out);
      return res.json(out);
    } catch (err) {
      console.error('[AR] ajustes PATCH:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha ao salvar ajustes.' });
    }
  });

  // Conferentes
  app.get('/api/ar/conferentes', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const out = await ajustesSvc.listarConferentes(ctx.pool, ctx.lojaId);
      return res.json(out);
    } catch (err) {
      console.error('[AR] conferentes GET:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha.' });
    }
  });

  app.post('/api/ar/conferentes', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('ajustes', ctx.funcao);
      if (neg) return negar(res, neg);
      const out = await ajustesSvc.adicionarConferente(ctx.pool, {
        lojaId: ctx.lojaId,
        matricula: ctx.matricula,
        nome: (req.body && req.body.nome) || '',
        body: req.body || {}
      });
      if (!out.ok) return res.status(out.status || 400).json(out);
      return res.status(201).json(out);
    } catch (err) {
      console.error('[AR] conferentes POST:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha.' });
    }
  });

  app.put('/api/ar/conferentes/:id', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('ajustes', ctx.funcao);
      if (neg) return negar(res, neg);
      const out = await ajustesSvc.atualizarConferente(ctx.pool, {
        lojaId: ctx.lojaId,
        matricula: ctx.matricula,
        id: req.params.id,
        body: req.body || {}
      });
      if (!out.ok) return res.status(out.status || 400).json(out);
      return res.json(out);
    } catch (err) {
      console.error('[AR] conferentes PUT:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha.' });
    }
  });

  app.delete('/api/ar/conferentes/:id', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('ajustes', ctx.funcao);
      if (neg) return negar(res, neg);
      const out = await ajustesSvc.removerConferente(ctx.pool, {
        lojaId: ctx.lojaId,
        matricula: ctx.matricula,
        id: req.params.id
      });
      if (!out.ok) return res.status(out.status || 400).json(out);
      return res.json(out);
    } catch (err) {
      console.error('[AR] conferentes DELETE:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha.' });
    }
  });

  // Funções de usuário no módulo
  app.get('/api/ar/usuarios-funcao', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('ajustes', ctx.funcao);
      if (neg) return negar(res, neg);
      const out = await ajustesSvc.obterTudo(ctx.pool, {
        lojaId: ctx.lojaId,
        matricula: ctx.matricula,
        meNome: ctx.usuario.nome || '',
        meFuncao: ctx.funcao
      });
      return res.json({ ok: true, equipe: out.equipe, funcoes_validas: out.funcoes_validas });
    } catch (err) {
      console.error('[AR] usuarios-funcao GET:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha.' });
    }
  });

  app.put('/api/ar/usuarios-funcao', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('ajustes', ctx.funcao);
      if (neg) return negar(res, neg);
      const b = req.body || {};
      const out = await ajustesSvc.salvarUsuarioFuncao(ctx.pool, {
        lojaId: ctx.lojaId,
        matricula: ctx.matricula,
        usuarioId: b.usuario_id || b.matricula || b.usuarioId,
        funcao: b.funcao
      });
      if (!out.ok) return res.status(out.status || 400).json(out);
      return res.json(out);
    } catch (err) {
      console.error('[AR] usuarios-funcao PUT:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha.' });
    }
  });

  app.post('/api/ar/usuarios-funcao', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('ajustes', ctx.funcao);
      if (neg) return negar(res, neg);
      const b = req.body || {};
      const out = await ajustesSvc.salvarUsuarioFuncao(ctx.pool, {
        lojaId: ctx.lojaId,
        matricula: ctx.matricula,
        usuarioId: b.usuario_id || b.matricula || b.usuarioId,
        funcao: b.funcao
      });
      if (!out.ok) return res.status(out.status || 400).json(out);
      return res.status(201).json(out);
    } catch (err) {
      console.error('[AR] usuarios-funcao POST:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha.' });
    }
  });

  app.delete('/api/ar/usuarios-funcao/:id', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('ajustes', ctx.funcao);
      if (neg) return negar(res, neg);
      const out = await ajustesSvc.removerUsuarioFuncao(ctx.pool, {
        lojaId: ctx.lojaId,
        id: req.params.id
      });
      if (!out.ok) return res.status(out.status || 400).json(out);
      return res.json(out);
    } catch (err) {
      console.error('[AR] usuarios-funcao DELETE:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha.' });
    }
  });

  // Fornecedores (cadastro extra do módulo)
  app.get('/api/ar/fornecedores', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const out = await ajustesSvc.obterTudo(ctx.pool, {
        lojaId: ctx.lojaId,
        matricula: ctx.matricula
      });
      return res.json({ ok: true, fornecedores: out.fornecedores });
    } catch (err) {
      console.error('[AR] fornecedores GET:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha.' });
    }
  });

  app.post('/api/ar/fornecedores', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('ajustes', ctx.funcao);
      if (neg) return negar(res, neg);
      const out = await ajustesSvc.salvarFornecedor(ctx.pool, {
        lojaId: ctx.lojaId,
        matricula: ctx.matricula,
        body: req.body || {}
      });
      if (!out.ok) return res.status(out.status || 400).json(out);
      return res.status(201).json(out);
    } catch (err) {
      console.error('[AR] fornecedores POST:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha.' });
    }
  });

  app.put('/api/ar/fornecedores/:id', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('ajustes', ctx.funcao);
      if (neg) return negar(res, neg);
      const out = await ajustesSvc.salvarFornecedor(ctx.pool, {
        lojaId: ctx.lojaId,
        matricula: ctx.matricula,
        id: req.params.id,
        body: req.body || {}
      });
      if (!out.ok) return res.status(out.status || 400).json(out);
      return res.json(out);
    } catch (err) {
      console.error('[AR] fornecedores PUT:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha.' });
    }
  });

  app.delete('/api/ar/fornecedores/:id', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('ajustes', ctx.funcao);
      if (neg) return negar(res, neg);
      const out = await ajustesSvc.excluirFornecedor(ctx.pool, {
        lojaId: ctx.lojaId,
        matricula: ctx.matricula,
        id: req.params.id
      });
      if (!out.ok) return res.status(out.status || 400).json(out);
      return res.json(out);
    } catch (err) {
      console.error('[AR] fornecedores DELETE:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha.' });
    }
  });

  // Motoristas (lista completa; GET /api/ar/motorista?telefone= já existe para lookup)
  app.get('/api/ar/motoristas', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const out = await ajustesSvc.obterTudo(ctx.pool, {
        lojaId: ctx.lojaId,
        matricula: ctx.matricula
      });
      return res.json({ ok: true, motoristas: out.motoristas });
    } catch (err) {
      console.error('[AR] motoristas GET:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha.' });
    }
  });

  app.post('/api/ar/motoristas', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('ajustes', ctx.funcao);
      if (neg) return negar(res, neg);
      const out = await ajustesSvc.salvarMotorista(ctx.pool, {
        lojaId: ctx.lojaId,
        matricula: ctx.matricula,
        body: req.body || {}
      });
      if (!out.ok) return res.status(out.status || 400).json(out);
      return res.status(201).json(out);
    } catch (err) {
      console.error('[AR] motoristas POST:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha.' });
    }
  });

  app.put('/api/ar/motoristas/:id', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('ajustes', ctx.funcao);
      if (neg) return negar(res, neg);
      const out = await ajustesSvc.salvarMotorista(ctx.pool, {
        lojaId: ctx.lojaId,
        matricula: ctx.matricula,
        id: req.params.id,
        body: req.body || {}
      });
      if (!out.ok) return res.status(out.status || 400).json(out);
      return res.json(out);
    } catch (err) {
      console.error('[AR] motoristas PUT:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha.' });
    }
  });

  app.delete('/api/ar/motoristas/:id', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('ajustes', ctx.funcao);
      if (neg) return negar(res, neg);
      const out = await ajustesSvc.excluirMotorista(ctx.pool, {
        lojaId: ctx.lojaId,
        matricula: ctx.matricula,
        id: req.params.id
      });
      if (!out.ok) return res.status(out.status || 400).json(out);
      return res.json(out);
    } catch (err) {
      console.error('[AR] motoristas DELETE:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha.' });
    }
  });

  // Encerrar o dia / reabrir carga
  app.post('/api/ar/encerrar-dia', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('encerrar_dia', ctx.funcao);
      if (neg) return negar(res, neg);
      const b = req.body || {};
      const out = await ajustesSvc.encerrarDia(ctx.pool, {
        lojaId: ctx.lojaId,
        matricula: ctx.matricula,
        dataRef: b.data || b.data_ref || b.dia || null
      });
      if (!out.ok) return res.status(out.status || 400).json(out);
      return res.json(out);
    } catch (err) {
      console.error('[AR] encerrar-dia:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha ao encerrar o dia.' });
    }
  });

  // Finalizar pendências antigas (encarregado): libera bloqueio de duplicata
  app.post('/api/ar/pendencias/finalizar', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('encerrar_dia', ctx.funcao);
      if (neg) return negar(res, neg);
      const b = req.body || {};
      const out = await ajustesSvc.finalizarPendenciasAntigas(ctx.pool, {
        lojaId: ctx.lojaId,
        matricula: ctx.matricula,
        ateData: b.ate || b.data || null
      });
      return res.json(out);
    } catch (err) {
      console.error('[AR] pendencias/finalizar:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha ao finalizar pendências.' });
    }
  });

  app.post('/api/ar/carga/:id/reabrir', requireSessao, async (req, res) => {
    try {
      const ctx = await ctxReq(req, getConfNfPool, cnpjEfetivo);
      const neg = auth.exigirPermissao('reabrir', ctx.funcao);
      if (neg) return negar(res, neg);
      const out = await ajustesSvc.reabrirCarga(ctx.pool, {
        lojaId: ctx.lojaId,
        matricula: ctx.matricula,
        id: Number(req.params.id)
      });
      if (!out.ok) return res.status(out.status || 400).json(out);
      return res.json(out);
    } catch (err) {
      console.error('[AR] reabrir:', err);
      res.status(err.status || 500).json({ erro: err.message || 'Falha ao reabrir.' });
    }
  });

  // --- Monitor TV (kiosk, só leitura) ---
  // CORS aberto: APK Android embute a UI e chama só esta API
  function corsMonitor(res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'x-ar-monitor-token, content-type');
  }
  app.options('/api/ar/monitor', (_req, res) => {
    corsMonitor(res);
    return res.status(204).end();
  });
  app.get('/api/ar/monitor', async (req, res) => {
    noStore(res);
    corsMonitor(res);
    if (!auth.tokenMonitorOk(req)) {
      return res.status(401).json({
        erro: 'Token do monitor inválido ou ausente. Defina AR_MONITOR_TOKEN e use ?token=…'
      });
    }
    try {
      if (typeof getConfNfPool !== 'function') {
        return res.status(503).json({ erro: 'Pool ConfNF indisponível.' });
      }
      const pool = getConfNfPool();
      const payload = await monitorSvc.montarPayload(pool, req);
      return res.json(payload);
    } catch (err) {
      console.error('[AR] monitor:', err);
      return res.status(err.status || 500).json({
        erro: err.message || 'Falha ao montar o monitor.'
      });
    }
  });

  // Boot: migração
  Promise.resolve()
    .then(() => aplicarMigracoes(getConfNfPool))
    .catch((err) => {
      console.error('[AR] Falha ao aplicar migrações no boot:', err.message);
    });

  console.log('[AR] Rotas Agenda de Recebimento registradas (etapa 6 — ajustes).');
}

module.exports = registerAgendaRecebimentoRoutes;
