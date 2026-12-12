'use strict';

/**
 * Smoke E2E HTTP da Agenda de Recebimento (NFE_PULAR_LOGIN).
 * Uso: node modulos/agenda-recebimento/scripts/smoke-ar-e2e.js
 * Env: AR_BASE_URL (default http://127.0.0.1:PORT|3008), AR_MONITOR_TOKEN, AR_LOJA_ID
 */

const http = require('http');
const https = require('https');
const { URL } = require('url');

const PORT = String(process.env.PORT || '3008').trim() || '3008';
const BASE = String(process.env.AR_BASE_URL || `http://127.0.0.1:${PORT}`).replace(/\/$/, '');
const MONITOR_TOKEN = String(process.env.AR_MONITOR_TOKEN || 'test').trim();
const LOJA_ENV = String(process.env.AR_LOJA_ID || '').replace(/\D/g, '').slice(0, 14);

const results = [];

function dvMod11(chave43) {
  let soma = 0;
  let peso = 2;
  for (let i = chave43.length - 1; i >= 0; i -= 1) {
    soma += parseInt(chave43[i], 10) * peso;
    peso = peso === 9 ? 2 : peso + 1;
  }
  const resto = soma % 11;
  return String(resto < 2 ? 0 : 11 - resto);
}

/** Chave 44 com DV válido (sintético) — só para testes de validação/DV. */
function chaveSintetica() {
  const base =
    '35' + // SP
    '2611' +
    '12345678000199' +
    '55' +
    '001' +
    String(Math.floor(Math.random() * 1e9)).padStart(9, '0') +
    '1' +
    String(Math.floor(Math.random() * 1e8)).padStart(8, '0');
  return base + dvMod11(base);
}

function request(method, path, { query, body, headers } = {}) {
  const u = new URL(path, BASE);
  if (query) {
    Object.entries(query).forEach(([k, v]) => {
      if (v != null && v !== '') u.searchParams.set(k, String(v));
    });
  }
  const payload = body == null ? null : JSON.stringify(body);
  const lib = u.protocol === 'https:' ? https : http;
  const opts = {
    method,
    hostname: u.hostname,
    port: u.port || (u.protocol === 'https:' ? 443 : 80),
    path: `${u.pathname}${u.search}`,
    headers: {
      Accept: 'application/json',
      ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
      ...(headers || {})
    },
    timeout: 20000
  };
  return new Promise((resolve, reject) => {
    const req = lib.request(opts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch (_e) { /* texto */ }
        resolve({ status: res.statusCode, headers: res.headers, raw, json });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`timeout ${method} ${path}`));
    });
    if (payload) req.write(payload);
    req.end();
  });
}

function record(nome, pass, detail) {
  results.push({ nome, pass: Boolean(pass), detail: detail || '' });
  const tag = pass ? 'PASS' : 'FAIL';
  console.log(`[${tag}] ${nome}${detail ? ` — ${detail}` : ''}`);
}

function assertStatus(nome, res, expected, extra) {
  const ok = Array.isArray(expected)
    ? expected.includes(res.status)
    : res.status === expected;
  const errMsg = res.json && (res.json.erro || res.json.message);
  record(nome, ok, `HTTP ${res.status}${errMsg ? ` (${errMsg})` : ''}${extra ? ` | ${extra}` : ''}`);
  return ok;
}

function jsonHasPhoneOrFullName(obj, fullName) {
  const s = JSON.stringify(obj || {});
  if (/"telefone"\s*:/i.test(s)) return 'campo telefone presente';
  if (fullName && s.includes(fullName)) return `nome completo "${fullName}" vazou`;
  // 10–11 dígitos colados típicos de telefone BR
  if (/"\d{10,11}"/.test(s) && /telefone/i.test(s)) return 'telefone em string';
  return null;
}

async function main() {
  console.log(`Smoke AR E2E → ${BASE}`);
  console.log(`Token monitor: ${MONITOR_TOKEN ? '(definido)' : '(vazio)'}`);

  // 1) health, me, dia
  const health = await request('GET', '/api/ar/health');
  assertStatus('1a health', health, 200, health.json && health.json.ok ? 'ok:true' : '');

  const me = await request('GET', '/api/ar/me');
  const lojaId = LOJA_ENV
    || String((me.json && me.json.lojaId) || '').replace(/\D/g, '').slice(0, 14);
  assertStatus('1b me', me, 200, `loja=${lojaId || '?'} funcao=${(me.json && me.json.funcao) || '?'}`);

  const diaQ = lojaId ? { loja: lojaId } : {};
  const dia = await request('GET', '/api/ar/dia', { query: diaQ });
  assertStatus('1c dia', dia, 200, dia.json && dia.json.data_ref ? `data_ref=${dia.json.data_ref}` : '');

  // 2) monitor
  const monNo = await request('GET', '/api/ar/monitor', { query: lojaId ? { loja: lojaId } : {} });
  assertStatus('2a monitor sem token', monNo, 401);

  const monOk = await request('GET', '/api/ar/monitor', {
    query: { token: MONITOR_TOKEN, ...(lojaId ? { loja: lojaId } : {}) }
  });
  const leak = monOk.status === 200 ? jsonHasPhoneOrFullName(monOk.json, null) : 'não 200';
  const privOk = monOk.status === 200 && !leak
    && monOk.json && monOk.json.privacidade
    && monOk.json.privacidade.semTelefone === true
    && monOk.json.privacidade.semNomeCompleto === true;
  record(
    '2b monitor com token (sem telefone/nome completo)',
    privOk,
    `HTTP ${monOk.status}${leak ? ` leak=${leak}` : ' privacidade ok'}`
  );

  // 3) bipar chave inválida
  const bipar = await request('POST', '/api/ar/nfe/bipar', {
    body: { chave: '123', sefaz: false }
  });
  assertStatus('3 bipar chave inválida', bipar, 400);

  // 4) registrar carga mínima (NF só com número — sem ConfNF/SEFAZ real)
  const run = String(Date.now()).slice(-7);
  const telA = `1198${run.padStart(7, '0')}`.slice(0, 11);
  // Placa Mercosul-like ABC1D23
  const placaMercosul = (seed) => {
    const L = 'ABCDEFGHJKLMNPRSTUVWXYZ';
    const len = L.length;
    let n = Math.abs(Number(seed) || Date.now());
    const pick = () => {
      const ch = L[n % len];
      n = Math.floor(n / len);
      return ch;
    };
    return `${pick()}${pick()}${pick()}${n % 10}${pick()}${Math.floor(n / 10) % 10}${Math.floor(n / 100) % 10}`;
  };
  const placaAok = placaMercosul(run);
  const nomeA = 'Joao Smoke Teste Completo';
  const forn = 'Fornecedor Smoke Fake LTDA';
  const volNf = 10;
  const cargaBody = {
    telefone: telA,
    motorista_nome: nomeA,
    placa: placaAok,
    transportadora: 'Transp Smoke',
    fornecedor_nome: forn,
    tipo_carga: 'S',
    vol_nf: volNf,
    nfs: [
      { numero: `SMK${run}`, volumes: volNf, emitente: forn }
    ]
  };
  const reg = await request('POST', '/api/ar/carga', { body: cargaBody, query: diaQ });
  const cargaA = reg.json && reg.json.carga;
  if (reg.status === 400 && /NF|chave|SEFAZ|ConfNF/i.test(String((reg.json && reg.json.erro) || ''))) {
    record(
      '4 registrar carga mínima',
      false,
      `BLOQUEIO: NF real parece obrigatória — HTTP ${reg.status} (${(reg.json && reg.json.erro) || reg.raw})`
    );
  } else {
    assertStatus('4 registrar carga mínima', reg, 201, cargaA ? `id=${cargaA.id} ordem=${cargaA.ordem}` : '');
  }

  // 5) segunda carga mesmo telefone/placa
  const regDup = await request('POST', '/api/ar/carga', {
    body: {
      ...cargaBody,
      motorista_nome: 'Outro Motorista',
      nfs: [{ numero: `DUP${run}`, volumes: 1, emitente: forn }]
    },
    query: diaQ
  });
  assertStatus('5 segunda carga mesmo tel/placa → bloqueio', regDup, 409);

  // Carga B (distinta) para chamar depois — tel/placa únicos por run
  const telB = `1197${String(Number(run) + 1).padStart(7, '0')}`.slice(0, 11);
  const placaB = placaMercosul(Number(run) + 99);
  const regB = await request('POST', '/api/ar/carga', {
    body: {
      telefone: telB,
      motorista_nome: 'Maria Smoke Curta',
      placa: placaB,
      transportadora: 'Transp B',
      fornecedor_nome: forn,
      tipo_carga: 'S',
      vol_nf: 5,
      nfs: [{ numero: `SMB${run}`, volumes: 5, emitente: forn }]
    },
    query: diaQ
  });
  let cargaB = regB.json && regB.json.carga;
  if (!(regB.status === 201 && cargaB && cargaB.id)) {
    const diaReuse = await request('GET', '/api/ar/dia', { query: diaQ });
    const aguardando = ((diaReuse.json && diaReuse.json.fila) || [])
      .filter((c) => c.status === 'aguardando' && (!cargaA || Number(c.id) !== Number(cargaA.id)));
    if (aguardando[0]) {
      cargaB = aguardando[0];
      record('5b carga auxiliar para chamar', true, `reusou id=${cargaB.id} (HTTP ${regB.status})`);
    } else {
      record(
        '5b carga auxiliar para chamar',
        false,
        `HTTP ${regB.status} ${(regB.json && regB.json.erro) || ''}`
      );
    }
  } else {
    record('5b carga auxiliar para chamar', true, `HTTP 201 id=${cargaB.id}`);
  }

  // 6) iniciar (portão ocupado → forcar se encarregado)
  let iniciarOk = false;
  if (cargaA && cargaA.id) {
    const diaAntes = await request('GET', '/api/ar/dia', { query: diaQ });
    const ocupado = Boolean(diaAntes.json && diaAntes.json.portao && diaAntes.json.portao.ocupado);
    let ini = await request('POST', `/api/ar/carga/${cargaA.id}/iniciar`, {
      body: { conferentes: ['Rafael'] },
      query: diaQ
    });
    if (ini.status === 409 && ocupado) {
      record('6a iniciar com portão ocupado', true, 'HTTP 409 (esperado)');
      ini = await request('POST', `/api/ar/carga/${cargaA.id}/iniciar`, {
        body: { conferentes: ['Rafael'], forcar: true },
        query: diaQ
      });
      iniciarOk = assertStatus('6b iniciar forcar=true (encarregado)', ini, 200);
    } else if (ini.status === 409 && ini.json && ini.json.exigeForcar) {
      record('6a iniciar exige forcar', true, 'HTTP 409 exigeForcar');
      ini = await request('POST', `/api/ar/carga/${cargaA.id}/iniciar`, {
        body: { conferentes: ['Rafael'], forcar: true },
        query: diaQ
      });
      iniciarOk = assertStatus('6b iniciar forcar=true', ini, 200);
    } else {
      iniciarOk = assertStatus(
        '6 iniciar descarga',
        ini,
        200,
        ocupado ? 'portão já ocupado mas aceitou' : 'portão livre'
      );
    }
  } else {
    record('6 iniciar descarga', false, 'sem carga A');
  }

  // 7) finalizar vol≠NF
  if (iniciarOk && cargaA && cargaA.id) {
    const finBad = await request('POST', `/api/ar/carga/${cargaA.id}/finalizar`, {
      body: { vol_rec: volNf - 1, conferentes: ['Rafael'] },
      query: diaQ
    });
    assertStatus('7a finalizar vol≠NF sem divergência', finBad, 400);

    const finOk = await request('POST', `/api/ar/carga/${cargaA.id}/finalizar`, {
      body: {
        vol_rec: volNf - 1,
        conferentes: ['Rafael'],
        div_tipos: ['falta'],
        div_obs: 'Smoke E2E: falta 1 volume sintético'
      },
      query: diaQ
    });
    assertStatus(
      '7b finalizar vol≠NF com divergência',
      finOk,
      200,
      finOk.json && finOk.json.carga ? `status=${finOk.json.carga.status}` : ''
    );
  } else {
    record('7a finalizar vol≠NF sem divergência', false, 'pré-req iniciar falhou');
    record('7b finalizar vol≠NF com divergência', false, 'pré-req iniciar falhou');
  }

  // 8) chamar + parametro + monitor
  if (cargaB && cargaB.id) {
    const cham = await request('POST', `/api/ar/carga/${cargaB.id}/chamar`, {
      body: {},
      query: diaQ
    });
    const chamOk = assertStatus(
      '8a chamar',
      cham,
      200,
      cham.json && cham.json.chamada ? `ate=${cham.json.chamada.ate}` : ''
    );

    const diaCh = await request('GET', '/api/ar/dia', { query: diaQ });
    const p = diaCh.json && diaCh.json.parametros;
    const ateRaw = p && p.chamada_ate;
    const ateMs = ateRaw ? Date.parse(ateRaw) : NaN;
    const paramOk = chamOk
      && diaCh.status === 200
      && p
      && Number(p.chamada_carga_id) === Number(cargaB.id)
      && Number.isFinite(ateMs)
      && ateMs > Date.now();
    record(
      '8b parametro chamada setado (/dia)',
      paramOk,
      p
        ? `chamada_carga_id=${p.chamada_carga_id} ate=${ateRaw} restante_ms=${Number.isFinite(ateMs) ? ateMs - Date.now() : '?'}`
        : `HTTP ${diaCh.status}`
    );

    const monCh = await request('GET', '/api/ar/monitor', {
      query: { token: MONITOR_TOKEN, ...(lojaId ? { loja: lojaId } : {}) }
    });
    const chamada = monCh.json && monCh.json.chamada;
    const mostra = monCh.status === 200
      && chamada
      && Number(chamada.carga_id) === Number(cargaB.id);
    const leak2 = jsonHasPhoneOrFullName(monCh.json, nomeA);
    let monDetail = mostra
      ? `chamada carga_id=${chamada.carga_id} display=${chamada.display}${leak2 ? ` LEAK=${leak2}` : ''}`
      : `HTTP ${monCh.status} chamada=${JSON.stringify(chamada)}`;
    if (!mostra && paramOk) {
      monDetail += ' | parametro ok no /dia; se null, processo pode estar com parseUtcMs antigo (timezone Z) — reinicie 1× após fix em monitor.js';
    }
    record('8c monitor mostra chamada', Boolean(mostra) && !leak2, monDetail);
  } else {
    record('8a chamar', false, 'sem carga B');
    record('8b parametro chamada setado (/dia)', false, 'sem carga B');
    record('8c monitor mostra chamada', false, 'sem carga B');
  }

  // chave sintética (documentação / utilitário do smoke)
  const chave = chaveSintetica();
  const val = await request('GET', '/api/ar/nfe/validar-chave', { query: { chave } });
  record(
    'extra validar chave sintética DV',
    val.status === 200 && val.json && val.json.ok === true,
    `chave=${chave.slice(0, 10)}… HTTP ${val.status}`
  );

  const failed = results.filter((r) => !r.pass);
  console.log('\n=== RESUMO ===');
  results.forEach((r) => console.log(`${r.pass ? 'PASS' : 'FAIL'}\t${r.nome}\t${r.detail}`));
  console.log(`\nTotal: ${results.length - failed.length}/${results.length} PASS`);
  if (failed.length) {
    console.log('Falhas:', failed.map((f) => f.nome).join(', '));
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('SMOKE ABORT:', err.message || err);
  process.exitCode = 2;
});
