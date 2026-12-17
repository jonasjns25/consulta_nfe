'use strict';

(function () {
  const root = document.querySelector('.ar-app');
  if (!root) return;

  /* Monitor TV usa monitor.js — não misturar com o controle */
  if (root.classList.contains('ar-monitor')) return;

  const syncEl = root.querySelector('[data-ar-sync]');
  const whoName = root.querySelector('[data-ar-who-name]');
  const whoFunc = root.querySelector('[data-ar-who-func]');
  const whoAv = root.querySelector('[data-ar-who-av]');
  const panels = root.querySelectorAll('[data-ar-panel]');
  const tabs = root.querySelectorAll('[data-ar-tab]');
  const banner = root.querySelector('[data-ar-banner]');

  const TIPOS = { S: 'Seca', R: 'Refrigerada', C: 'Congelada', H: 'Hortifrúti', O: 'Outros' };
  const STATUS = {
    agendado: 'Agendado',
    aguardando: 'Aguardando',
    em_descarga: 'Em descarga',
    concluido: 'Concluído',
    parcial: 'Recebido parcial',
    recusado: 'Recusado',
    nao_compareceu: 'Não compareceu'
  };
  const DIV_TIPOS = {
    falta: 'Falta',
    sobra: 'Sobra',
    avaria: 'Avaria',
    validade: 'Validade/vencido',
    produto_errado: 'Produto errado',
    documento: 'Problema de documento',
    outro: 'Outro'
  };

  let me = null;
  let dia = null;
  let nfs = [];
  let pollTimer = null;
  let agendaData = null;
  let agendaEditId = null;
  let histState = { de: null, ate: null, itens: [], total: 0, estado: '' };
  let indState = { dias: 30, data: null, estado: '' };
  let ajState = { data: null, estado: '', sujo: false };

  function setSync(estado, texto) {
    if (!syncEl) return;
    syncEl.classList.remove('ar-on', 'ar-off');
    if (estado) syncEl.classList.add(estado);
    syncEl.textContent = texto || '';
  }

  function iniciais(nome) {
    const p = String(nome || '?').trim().split(/\s+/);
    return ((p[0] || '?')[0] + (p.length > 1 ? p[p.length - 1][0] : (p[0][1] || ''))).toUpperCase();
  }

  function labelFuncao(f) {
    return ({
      lancador: 'Lançador de NF',
      conferente: 'Conferente',
      encarregado: 'Encarregado'
    })[f] || f || 'Lançador de NF';
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function soDigitos(v) {
    return String(v || '').replace(/\D/g, '');
  }

  function upperTxt(v) {
    return String(v == null ? '' : v).trim().toUpperCase();
  }

  function skipUpper(el) {
    if (!el || el.disabled) return true;
    const t = (el.type || '').toLowerCase();
    if (['checkbox', 'radio', 'hidden', 'time', 'number', 'tel', 'email', 'date', 'datetime-local', 'file'].includes(t)) {
      return true;
    }
    if (el.tagName === 'SELECT') return true;
    const n = String(el.name || el.getAttribute('data-ar-name') || '').toLowerCase();
    return n === 'telefone' || n === 'chave' || n === 'cnpj' || n === 'hora' || n === 'vol_nf' || n === 'vol_rec';
  }

  function bindUpper(scope) {
    if (!scope) return;
    scope.querySelectorAll('input, textarea').forEach((el) => {
      if (skipUpper(el) || el._arUpper) return;
      el._arUpper = true;
      el.classList.add('ar-upper');
      el.addEventListener('input', () => {
        const start = el.selectionStart;
        const end = el.selectionEnd;
        const next = String(el.value || '').toUpperCase();
        if (el.value !== next) {
          el.value = next;
          try { el.setSelectionRange(start, end); } catch (_e) { /* ignore */ }
        }
      });
    });
  }

  function telFmt(d) {
    const t = soDigitos(d);
    if (t.length === 11) return `(${t.slice(0, 2)}) ${t.slice(2, 7)}-${t.slice(7)}`;
    if (t.length === 10) return `(${t.slice(0, 2)}) ${t.slice(2, 6)}-${t.slice(6)}`;
    return t;
  }

  function p2(n) {
    return String(n || 0).padStart(2, '0');
  }

  function hhmm(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) {
      const m = String(iso).match(/(\d{2}):(\d{2})/);
      return m ? `${m[1]}:${m[2]}` : '—';
    }
    return d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  }

  /** Minutos desde a meia-noite → HH:MM. */
  function hhmmMin(min) {
    if (min == null || !Number.isFinite(Number(min))) return '—';
    const m = Math.max(0, Number(min));
    return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(Math.floor(m % 60)).padStart(2, '0')}`;
  }

  function duracao(ms) {
    if (ms == null || ms < 0) return '—';
    const m = Math.floor(ms / 60000);
    if (m < 60) return m + ' min';
    return Math.floor(m / 60) + 'h ' + (m % 60) + 'min';
  }

  function esperaMs(c) {
    if (!c.chegada_em) return 0;
    // Em fila: espera até agora (mesmo se inicio_em vier espúrio do smoke/legado)
    const ate =
      c.status === 'aguardando' || !c.inicio_em
        ? Date.now()
        : Date.parse(c.inicio_em);
    return Math.max(0, ate - Date.parse(c.chegada_em));
  }

  function descargaMs(c) {
    if (!c.inicio_em) return 0;
    const ate = c.fim_em ? Date.parse(c.fim_em) : Date.now();
    return ate - Date.parse(c.inicio_em);
  }

  function alertaEspera(ms, p) {
    const a = (p && p.espera_atencao_min) || 45;
    const c = (p && p.espera_critico_min) || 90;
    const min = ms / 60000;
    if (min >= c) return 'w2';
    if (min >= a) return 'w1';
    return '';
  }

  function alertaDescarga(ms, p) {
    const a = (p && p.descarga_atencao_min) || 60;
    const c = (p && p.descarga_critico_min) || 120;
    const min = ms / 60000;
    if (min >= c) return 'w2';
    if (min >= a) return 'w1';
    return '';
  }

  function nivelMetric(alerta) {
    if (alerta === 'w2') return 'ar-crit';
    if (alerta === 'w1') return 'ar-warn';
    return '';
  }

  function pode(acao) {
    return me && me.permissoes && me.permissoes[acao];
  }

  function placaHtml(placa) {
    if (!placa) return '<span class="ar-nid">sem placa</span>';
    return `<span class="ar-plate"><span>${esc(placa)}</span></span>`;
  }

  function tipoHtml(t) {
    return `<span class="ar-cargo ar-t-${esc(t || 'O')}">${esc(TIPOS[t] || t || 'Outros')}</span>`;
  }

  async function api(url, opts) {
    const res = await fetch(url, {
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', ...(opts && opts.headers) },
      ...opts
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.erro || ('HTTP ' + res.status));
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function diaISO(offset) {
    const base = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
    if (!offset) return base;
    const [y, m, d] = base.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + offset));
    return dt.toISOString().slice(0, 10);
  }

  function diaBRde(iso) {
    const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? `${m[3]}/${m[2]}/${m[1]}` : (iso || '');
  }

  function pct(a, b) {
    if (!b) return '—';
    return (Math.round((a / b) * 1000) / 10).toLocaleString('pt-BR') + '%';
  }

  function atrasoTxt(ms) {
    if (ms == null || !Number.isFinite(ms)) return '—';
    if (ms === 0) return 'no horário';
    if (ms < 0) return duracao(-ms) + ' adiant.';
    return duracao(ms) + ' atr.';
  }

  function pl(n, um, varios) {
    return n + ' ' + (n === 1 ? um : varios);
  }

  function ativarAba(id) {
    tabs.forEach((tab) => {
      tab.classList.toggle('ar-on', tab.getAttribute('data-ar-tab') === id);
    });
    panels.forEach((panel) => {
      panel.classList.toggle('ar-hidden', panel.getAttribute('data-ar-panel') !== id);
    });
    if (location.hash.replace(/^#/, '') !== id) {
      history.replaceState(null, '', '#' + id);
    }
    if (id === 'agenda') carregarAgenda();
    if (id === 'historico') carregarHistorico();
    if (id === 'indicadores') carregarIndicadores();
    if (id === 'ajustes') carregarAjustes();
  }

  tabs.forEach((tab) => {
    tab.addEventListener('click', () => ativarAba(tab.getAttribute('data-ar-tab')));
  });

  const hash = (location.hash || '#controle').replace(/^#/, '') || 'controle';
  if (tabs.length) {
    const existe = [...tabs].some((t) => t.getAttribute('data-ar-tab') === hash);
    ativarAba(existe ? hash : 'controle');
  }

  const btnIrAgenda = root.querySelector('[data-ar-ir-agenda]');
  if (btnIrAgenda) {
    btnIrAgenda.addEventListener('click', () => ativarAba('agenda'));
  }

  /* ---- Diálogo ---- */
  const dlg = {
    el: root.querySelector('[data-ar-dlg]'),
    box: root.querySelector('[data-ar-dlg-box]'),
    titulo: root.querySelector('[data-ar-dlg-titulo]'),
    sub: root.querySelector('[data-ar-dlg-sub]'),
    campos: root.querySelector('[data-ar-dlg-campos]'),
    err: root.querySelector('[data-ar-dlg-err]'),
    ok: root.querySelector('[data-ar-dlg-ok]'),
    cancel: root.querySelector('[data-ar-dlg-cancel]'),
    _fn: null,
    abrir({ titulo, sub, campos, ok, classe, wide, aoConfirmar, semCancelar }) {
      this.titulo.textContent = titulo || '';
      this.sub.textContent = sub || '';
      this.campos.innerHTML = campos || '';
      this.err.textContent = '';
      this.ok.textContent = ok || 'OK';
      this.ok.className = 'ar-btn ' + (classe === 'warn' ? 'ar-warn' : classe === 'dark' ? 'ar-dark' : classe === 'ok' ? 'ar-ok' : 'ar-pri');
      if (this.box) this.box.classList.toggle('ar-wide', Boolean(wide));
      if (this.cancel) this.cancel.classList.toggle('ar-hidden', Boolean(semCancelar));
      this._fn = aoConfirmar;
      this.el.classList.remove('ar-hidden');
      bindUpper(this.campos);
    },
    fechar() {
      this.el.classList.add('ar-hidden');
      this._fn = null;
      if (this.cancel) this.cancel.classList.remove('ar-hidden');
      if (this.box) this.box.classList.remove('ar-wide');
    }
  };
  if (dlg.cancel) dlg.cancel.addEventListener('click', () => dlg.fechar());
  if (dlg.ok) {
    dlg.ok.addEventListener('click', async () => {
      if (!dlg._fn) { dlg.fechar(); return; }
      const form = dlg.campos;
      const data = {};
      form.querySelectorAll('[name]').forEach((el) => {
        if (el.type === 'checkbox') {
          if (!data[el.name]) data[el.name] = [];
          if (el.checked) data[el.name].push(el.value || true);
        } else {
          data[el.name] = skipUpper(el) ? el.value : upperTxt(el.value);
        }
      });
      try {
        const msg = await dlg._fn(data, form);
        if (typeof msg === 'string' && msg) {
          dlg.err.textContent = msg;
          return;
        }
        dlg.fechar();
      } catch (e) {
        dlg.err.textContent = e.message || 'Erro';
      }
    });
  }

  function aviso(msg, tipo) {
    if (!banner) return;
    const cls = tipo === 'e' ? 'ar-e' : tipo === 'w' ? 'ar-w' : tipo === 'ok' ? 'ar-ok' : 'ar-i';
    banner.innerHTML = `<div class="${cls}">${esc(msg)}</div>`;
    setTimeout(() => { if (banner.textContent.includes(msg)) banner.innerHTML = ''; }, 5000);
  }

  /* ---- Form chegada ---- */
  const form = root.querySelector('#arFormChegada');
  if (form) bindUpper(form);
  const chaveInp = form && form.querySelector('[name=chave]');
  const chaveInfo = root.querySelector('[data-ar-chaveinfo]');
  const nfLista = root.querySelector('[data-ar-nflista]');
  const motInfo = root.querySelector('[data-ar-motinfo]');
  const regErr = root.querySelector('[data-ar-reg-err]');
  const prioWrap = root.querySelector('[data-ar-prio-wrap]');
  const justWrap = root.querySelector('[data-ar-just]');

  function renderNfs() {
    if (!nfLista) return;
    if (!nfs.length) {
      nfLista.innerHTML = '';
      return;
    }
    const total = nfs.reduce((s, n) => s + (Number(n.volumes) || 0), 0);
    nfLista.innerHTML = nfs.map((n, i) => {
      const links = n.links || (n.chave && !n.sem_chave ? { danfe: '/danfe/' + n.chave, xml: '/xml/' + n.chave } : null);
      const sefaz = n.sefaz_pendente
        ? '<span class="ar-tag">SEFAZ pendente</span>'
        : (n.sefaz && n.sefaz.label ? `<span class="ar-tag ar-ok">${esc(n.sefaz.label)}</span>` : '');
      const lancada = n.lancadaNoErp ? '<span class="ar-tag">Lançada no ERP</span>' : '';
      return `<div class="ar-nfr" data-i="${i}">
        <div class="ar-nft">
          <b>NF-e ${esc(n.numero || '?')}${n.serie ? `<span>/${esc(n.serie)}</span>` : ''}</b>
          <small>${esc(n.emitente || n.cnpj || '')}${n.sem_chave ? ' · sem chave' : ''}</small>
          <div class="ar-tags">${sefaz}${lancada}</div>
          ${links ? `<div style="margin-top:4px">
            <a class="ar-linkbtn" href="${esc(links.danfe)}" target="_blank" rel="noopener">Ver DANFE</a>
            · <a class="ar-linkbtn" href="${esc(links.xml)}" target="_blank" rel="noopener">Baixar XML</a>
          </div>` : ''}
        </div>
        <label style="margin:0;font-size:12px">Vol.
          <input data-vol="${i}" inputmode="numeric" value="${esc(n.volumes || 0)}" style="height:36px;margin:0;width:72px;padding:0 8px">
        </label>
        <span></span>
        <button type="button" class="ar-x" data-rm="${i}" aria-label="Remover">×</button>
      </div>`;
    }).join('') + `<div class="ar-nfpe"><span>${nfs.length} nota(s)</span><span>Total volumes: ${total}</span></div>`;

    nfLista.querySelectorAll('[data-rm]').forEach((btn) => {
      btn.addEventListener('click', () => {
        nfs.splice(Number(btn.getAttribute('data-rm')), 1);
        renderNfs();
      });
    });
    nfLista.querySelectorAll('[data-vol]').forEach((inp) => {
      inp.addEventListener('change', () => {
        const i = Number(inp.getAttribute('data-vol'));
        nfs[i].volumes = Math.max(0, parseInt(inp.value, 10) || 0);
        renderNfs();
      });
    });
  }

  async function biparChave(raw) {
    const chave = soDigitos(raw);
    if (chave.length !== 44) {
      if (chaveInfo) {
        chaveInfo.className = 'ar-chaveinfo ar-e';
        chaveInfo.textContent = 'Chave deve ter 44 dígitos.';
      }
      return;
    }
    if (nfs.some((n) => n.chave === chave)) {
      if (chaveInfo) {
        chaveInfo.className = 'ar-chaveinfo ar-w';
        chaveInfo.textContent = 'Esta chave já está na lista.';
      }
      return;
    }
    if (chaveInfo) {
      chaveInfo.className = 'ar-chaveinfo';
      chaveInfo.textContent = 'Consultando…';
    }
    try {
      const data = await api('/api/ar/nfe/bipar', {
        method: 'POST',
        body: JSON.stringify({ chave })
      });
      nfs.push({
        chave: data.chave,
        numero: data.numero,
        serie: data.serie,
        cnpj: data.cnpj,
        emitente: data.emitente,
        volumes: data.volumes || 0,
        valor_nf: data.valorNf,
        sefaz: data.sefaz,
        sefaz_pendente: data.sefaz_pendente,
        sefaz_situacao: data.sefaz && data.sefaz.situacao,
        sefaz_label: data.sefaz && data.sefaz.label,
        lancadaNoErp: data.lancadaNoErp,
        links: data.links,
        transportadora: data.transportadora,
        placa: data.placa || ''
      });
      if (!form.fornecedor.value && data.emitente) form.fornecedor.value = upperTxt(data.emitente);
      if (!form.transportadora.value && data.transportadora) {
        form.transportadora.value = upperTxt(data.transportadora);
      }
      if (data.placa && form.placa && !String(form.placa.value || '').trim()) {
        form.placa.value = upperTxt(data.placa);
      }
      renderNfs();
      if (chaveInfo) {
        if (data.aviso || data.sefaz_pendente) {
          chaveInfo.className = 'ar-chaveinfo ar-w';
          chaveInfo.textContent = (data.aviso || 'Situação não confirmada na SEFAZ.') + ' — NF adicionada.';
        } else {
          chaveInfo.className = 'ar-chaveinfo ar-ok';
          chaveInfo.textContent = `NF-e ${data.numero}/${data.serie} — ${data.emitente || ''} · ${data.sefaz && data.sefaz.label ? data.sefaz.label : 'OK'}`;
        }
      }
    } catch (e) {
      if (chaveInfo) {
        chaveInfo.className = 'ar-chaveinfo ar-e';
        chaveInfo.textContent = e.message || 'Falha ao bipar';
      }
    }
  }

  if (chaveInp) {
    chaveInp.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        const v = chaveInp.value;
        chaveInp.value = '';
        biparChave(v).then(() => chaveInp.focus());
      }
    });
  }

  const semChaveBtn = root.querySelector('[data-ar-sem-chave]');
  if (semChaveBtn) {
    semChaveBtn.addEventListener('click', () => {
      dlg.abrir({
        titulo: 'Digitar NF sem a chave',
        sub: 'Exceção quando não há código de barras.',
        ok: 'Adicionar',
        campos: `<div class="ar-two">
          <label>Número<input name="numero" required></label>
          <label>Série<input name="serie" value="1"></label>
        </div>
        <label>Volumes<input name="volumes" inputmode="numeric" value="0"></label>
        <label>Emitente / fornecedor<input name="emitente"></label>`,
        aoConfirmar(d) {
          if (!d.numero) return 'Informe o número.';
          nfs.push({
            chave: '',
            sem_chave: true,
            numero: d.numero,
            serie: d.serie || '1',
            volumes: parseInt(d.volumes, 10) || 0,
            emitente: d.emitente || '',
            cnpj: ''
          });
          if (d.emitente && !form.fornecedor.value) form.fornecedor.value = d.emitente;
          renderNfs();
        }
      });
    });
  }

  if (form && form.telefone) {
    form.telefone.addEventListener('input', () => {
      const d = soDigitos(form.telefone.value).slice(0, 11);
      form.telefone.value = telFmt(d);
    });
    form.telefone.addEventListener('blur', async () => {
      const tel = soDigitos(form.telefone.value);
      if (tel.length < 10) return;
      try {
        const data = await api('/api/ar/motorista?telefone=' + encodeURIComponent(tel));
        if (data.motorista) {
          const m = data.motorista;
          if (!form.motorista.value) form.motorista.value = m.nome || '';
          if (!form.placa.value) form.placa.value = m.placa || '';
          if (!form.transportadora.value) form.transportadora.value = m.transportadora || '';
          if (motInfo) motInfo.textContent = `Motorista conhecido: ${m.nome || ''} · ${m.placa || 'sem placa'}`;
        } else if (motInfo) motInfo.textContent = '';
      } catch (_e) { /* ignore */ }
    });
  }

  if (form && form.prioridade) {
    form.prioridade.addEventListener('change', () => {
      if (justWrap) justWrap.classList.toggle('ar-hidden', !form.prioridade.checked);
    });
  }

  if (form) {
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (regErr) regErr.textContent = '';
      const tel = soDigitos(form.telefone.value);
      if (tel.length < 10 || tel.length > 11) {
        if (regErr) regErr.textContent = 'Informe o telefone com DDD.';
        return;
      }
      if (!form.motorista.value.trim()) {
        if (regErr) regErr.textContent = 'Informe o nome do motorista.';
        return;
      }
      if (!nfs.length) {
        if (regErr) regErr.textContent = 'Bipe ou digite ao menos uma NF.';
        return;
      }
      if (!form.fornecedor.value.trim()) {
        if (regErr) regErr.textContent = 'Informe o fornecedor.';
        return;
      }
      if (form.prioridade.checked && !form.justificativa.value.trim()) {
        if (regErr) regErr.textContent = 'Prioridade exige justificativa.';
        return;
      }
      try {
        await api('/api/ar/carga', {
          method: 'POST',
          body: JSON.stringify({
            telefone: tel,
            motorista_nome: upperTxt(form.motorista.value),
            placa: upperTxt(form.placa.value),
            transportadora: upperTxt(form.transportadora.value),
            fornecedor_nome: upperTxt(form.fornecedor.value),
            tipo_carga: form.tipo.value,
            hora: form.hora.value || null,
            prioridade: form.prioridade.checked,
            justificativa: upperTxt(form.justificativa.value),
            agenda_id: form.agenda_id.value || null,
            nfs
          })
        });
        nfs = [];
        renderNfs();
        form.reset();
        form.agenda_id.value = '';
        const agsel = root.querySelector('[data-ar-agsel]');
        if (agsel) agsel.innerHTML = '';
        if (chaveInfo) chaveInfo.textContent = '';
        if (motInfo) motInfo.textContent = '';
        if (justWrap) justWrap.classList.add('ar-hidden');
        aviso('Carga registrada na fila.');
        await carregarDia();
      } catch (e) {
        if (regErr) regErr.textContent = e.message || 'Falha ao registrar.';
      }
    });
  }

  /* ---- Render dia ---- */
  function cargasDoDia() {
    if (!dia) return [];
    return [
      ...(dia.fila || []),
      ...((dia.portao && dia.portao.em_descarga) || []),
      ...(dia.finalizados || [])
    ];
  }

  function statsEspera() {
    const p = (dia && dia.parametros) || {};
    const n = (dia && dia.numeros) || {};
    let maior = Number(n.maior_espera_ms) || 0;
    for (const c of cargasDoDia()) {
      if (!c.chegada_em) continue;
      const ms = esperaMs(c);
      if (ms > maior) maior = ms;
    }
    // Média vem do servidor (inclui quem ainda está na fila)
    const media = Number(n.espera_media_ms) || 0;
    return {
      media,
      maior,
      nivelMaior: nivelMetric(alertaEspera(maior, p))
    };
  }

  function crewHtml() {
    const lista = (dia && dia.conferentes) || [];
    if (!lista.length) return '';
    return `<div class="ar-crew">${lista.map((c) =>
      `<span><span class="ar-av${c.ocupado ? ' ar-on' : ''}" aria-hidden="true">${esc(iniciais(c.nome))}</span>${esc(c.nome)} <em>${c.ocupado ? 'no portão' : 'livre'}</em></span>`
    ).join('')}</div>`;
  }

  function renderMetrics() {
    const el = root.querySelector('[data-ar-metrics]');
    if (!el || !dia) return;
    const n = dia.numeros || {};
    const p = dia.parametros || {};
    const maxEspera = Math.max(0, ...(dia.fila || []).map((c) => esperaMs(c)));
    const maxDesc = Math.max(0, ...((dia.portao && dia.portao.em_descarga) || []).map((c) => descargaMs(c)));
    const esp = statsEspera();
    const temCargas = cargasDoDia().some((c) => c.chegada_em);
    el.innerHTML = [
      ['', String(n.recebidos || 0), 'Recebidos hoje'],
      [nivelMetric(alertaEspera(maxEspera, p)), String(n.fila || 0), 'Na fila'],
      [nivelMetric(alertaDescarga(maxDesc, p)), String(n.descarga || 0), 'Em descarga'],
      ['', String(n.concluidos || 0), 'Concluídos'],
      [n.recusados ? 'ar-crit' : '', String(n.recusados || 0), 'Recusados'],
      [n.divergencia ? 'ar-warn' : '', String(n.divergencia || 0), 'Com divergência'],
      ['', duracao(esp.media), 'Espera média'],
      [esp.nivelMaior, temCargas ? duracao(esp.maior) : '—', 'Maior espera']
    ].map(([cls, val, label]) =>
      `<div class="ar-metric${cls ? ' ' + cls : ''}"><b>${esc(val)}</b><span>${label}</span></div>`
    ).join('');
  }

  function renderGate() {
    const el = root.querySelector('[data-ar-gate]');
    if (!el || !dia) return;
    const em = (dia.portao && dia.portao.em_descarga) || [];
    const p = dia.parametros || {};
    const cap = (dia.portao && dia.portao.capacidade) || 1;
    const att = Number(p.descarga_atencao_min) || 60;
    const crit = Number(p.descarga_critico_min) || 120;
    const espAtt = Number(p.espera_atencao_min) || 45;
    const espCrit = Number(p.espera_critico_min) || 90;
    const pctA = Math.round((att / Math.max(crit, 1)) * 100);
    const pctEspA = Math.round((espAtt / Math.max(espCrit, 1)) * 100);
    const crew = crewHtml();
    if (!em.length) {
      const prox = (dia.fila && dia.fila[0]) || null;
      const chamado = Boolean(prox && prox.chamada_em);
      const msEsp = prox ? esperaMs(prox) : 0;
      const nivEsp = prox ? alertaEspera(msEsp, p) : '';
      const pctEsp = prox ? Math.min(100, Math.round((msEsp / 60000 / espCrit) * 100)) : 0;
      el.className = 'ar-gate ' + (chamado ? 'ar-called' : 'ar-free');
      el.innerHTML = `<div class="ar-gate-top">
        <div class="ar-gate-st"><i></i> ${chamado ? 'Chamado — aguardando no pátio' : 'Portão livre'}</div>
        <span class="ar-sp"></span>
        ${prox
          ? `${pode('chamar') ? `<button type="button" class="ar-btn ar-sm" data-act="chamar" data-id="${prox.id}">${chamado ? 'Chamar de novo' : 'Chamar no Monitor TV'}</button>` : ''}
             ${pode('whatsapp') ? `<button type="button" class="ar-btn ar-sm" data-act="whatsapp" data-id="${prox.id}">WhatsApp</button>` : ''}
             ${pode('iniciar') ? `<button type="button" class="ar-btn ar-sm ar-pri" data-act="iniciar" data-id="${prox.id}">Iniciar descarga</button>` : ''}`
          : '<span class="ar-gate-free-big">Livre</span>'}
      </div>
      ${prox ? `<div class="ar-gate-truck">
        ${placaHtml(prox.placa)}
        <div class="ar-gate-who">
          <b>${esc(prox.fornecedor_nome)}</b>
          <span>${chamado ? 'Chamado' : 'Próximo da fila'}: ${esc(prox.motorista_nome || '')}${prox.telefone ? ', ' + esc(telFmt(prox.telefone)) : ''}. ${esc(TIPOS[prox.tipo_carga] || '')}${(prox.nfs || []).length ? ', ' + (prox.nfs || []).length + ' NF' : ''}${prox.vol_nf != null ? ', ' + prox.vol_nf + ' vol.' : ''}</span>
        </div>
        <div class="ar-gate-wait${nivEsp ? ' ar-' + nivEsp : ''}">
          <b>${duracao(msEsp)}</b>
          <span>de espera · limite ${espCrit} min</span>
        </div>
        <div class="ar-gate-bar-wrap">
          <div class="ar-bar${nivEsp ? ' ar-' + nivEsp : ''}"><i style="width:${pctEsp}%"></i><em style="left:${pctEspA}%"></em></div>
          <div class="ar-bar-legend"><span>Chegada</span><span>Atenção aos ${espAtt} min</span><span>Limite de ${espCrit} min</span></div>
        </div>
      </div>` : `<div class="ar-gate-truck"><div class="ar-gate-who"><b class="ar-gate-free-big">Ninguém aguardando</b><span>Registre a próxima chegada no formulário ao lado.</span></div></div>`}
      ${crew}`;
      return;
    }
    const livre = em.length < cap;
    el.className = 'ar-gate ar-busy';
    const topo = `<div class="ar-gate-top">
      <div class="ar-gate-st"><i></i> ${livre ? `Portão em uso, ${em.length} de ${cap} vagas` : 'Portão ocupado'}</div>
      <span class="ar-sp"></span>
      ${livre && dia.fila && dia.fila[0] && pode('chamar')
        ? `<button type="button" class="ar-btn ar-sm" data-act="chamar" data-id="${dia.fila[0].id}">Chamar próximo</button>`
        : ''}
    </div>`;
    el.innerHTML = topo + em.map((c) => {
      const ms = descargaMs(c);
      const nivel = alertaDescarga(ms, p);
      const pct = Math.min(100, Math.round((ms / 60000 / crit) * 100));
      const confTxt = (c.conferentes || []).length
        ? `. Conferindo: ${esc((c.conferentes || []).join(', '))}`
        : '';
      return `<div class="ar-gate-truck">
        ${placaHtml(c.placa)}
        <div class="ar-gate-who">
          <b>${esc(c.fornecedor_nome)}</b>
          <span>${esc(c.motorista_nome || '')}${c.placa ? '' : ' (sem placa)'}. ${esc(TIPOS[c.tipo_carga] || '')}${c.vol_nf != null ? `, ${c.vol_nf} volumes` : ''}${confTxt}</span>
        </div>
        <div class="ar-gate-time ar-${nivel}">
          <b>${duracao(ms)}</b>
          <span>descarregando desde ${hhmm(c.inicio_em)}</span>
        </div>
        <div class="ar-acts">
          ${pode('finalizar') ? `<button type="button" class="ar-btn ar-ok" data-act="finalizar" data-id="${c.id}">Finalizar</button>` : ''}
        </div>
        <div class="ar-gate-bar-wrap">
          <div class="ar-bar ar-${nivel}"><i style="width:${pct}%"></i><em style="left:${pctA}%"></em></div>
          <div class="ar-bar-legend"><span>Início</span><span>Atenção aos ${att} min</span><span>Limite de ${crit} min</span></div>
        </div>
      </div>`;
    }).join('') + crew;
  }

  function menuCarga(c, contexto) {
    const itens = [];
    if (pode('editar')) itens.push(`<button type="button" data-act="editar" data-id="${c.id}">Editar</button>`);
    if (contexto === 'fila') {
      if (pode('chamar')) itens.push(`<button type="button" data-act="chamar" data-id="${c.id}">Chamar</button>`);
      if (pode('whatsapp')) itens.push(`<button type="button" data-act="whatsapp" data-id="${c.id}">WhatsApp</button>`);
      if (pode('iniciar')) itens.push(`<button type="button" data-act="iniciar" data-id="${c.id}">Iniciar descarga</button>`);
      if (pode('prioridade')) {
        itens.push(c.prioridade
          ? `<button type="button" data-act="prio" data-id="${c.id}">Tirar prioridade</button>`
          : `<button type="button" data-act="prio" data-id="${c.id}">Dar prioridade</button>`);
      }
      if (pode('recusar')) itens.push(`<button type="button" class="ar-r" data-act="recusar" data-id="${c.id}">Recusar</button>`);
    }
    if (contexto === 'descarga') {
      if (pode('devolver')) itens.push(`<button type="button" data-act="devolver" data-id="${c.id}">Devolver à fila</button>`);
      if (pode('finalizar')) itens.push(`<button type="button" data-act="finalizar" data-id="${c.id}">Finalizar</button>`);
      if (pode('recusar')) itens.push(`<button type="button" class="ar-r" data-act="recusar" data-id="${c.id}">Recusar</button>`);
    }
    if (contexto === 'fin' && pode('reabrir')) {
      itens.push(`<button type="button" data-act="reabrir" data-id="${c.id}">Reabrir</button>`);
    }
    itens.push(`<button type="button" data-act="detalhes" data-id="${c.id}">Detalhes</button>`);
    if (!itens.length) return '';
    return `<details class="ar-more"><summary class="ar-btn ar-sm">…</summary><div class="ar-menu">${itens.join('')}</div></details>`;
  }

  function cnpjFmt(d) {
    const c = soDigitos(d);
    if (c.length !== 14) return c || '—';
    return `${c.slice(0, 2)}.${c.slice(2, 5)}.${c.slice(5, 8)}/${c.slice(8, 12)}-${c.slice(12)}`;
  }

  function atualizarPermUi() {
    const tabAj = root.querySelector('[data-ar-tab="ajustes"]');
    if (tabAj) tabAj.classList.toggle('ar-hidden', !pode('ajustes'));
    const btnEnc = root.querySelector('[data-ar-encerrar-dia]');
    if (btnEnc) btnEnc.classList.toggle('ar-hidden', !pode('encerrar_dia'));
    const prioWrap = root.querySelector('[data-ar-prio-wrap]');
    if (prioWrap && me) {
      // prioridade no form já é tratado no render; só reforça
    }
  }

  /** Bloco das pendências de dias anteriores (chamadas antes da fila do dia). */
  function cardPendente(c) {
    const ok = Boolean(c.checkin_ok);
    return `<div class="ar-qr ar-pend${ok ? ' ar-okp' : ''}">
      <div class="ar-pos">${p2(c.ordem)}</div>
      ${placaHtml(c.placa)}
      <div class="ar-who2">
        <b>${esc(c.fornecedor_nome)}</b>
        <small>${esc(c.motorista_nome)} · ${esc(telFmt(c.telefone))}</small>
        <div class="ar-tags">
          <span class="ar-tag ar-prio">Pendência ${esc(diaBRde(c.data_ref))}</span>
          ${ok
            ? '<span class="ar-tag ar-ok">Presença confirmada</span>'
            : '<span class="ar-tag ar-R">Sem check-in</span>'}
          ${tipoHtml(c.tipo_carga)}
        </div>
        <div class="ar-note-l">${(c.nfs || []).length} NF · ${c.vol_nf || 0} vol.</div>
      </div>
      <div class="ar-when">Chegada<br><b>${hhmm(c.chegada_em)}</b></div>
      <div class="ar-acts">
        ${ok
          ? (pode('chamar')
            ? `<button type="button" class="ar-btn ar-sm ar-pri" data-act="chamar" data-id="${c.id}">${c.chamada_em ? 'Chamar de novo' : 'Chamar'}</button>`
            : '')
          : (pode('chamar')
            ? `<button type="button" class="ar-btn ar-sm" data-act="checkin" data-id="${c.id}">Check-in</button>`
            : '')}
        ${menuCarga(c, 'fila')}
      </div>
    </div>`;
  }

  function renderFila() {
    const el = root.querySelector('[data-ar-fila]');
    const nEl = root.querySelector('[data-ar-nfila]');
    if (!el || !dia) return;
    const fila = dia.fila || [];
    const pends = dia.pendentes || [];
    if (nEl) nEl.textContent = String(fila.length + pends.length);
    if (!fila.length && !pends.length) {
      el.innerHTML = '<div class="ar-empty-row">Fila vazia.</div>';
      return;
    }
    const chk = dia.pendentes_checkin || {};
    const avisoChk = chk.limite == null
      ? ''
      : `<div class="ar-pend-h">Pendências de dias anteriores — o motorista precisa fazer o check-in até ${hhmmMin(chk.limite)}${chk.permitido ? '' : ` (janela encerrada, já passa de ${hhmmMin(chk.agora)})`}.</div>`;
    const blocoPend = pends.length ? avisoChk + pends.map(cardPendente).join('') : '';
    const p = dia.parametros || {};
    const listaFila = fila.map((c, idx) => {
      const ms = esperaMs(c);
      const alerta = alertaEspera(ms, p);
      const pct = Math.min(100, (ms / 60000) / ((p.espera_critico_min || 90)) * 100);
      const tags = [];
      if (c.prioridade) tags.push('<span class="ar-tag ar-prio">Prioridade</span>');
      if (c.sefaz_pendente) tags.push('<span class="ar-tag">SEFAZ pendente</span>');
      if (c.agendado_para) {
        const atraso = Date.parse(c.chegada_em) - Date.parse(
          String(c.agendado_para).includes('T') || /Z|[+-]\d{2}/.test(String(c.agendado_para))
            ? c.agendado_para
            : String(c.agendado_para).replace(' ', 'T') + 'Z'
        );
        const tol = ((p.tolerancia_agenda_min != null ? p.tolerancia_agenda_min : 30) * 60000);
        const ok = Number.isFinite(atraso) && atraso <= tol;
        tags.push(`<span class="ar-tag ${ok ? 'ar-ok' : 'ar-R'}" title="Agendado ${hhmm(c.agendado_para)}">Agendado ${hhmm(c.agendado_para)}${Number.isFinite(atraso) ? ', ' + (atraso <= 0 ? (atraso === 0 ? 'no horário' : duracao(-atraso) + ' adiant.') : duracao(atraso) + ' atr.') : ''}</span>`);
      }
      tags.push(`<span class="ar-tag ar-A">${STATUS.aguardando}</span>`);
      return `<div class="ar-qr ${idx === 0 ? 'ar-first' : ''} ${alerta === 'w1' ? 'ar-w1' : ''} ${alerta === 'w2' ? 'ar-w2' : ''}">
        <div class="ar-pos">${p2(c.ordem)}</div>
        ${placaHtml(c.placa)}
        <div class="ar-who2">
          <b>${esc(c.fornecedor_nome)}</b>
          <small>${esc(c.motorista_nome)} · ${esc(telFmt(c.telefone))}</small>
          <div class="ar-tags">${tags.join('')}${tipoHtml(c.tipo_carga)}</div>
          <div class="ar-note-l">${(c.nfs || []).length} NF · ${c.vol_nf || 0} vol.</div>
        </div>
        <div class="ar-when">Chegada<br><b>${hhmm(c.chegada_em)}</b></div>
        <div class="ar-wait">
          <b>${duracao(ms)}</b>
          <span>espera</span>
          <div class="ar-wb"><i style="width:${pct}%"></i></div>
        </div>
        <div class="ar-acts">
          ${idx === 0 && pode('chamar') ? `<button type="button" class="ar-btn ar-sm" data-act="chamar" data-id="${c.id}">${c.chamada_em ? 'Chamar de novo' : 'Chamar'}</button>` : ''}
          ${idx === 0 && pode('iniciar') ? `<button type="button" class="ar-btn ar-sm ar-pri" data-act="iniciar" data-id="${c.id}">Iniciar</button>` : ''}
          ${menuCarga(c, 'fila')}
        </div>
      </div>`;
    }).join('');
    el.innerHTML = blocoPend + listaFila;
  }

  function renderFin() {
    const el = root.querySelector('[data-ar-fin]');
    const nEl = root.querySelector('[data-ar-nfin]');
    if (!el || !dia) return;
    const lista = dia.finalizados || [];
    if (nEl) nEl.textContent = String(lista.length);
    if (!lista.length) {
      el.innerHTML = '<div class="ar-empty-row">Nenhum finalizado hoje.</div>';
      return;
    }
    el.innerHTML = lista.map((c) => {
      const st = c.status === 'parcial' ? 'P' : c.status === 'recusado' ? 'R' : 'C';
      return `<div class="ar-qr">
        <div class="ar-pos">${p2(c.ordem)}</div>
        ${placaHtml(c.placa)}
        <div class="ar-who2">
          <b>${esc(c.fornecedor_nome)}</b>
          <small>${esc(c.motorista_nome)}</small>
          <div class="ar-tags"><span class="ar-tag ar-${st}">${esc(STATUS[c.status] || c.status)}</span>
          ${c.divergencia ? '<span class="ar-tag ar-R">Divergência</span>' : ''}</div>
        </div>
        <div class="ar-when">Fim<br><b>${hhmm(c.fim_em)}</b></div>
        <div class="ar-wait"><b>${c.vol_rec != null ? c.vol_rec : '—'}/${c.vol_nf || 0}</b><span>volumes</span></div>
        <div class="ar-acts">${menuCarga(c, 'fin')}</div>
      </div>`;
    }).join('');
  }

  function tagSituacaoAgenda(a) {
    const st = a.situacao || 'previsto';
    if (st === 'chegou') {
      const atraso = a.atraso_ms != null
        ? (a.atraso_ms <= 0
          ? (a.atraso_ms === 0 ? 'no horário' : duracao(-a.atraso_ms) + ' adiantado')
          : duracao(a.atraso_ms) + ' atrasado')
        : '';
      const horaC = a.chegada_em ? hhmm(a.chegada_em) : '';
      return `<span class="ar-tag ar-ok">Chegou${horaC ? ' às ' + esc(horaC) : ''}${atraso ? ', ' + esc(atraso) : ''}</span>`;
    }
    if (st === 'nao_compareceu') {
      return '<span class="ar-tag ar-R">Não compareceu</span>';
    }
    if (st === 'atrasado') {
      return `<span class="ar-tag ar-R">Atrasado${a.atraso_ms != null ? ' ' + esc(duracao(a.atraso_ms)) : ''}</span>`;
    }
    return '<span class="ar-tag">Previsto</span>';
  }

  function renderAgenda() {
    const el = root.querySelector('[data-ar-agenda-lista]');
    const nEl = root.querySelector('[data-ar-nag]');
    if (!el || !dia) return;
    const lista = dia.agendados || [];
    if (nEl) nEl.textContent = String(lista.length);
    if (!lista.length) {
      el.innerHTML = '<div class="ar-empty-row">Nenhuma entrega agendada para hoje. Cadastre na aba Agenda.</div>';
      return;
    }
    const podeAg = pode('agenda');
    el.innerHTML = lista.map((a) => {
      const hora = String(a.hora || '').slice(0, 5);
      const btn = (a.situacao === 'chegou' || a.situacao === 'nao_compareceu')
        ? ''
        : (podeAg
          ? `<button type="button" class="ar-btn ar-sm" data-act="ag-chegou" data-id="${a.id}">Chegou</button>`
          : '');
      return `<div class="ar-agr">
        <div class="ar-h">${esc(hora)}</div>
        <div class="ar-fn">${esc(a.fornecedor_nome)}${a.observacao ? `<small>${esc(a.observacao)}</small>` : ''}</div>
        ${tagSituacaoAgenda(a)}
        <span>${btn}</span>
      </div>`;
    }).join('');
  }

  function preencherChegadaAgenda(preencher) {
    if (!form || !preencher) return;
    form.agenda_id.value = preencher.agenda_id || '';
    if (preencher.fornecedor_nome) form.fornecedor.value = preencher.fornecedor_nome;
    const agsel = root.querySelector('[data-ar-agsel]');
    if (agsel) {
      agsel.innerHTML = `<span>Ligado ao agendamento de <b>${esc(preencher.fornecedor_nome)}</b> às ${esc(preencher.hora || '')}</span>
        <button type="button" class="ar-x" data-ar-ag-limpar aria-label="Desligar">×</button>`;
      const limpar = agsel.querySelector('[data-ar-ag-limpar]');
      if (limpar) {
        limpar.onclick = () => {
          form.agenda_id.value = '';
          agsel.innerHTML = '';
        };
      }
    }
  }

  /* ---- Aba Agenda ---- */
  const fAg = root.querySelector('[data-ar-fag]');
  const agErr = root.querySelector('[data-ar-ag-err]');
  const agDias = root.querySelector('[data-ar-ag-dias]');
  const agData = root.querySelector('[data-ar-ag-data]');
  const agTit = root.querySelector('[data-ar-ag-tit]');
  const agCancel = root.querySelector('[data-ar-ag-cancel]');

  function toggleRepAgenda() {
    if (!fAg) return;
    const diaOnly = fAg.rep.value === 'dia';
    if (agDias) agDias.classList.toggle('ar-hidden', diaOnly);
    if (agData) agData.classList.toggle('ar-hidden', !diaOnly);
  }

  function limparFormAgenda() {
    if (!fAg) return;
    fAg.reset();
    fAg.id.value = '';
    agendaEditId = null;
    if (agTit) agTit.textContent = 'Novo agendamento';
    if (agCancel) agCancel.classList.add('ar-hidden');
    if (agErr) agErr.textContent = '';
    toggleRepAgenda();
  }

  function editarFormAgenda(a) {
    if (!fAg || !a) return;
    agendaEditId = a.id;
    fAg.id.value = a.id;
    fAg.fornecedor.value = a.fornecedor_nome || '';
    fAg.hora.value = String(a.hora || '').slice(0, 5);
    fAg.obs.value = a.observacao || '';
    const unica = Boolean(a.data_unica);
    fAg.querySelector(`input[name=rep][value=${unica ? 'dia' : 'sem'}]`).checked = true;
    fAg.data.value = a.data_unica || '';
    const dias = a.dias_semana || [];
    fAg.querySelectorAll('input[name=dias]').forEach((inp) => {
      inp.checked = dias.map(Number).includes(Number(inp.value));
    });
    if (agTit) agTit.textContent = 'Editar agendamento';
    if (agCancel) agCancel.classList.remove('ar-hidden');
    if (agErr) agErr.textContent = '';
    toggleRepAgenda();
    fAg.scrollIntoView({ block: 'start', behavior: 'smooth' });
    fAg.fornecedor.focus();
  }

  function renderAbaAgenda() {
    if (!agendaData) return;
    const dl = root.querySelector('#arDlFornA');
    const dlCtrl = root.querySelector('#arDlForn');
    const opts = (agendaData.fornecedores || [])
      .map((f) => `<option value="${esc(f.nome)}"></option>`)
      .join('');
    if (dl) dl.innerHTML = opts;
    if (dlCtrl) dlCtrl.innerHTML = opts;

    const hoje = agendaData.hoje || [];
    const nh = root.querySelector('[data-ar-ag-nh]');
    const elHoje = root.querySelector('[data-ar-ag-hoje]');
    if (nh) nh.textContent = String(hoje.length);
    if (elHoje) {
      elHoje.innerHTML = hoje.length
        ? hoje.map((a) => {
          const hora = String(a.hora || '').slice(0, 5);
          const podeAg = pode('agenda');
          const btn = (a.situacao === 'chegou' || a.situacao === 'nao_compareceu' || !podeAg)
            ? '<span></span>'
            : `<button type="button" class="ar-btn ar-sm" data-act="ag-chegou" data-id="${a.id}">Chegou</button>`;
          return `<div class="ar-agr">
            <div class="ar-h">${esc(hora)}</div>
            <div class="ar-fn">${esc(a.fornecedor_nome)}${a.observacao ? `<small>${esc(a.observacao)}</small>` : ''}</div>
            ${tagSituacaoAgenda(a)}
            ${btn}
          </div>`;
        }).join('')
        : '<div class="ar-empty-row">Nada agendado para hoje.</div>';
    }

    const todos = agendaData.todos || [];
    const nt = root.querySelector('[data-ar-ag-nt]');
    const elTodos = root.querySelector('[data-ar-ag-todos]');
    if (nt) nt.textContent = String(todos.length);
    if (elTodos) {
      const hojeStr = (dia && dia.data_ref) || new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
      const podeAg = pode('agenda');
      elTodos.innerHTML = todos.length
        ? `<div class="ar-tblw"><table class="ar-tbl"><thead><tr>
            <th>Hora</th><th>Fornecedor</th><th>Quando</th><th>Observação</th><th></th>
          </tr></thead><tbody>${todos.map((a) => {
          const passada = a.data_unica && a.data_unica < hojeStr;
          return `<tr${passada ? ' style="opacity:.55"' : ''}>
            <td class="ar-num">${esc(String(a.hora || '').slice(0, 5))}</td>
            <td><b>${esc(a.fornecedor_nome)}</b></td>
            <td>${esc(a.quando || '')}${passada ? ' (já passou)' : ''}</td>
            <td>${esc(a.observacao || '')}</td>
            <td style="text-align:right;white-space:nowrap">${podeAg
              ? `<button type="button" class="ar-btn ar-sm" data-act="ag-edit" data-id="${a.id}">Editar</button>
                 <button type="button" class="ar-btn ar-sm ar-r" data-act="ag-del" data-id="${a.id}">Excluir</button>`
              : ''}</td>
          </tr>`;
        }).join('')}</tbody></table></div>`
        : '<div class="ar-empty-row">Nenhum agendamento ainda. Cadastre as entregas fixas da semana, como “Ambev toda terça às 8h”.</div>';
    }
  }

  async function carregarAgenda() {
    try {
      agendaData = await api('/api/ar/agenda');
      renderAbaAgenda();
    } catch (err) {
      console.error('[AR] agenda', err);
      if (agErr) agErr.textContent = err.message || 'Falha ao carregar agenda.';
    }
  }

  if (fAg) {
    fAg.addEventListener('change', (ev) => {
      if (ev.target && ev.target.name === 'rep') toggleRepAgenda();
    });
    toggleRepAgenda();
    if (agCancel) agCancel.addEventListener('click', () => limparFormAgenda());
    fAg.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!pode('agenda')) {
        if (agErr) agErr.textContent = 'Sua função não altera a agenda.';
        return;
      }
      const forn = fAg.fornecedor.value.trim();
      const hora = fAg.hora.value;
      const diaOnly = fAg.rep.value === 'dia';
      const dias = [...fAg.querySelectorAll('input[name=dias]:checked')].map((x) => Number(x.value));
      const data = fAg.data.value;
      if (!forn) { if (agErr) agErr.textContent = 'Informe o fornecedor.'; return; }
      if (!hora) { if (agErr) agErr.textContent = 'Informe o horário.'; return; }
      if (diaOnly && !data) { if (agErr) agErr.textContent = 'Escolha a data.'; return; }
      if (!diaOnly && !dias.length) { if (agErr) agErr.textContent = 'Marque pelo menos um dia da semana.'; return; }
      if (agErr) agErr.textContent = '';
      const body = {
        fornecedor_nome: forn,
        hora,
        repeticao: diaOnly ? 'dia' : 'sem',
        dias_semana: diaOnly ? [] : dias,
        data_unica: diaOnly ? data : null,
        observacao: fAg.obs.value.trim()
      };
      try {
        if (agendaEditId) {
          await api('/api/ar/agenda/' + agendaEditId, {
            method: 'PUT',
            body: JSON.stringify(body)
          });
        } else {
          await api('/api/ar/agenda', {
            method: 'POST',
            body: JSON.stringify(body)
          });
        }
        aviso('Agendamento salvo.');
        limparFormAgenda();
        await carregarAgenda();
        await carregarDia();
      } catch (e) {
        if (agErr) agErr.textContent = e.message || 'Falha ao salvar.';
      }
    });
  }

  function renderConferentes() {
    const el = root.querySelector('[data-ar-conferentes]');
    if (!el || !dia) return;
    const lista = dia.conferentes || [];
    if (!lista.length) {
      el.innerHTML = '<span class="ar-note">Nenhum conferente cadastrado. Cadastre em Ajustes.</span>';
      return;
    }
    el.innerHTML = lista.map((c) => {
      const turno = (c.turno_inicio && c.turno_fim)
        ? `${esc(c.turno_inicio)}–${esc(c.turno_fim)}`
        : '';
      const almoco = (c.almoco_inicio && c.almoco_fim)
        ? ` · almoço ${esc(c.almoco_inicio)}–${esc(c.almoco_fim)}`
        : '';
      return `<span class="ar-crew-chip ${c.ocupado ? 'ar-on' : ''}">
        <span class="ar-av${c.ocupado ? ' ar-on' : ''}" aria-hidden="true">${esc(iniciais(c.nome))}</span>
        <span class="ar-crew-txt"><b>${esc(c.nome)}</b>
          <em>${c.ocupado ? 'no portão' : 'livre'}${turno ? ` · ${turno}` : ''}${almoco}</em>
        </span>
      </span>`;
    }).join('');
  }

  function resumoDoDia() {
    const n = (dia && dia.numeros) || {};
    const esp = statsEspera();
    const loja = (me && (me.fantasia || me.cnpj)) || 'Loja';
    const L = [];
    L.push(`Agenda de Recebimento — ${loja} — ${diaBRde((dia && dia.data_ref) || diaISO())}`);
    L.push(
      `Recebidos: ${n.recebidos || 0} | Na fila: ${n.fila || 0} | Em descarga: ${n.descarga || 0} | ` +
      `Concluídos: ${n.concluidos || 0} | Recusados: ${n.recusados || 0} | Com divergência: ${n.divergencia || 0} | ` +
      `Espera média: ${duracao(esp.media)} | Maior espera: ${duracao(esp.maior)}`
    );
    L.push('');
    const lista = cargasDoDia().slice().sort((a, b) => (a.ordem || 0) - (b.ordem || 0));
    for (const c of lista) {
      const p = [
        p2(c.ordem),
        c.placa || 'sem placa',
        c.motorista_nome ? `${c.motorista_nome} ${telFmt(c.telefone)}`.trim() : '',
        c.fornecedor_nome || '',
        TIPOS[c.tipo_carga] || c.tipo_carga || '',
        STATUS[c.status] || c.status || '',
        'chegada ' + hhmm(c.chegada_em)
      ];
      if (c.agendado_para) p.push('agendado ' + hhmm(c.agendado_para));
      if (c.inicio_em) p.push('início ' + hhmm(c.inicio_em));
      if (c.fim_em) p.push('fim ' + hhmm(c.fim_em));
      if ((c.nfs || []).length) {
        p.push((c.nfs || []).map((nf) => nf.numero + (nf.serie ? '/' + nf.serie : '')).join(', '));
      }
      if ((c.conferentes || []).length) p.push('conferentes ' + c.conferentes.join(', '));
      if (c.divergencia) p.push('divergência');
      if (c.motivo_recusa) p.push('recusa: ' + c.motivo_recusa);
      L.push(p.filter(Boolean).join(' · '));
    }
    return L.join('\n');
  }

  function csvCell(v) {
    const s = String(v == null ? '' : v);
    if (/[",\n\r;]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  }

  function csvDoDia() {
    const cols = [
      'Ordem', 'Placa', 'Motorista', 'Telefone', 'Fornecedor', 'Tipo', 'Status',
      'Chegada', 'Início', 'Fim', 'Espera (min)', 'Volumes NF', 'Conferentes', 'Divergência', 'Prioridade'
    ];
    const lines = [cols.join(';')];
    const lista = cargasDoDia().slice().sort((a, b) => (a.ordem || 0) - (b.ordem || 0));
    for (const c of lista) {
      const esp = c.chegada_em ? esperaMs(c) : null;
      lines.push([
        c.ordem,
        c.placa || '',
        c.motorista_nome || '',
        telFmt(c.telefone),
        c.fornecedor_nome || '',
        TIPOS[c.tipo_carga] || c.tipo_carga || '',
        STATUS[c.status] || c.status || '',
        hhmm(c.chegada_em),
        hhmm(c.inicio_em),
        hhmm(c.fim_em),
        esp != null ? Math.round(esp / 60000) : '',
        c.vol_nf != null ? c.vol_nf : '',
        (c.conferentes || []).join(', '),
        c.divergencia ? 'S' : 'N',
        c.prioridade ? 'S' : 'N'
      ].map(csvCell).join(';'));
    }
    return '\ufeff' + lines.join('\r\n');
  }

  function baixarPlanilhaDia() {
    if (!dia) {
      aviso('Nada para baixar ainda.', 'e');
      return;
    }
    const nome = 'recebimentos_' + ((dia && dia.data_ref) || diaISO()) + '.csv';
    const blob = new Blob([csvDoDia()], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = nome;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    aviso('Planilha baixada');
  }

  async function copiarResumoDia() {
    if (!dia) {
      aviso('Nada para copiar ainda.', 'e');
      return;
    }
    const txt = resumoDoDia();
    const mostrar = () => dlg.abrir({
      titulo: 'Resumo do dia',
      sub: 'Selecione e copie o texto.',
      ok: 'Fechar',
      classe: 'dark',
      semCancelar: true,
      campos: `<label>Resumo<textarea rows="10" readonly>${esc(txt)}</textarea></label>`,
      aoConfirmar: null
    });
    try {
      await navigator.clipboard.writeText(txt);
      aviso('Resumo copiado');
    } catch (_e) {
      mostrar();
      const ta = dlg.campos && dlg.campos.querySelector('textarea');
      if (ta) ta.select();
    }
  }

  function renderAll() {
    const prox = root.querySelector('[data-ar-prox]');
    if (prox && dia) prox.textContent = p2(dia.proxima_ordem || 1);
    if (prioWrap) prioWrap.classList.toggle('ar-hidden', !pode('prioridade'));
    renderMetrics();
    renderGate();
    renderFila();
    renderFin();
    renderAgenda();
    renderConferentes();
  }

  /* ---- Ações ---- */
  root.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.getAttribute('data-act');
    const id = Number(btn.getAttribute('data-id'));
    const more = btn.closest('details');
    if (more) more.open = false;

    try {
      if (act === 'chamar') {
        await api('/api/ar/carga/' + id + '/chamar', { method: 'POST', body: '{}' });
        aviso('Chamada registrada na TV (25 s).');
        await carregarDia();
      } else if (act === 'whatsapp') {
        const data = await api('/api/ar/carga/' + id + '/whatsapp', { method: 'POST', body: '{}' });
        window.open(data.url, '_blank', 'noopener');
        await carregarDia();
      } else if (act === 'iniciar') {
        await iniciarDlg(id);
      } else if (act === 'finalizar') {
        await finalizarDlg(id);
      } else if (act === 'devolver') {
        await api('/api/ar/carga/' + id + '/devolver', { method: 'POST', body: '{}' });
        aviso('Devolvido à fila.');
        await carregarDia();
      } else if (act === 'recusar') {
        await recusarDlg(id);
      } else if (act === 'prio') {
        await prioDlg(id);
      } else if (act === 'editar') {
        await editarDlg(id);
      } else if (act === 'detalhes') {
        await detalhesDlg(id);
      } else if (act === 'reabrir') {
        const carga = [...(dia.fila || []), ...(dia.portao && dia.portao.em_descarga || []), ...(dia.finalizados || [])]
          .find((c) => Number(c.id) === id);
        const destino = carga && carga.inicio_em ? 'em descarga' : 'aguardando';
        dlg.abrir({
          titulo: 'Reabrir o registro?',
          sub: carga
            ? `${esc(carga.placa || carga.motorista_nome || 'Carga')} volta para ${destino}.`
            : 'O registro volta para a fila.',
          ok: 'Reabrir',
          classe: 'dark',
          async aoConfirmar() {
            try {
              await api('/api/ar/carga/' + id + '/reabrir', { method: 'POST', body: '{}' });
              aviso('Registro reaberto.');
              await carregarDia();
            } catch (e) {
              return e.message;
            }
          }
        });
      } else if (act === 'ag-chegou') {
        const data = await api('/api/ar/agenda/' + id + '/chegou', { method: 'POST', body: '{}' });
        ativarAba('controle');
        preencherChegadaAgenda(data.preencher);
        if (data.ja_ligado && data.carga_id) {
          aviso(data.mensagem || 'Carga ligada ao agendamento.');
        } else {
          aviso(data.mensagem || 'Preencha as NF e registre a chegada.');
          const chaveFocus = form && form.querySelector('[name=chave]');
          if (chaveFocus) chaveFocus.focus();
        }
        await carregarDia();
        await carregarAgenda();
      } else if (act === 'ag-edit') {
        const a = (agendaData && agendaData.todos || []).find((x) => Number(x.id) === id);
        if (a) editarFormAgenda(a);
        else {
          await carregarAgenda();
          const a2 = (agendaData && agendaData.todos || []).find((x) => Number(x.id) === id);
          if (a2) editarFormAgenda(a2);
        }
      } else if (act === 'ag-del') {        const a = (agendaData && agendaData.todos || []).find((x) => Number(x.id) === id);
        dlg.abrir({
          titulo: 'Excluir agendamento?',
          sub: a
            ? `${a.fornecedor_nome}, às ${String(a.hora || '').slice(0, 5)}.`
            : 'Confirma a exclusão?',
          ok: 'Excluir',
          classe: 'warn',
          async aoConfirmar() {
            try {
              await api('/api/ar/agenda/' + id, { method: 'DELETE' });
              aviso('Agendamento excluído.');
              if (agendaEditId === id) limparFormAgenda();
              await carregarAgenda();
              await carregarDia();
            } catch (e) {
              return e.message;
            }
          }
        });
      } else if (act === 'checkin') {
        try {
          await api('/api/ar/carga/' + id + '/checkin', { method: 'POST', body: '{}' });
          aviso('Presença confirmada. A pendência foi liberada para chamada.');
          await carregarDia();
        } catch (e) {
          aviso(e.message || 'Falha no check-in', 'e');
        }
      }
    } catch (e) {
      aviso(e.message || 'Falha', 'e');
    }
  });

  async function iniciarDlg(id) {
    const confs = (dia && dia.conferentes) || [];
    const portaoOcupado = dia && dia.portao && dia.portao.ocupado;
    const podeForcar = me && me.funcao === 'encarregado' && portaoOcupado;
    dlg.abrir({
      titulo: 'Iniciar descarga',
      sub: 'Selecione quem confere.',
      ok: 'Iniciar',
      classe: 'pri',
      campos: `<div class="ar-chkgrid">${confs.map((c) =>
        `<label><input type="checkbox" name="conferentes" value="${esc(c.nome)}"> ${esc(c.nome)}</label>`
      ).join('') || '<p class="ar-note">Cadastre conferentes (AR_LOJA_ID / etapa 6).</p>'}
      ${podeForcar
        ? '<p class="ar-note">Portão ocupado — marque para forçar (encarregado).</p><label class="ar-chk"><input type="checkbox" name="forcar" value="1"> Forçar início</label>'
        : (portaoOcupado ? '<p class="ar-note">Portão ocupado. Só o encarregado pode iniciar outra descarga.</p>' : '')}</div>`,
      async aoConfirmar(d, formEl) {
        const conferentes = [...formEl.querySelectorAll('[name=conferentes]:checked')].map((x) => x.value);
        if (!conferentes.length) return 'Selecione ao menos um conferente.';
        const forcarEl = formEl.querySelector('[name=forcar]');
        const forcar = forcarEl && forcarEl.checked;
        try {
          await api('/api/ar/carga/' + id + '/iniciar', {
            method: 'POST',
            body: JSON.stringify({ conferentes, forcar: Boolean(forcar) })
          });
          aviso('Descarga iniciada.');
          await carregarDia();
        } catch (e) {
          return e.message;
        }
      }
    });
  }

  async function finalizarDlg(id) {
    const carga = [...(dia.fila || []), ...(dia.portao.em_descarga || []), ...(dia.finalizados || [])]
      .find((c) => c.id === id) || (await api('/api/ar/carga/' + id)).carga;
    const confs = (dia && dia.conferentes) || [];
    const DIV_HINT = {
      falta: 'Volumes a menos que a NF',
      sobra: 'Volumes a mais que a NF',
      avaria: 'Dano ou quebra física',
      validade: 'Produto vencido ou próximo',
      produto_errado: 'SKU / descrição divergente',
      documento: 'NF, XML ou canhoto',
      outro: 'Descreva abaixo'
    };
    dlg.abrir({
      titulo: 'Finalizar descarga',
      sub: `Ordem ${p2(carga.ordem)} · ${esc(carga.fornecedor_nome || '')} · NF ${carga.vol_nf || 0} volumes`,
      ok: 'Confirmar finalização',
      classe: 'ok',
      wide: true,
      campos: `<div class="ar-dlg-head">
          ${placaHtml(carga.placa)}
          <div>
            <b>${esc(carga.motorista_nome || 'Sem motorista')}</b>
            <span>${esc(TIPOS[carga.tipo_carga] || '')}${carga.telefone ? ' · ' + esc(telFmt(carga.telefone)) : ''}</span>
          </div>
        </div>
        <label>Volumes recebidos<input name="vol_rec" inputmode="numeric" value="${esc(carga.vol_nf || 0)}"></label>
        <div class="ar-lbl">Conferentes</div>
        <div class="ar-chkgrid">${confs.map((c) =>
          `<label><input type="checkbox" name="conferentes" value="${esc(c.nome)}" ${(carga.conferentes || []).includes(c.nome) ? 'checked' : ''}> ${esc(c.nome)}</label>`
        ).join('')}</div>
        <div class="ar-lbl">Parecer físico · se volumes ≠ NF, marque a divergência</div>
        <div class="ar-choice">${Object.entries(DIV_TIPOS).map(([k, v]) =>
          `<label><input type="checkbox" name="div_tipos" value="${k}"><b>${esc(v)}</b><small>${esc(DIV_HINT[k] || '')}</small></label>`
        ).join('')}</div>
        <label>Observações<textarea name="div_obs" rows="2" placeholder="Opcional se 100% conforme; obrigatório com divergência"></textarea></label>`,
      async aoConfirmar(d, formEl) {
        const vol_rec = parseInt(d.vol_rec, 10);
        if (!Number.isFinite(vol_rec) || vol_rec < 0) return 'Informe os volumes.';
        const conferentes = [...formEl.querySelectorAll('[name=conferentes]:checked')].map((x) => x.value);
        if (!conferentes.length) return 'Selecione conferente.';
        const div_tipos = [...formEl.querySelectorAll('[name=div_tipos]:checked')].map((x) => x.value);
        try {
          await api('/api/ar/carga/' + id + '/finalizar', {
            method: 'POST',
            body: JSON.stringify({
              vol_rec,
              conferentes,
              div_tipos,
              div_obs: d.div_obs || ''
            })
          });
          aviso('Descarga finalizada. Portão liberado para o próximo.', 'ok');
          await carregarDia();
        } catch (e) {
          return e.message;
        }
      }
    });
  }

  async function recusarDlg(id) {
    dlg.abrir({
      titulo: 'Recusar a carga',
      ok: 'Recusar',
      classe: 'warn',
      campos: '<label>Motivo<textarea name="motivo" rows="2"></textarea></label>',
      async aoConfirmar(d) {
        if (!d.motivo) return 'Informe o motivo.';
        try {
          await api('/api/ar/carga/' + id + '/recusar', {
            method: 'POST',
            body: JSON.stringify({ motivo: d.motivo })
          });
          aviso('Carga recusada.');
          await carregarDia();
        } catch (e) {
          return e.message;
        }
      }
    });
  }

  async function prioDlg(id) {
    const carga = (dia.fila || []).find((c) => c.id === id);
    if (carga && carga.prioridade) {
      await api('/api/ar/carga/' + id + '/prioridade', {
        method: 'POST',
        body: JSON.stringify({ prioridade: false })
      });
      aviso('Prioridade removida.');
      await carregarDia();
      return;
    }
    dlg.abrir({
      titulo: 'Dar prioridade',
      ok: 'Dar prioridade',
      campos: '<label>Justificativa<input name="justificativa"></label>',
      async aoConfirmar(d) {
        if (!d.justificativa) return 'Informe a justificativa.';
        try {
          await api('/api/ar/carga/' + id + '/prioridade', {
            method: 'POST',
            body: JSON.stringify({ prioridade: true, justificativa: d.justificativa })
          });
          aviso('Prioridade registrada.');
          await carregarDia();
        } catch (e) {
          return e.message;
        }
      }
    });
  }

  async function editarDlg(id) {
    const data = await api('/api/ar/carga/' + id);
    const c = data.carga;
    dlg.abrir({
      titulo: `Editar ordem ${p2(c.ordem)}`,
      sub: c.fornecedor_nome || 'Dados da carga na fila',
      ok: 'Salvar',
      wide: true,
      campos: `<div class="ar-field-grid">
        <label>Telefone<input name="telefone" type="tel" value="${esc(telFmt(c.telefone))}"></label>
        <label>Placa<input name="placa" value="${esc(c.placa || '')}" maxlength="8" placeholder="ABC1D23"></label>
        <label class="ar-span2">Motorista<input name="motorista_nome" value="${esc(c.motorista_nome || '')}"></label>
        <label class="ar-span2">Fornecedor<input name="fornecedor_nome" value="${esc(c.fornecedor_nome || '')}"></label>
        <label class="ar-span2">Transportadora<input name="transportadora" value="${esc(c.transportadora || '')}"></label>
        <label>Volumes NF<input name="vol_nf" type="number" min="0" value="${esc(c.vol_nf || 0)}"></label>
        <label>Tipo<select name="tipo_carga">${Object.entries(TIPOS).map(([k, v]) =>
          `<option value="${k}" ${c.tipo_carga === k ? 'selected' : ''}>${esc(v)}</option>`
        ).join('')}</select></label>
      </div>`,
      async aoConfirmar(d) {
        try {
          await api('/api/ar/carga/' + id, {
            method: 'PATCH',
            body: JSON.stringify({
              telefone: soDigitos(d.telefone),
              placa: upperTxt(d.placa),
              motorista_nome: upperTxt(d.motorista_nome),
              fornecedor_nome: upperTxt(d.fornecedor_nome),
              transportadora: upperTxt(d.transportadora),
              vol_nf: parseInt(d.vol_nf, 10) || 0,
              tipo_carga: d.tipo_carga
            })
          });
          aviso('Alterações salvas.');
          await carregarDia();
        } catch (e) {
          return e.message;
        }
      }
    });
  }

  async function detalhesDlg(id) {
    let data;
    try {
      data = await api('/api/ar/historico/' + id);
    } catch (_e) {
      data = await api('/api/ar/carga/' + id);
    }
    const c = data.carga;
    const logs = data.logs || [];
    const nfsHtml = (c.nfs || []).map((n) => {
      const links = n.links;
      return `<div>NF-e ${esc(n.numero)}${n.serie ? '/' + esc(n.serie) : ''} · ${n.volumes || 0} vol.
        ${links ? ` · <a class="ar-linkbtn" href="${esc(links.danfe)}" target="_blank" rel="noopener">Ver DANFE</a>
        · <a class="ar-linkbtn" href="${esc(links.xml)}" target="_blank" rel="noopener">Baixar XML</a>` : ''}</div>`;
    }).join('');
    const divTxt = c.divergencia
      ? (c.div_tipos || []).map((k) => DIV_TIPOS[k] || k).join(', ') + (c.div_obs ? ' — ' + c.div_obs : '')
      : '';
    dlg.abrir({
      titulo: `Ordem ${p2(c.ordem)} · ${diaBRde(c.data_ref)}`,
      sub: STATUS[c.status] || c.status,
      ok: 'Fechar',
      classe: 'dark',
      wide: true,
      semCancelar: true,
      campos: `<div style="font-size:14px;line-height:1.55">
        <div><b>Motorista:</b> ${esc(c.motorista_nome || '—')} · ${esc(telFmt(c.telefone))}</div>
        <div><b>Placa:</b> ${esc(c.placa || '—')}${c.transportadora ? ' · ' + esc(c.transportadora) : ''}</div>
        <div><b>Fornecedor:</b> ${esc(c.fornecedor_nome || '—')}</div>
        <div><b>Tipo:</b> ${esc(TIPOS[c.tipo_carga] || c.tipo_carga || '—')}</div>
        <div><b>Notas:</b>${nfsHtml || ' —'}</div>
        ${c.agendado_para ? `<div><b>Agendado:</b> ${hhmm(c.agendado_para)} (${atrasoTxt(c.atraso_ms != null ? c.atraso_ms : (Date.parse(c.chegada_em) - Date.parse(c.agendado_para)))})</div>` : ''}
        <div><b>Chegada:</b> ${hhmm(c.chegada_em)} · espera ${duracao(c.espera_ms != null ? c.espera_ms : esperaMs(c))}</div>
        ${c.inicio_em ? `<div><b>Descarga:</b> ${hhmm(c.inicio_em)} → ${hhmm(c.fim_em) || '…'} (${duracao(c.descarga_ms != null ? c.descarga_ms : descargaMs(c))})</div>` : ''}
        <div><b>Volumes:</b> ${c.vol_rec != null ? c.vol_rec : '—'} de ${c.vol_nf || 0}</div>
        ${(c.conferentes || []).length ? `<div><b>Conferentes:</b> ${esc(c.conferentes.join(', '))}</div>` : ''}
        ${divTxt ? `<div><b>Divergência:</b> ${esc(divTxt)}</div>` : ''}
        ${c.motivo_recusa ? `<div><b>Motivo recusa:</b> ${esc(c.motivo_recusa)}</div>` : ''}
        <h4>Quem fez o quê</h4>
        <ul class="ar-tl">${logs.map((l) =>
          `<li><time>${hhmm(l.em)}</time><div>${esc(l.acao)}${l.detalhe ? '. ' + esc(l.detalhe) : ''}<small>${esc(l.usuario_id || '')}</small></div></li>`
        ).join('') || '<li><time>—</time><div>Sem registros</div></li>'}</ul>
      </div>`
    });
  }

  /* ---- Histórico ---- */
  const histForm = root.querySelector('[data-ar-hist-form]');
  const histRes = root.querySelector('[data-ar-hist-res]');
  const histExportBtn = root.querySelector('[data-ar-hist-export]');

  function histQs() {
    if (!histForm) return '';
    const p = new URLSearchParams();
    const de = histForm.elements.de.value;
    const ate = histForm.elements.ate.value;
    const q = histForm.elements.q.value;
    const st = histForm.elements.st.value;
    if (de) p.set('de', de);
    if (ate) p.set('ate', ate);
    if (q) p.set('q', q);
    if (st) p.set('status', st);
    return p.toString();
  }

  function renderHistorico() {
    if (!histRes) return;
    const head = (n) => `<div class="ar-panel-h"><h2>Recebimentos</h2><span class="ar-n">${n}</span>
      <span class="ar-sp"></span><span class="ar-range">${diaBRde(histState.de)} a ${diaBRde(histState.ate)}</span></div>`;
    if (histState.estado === 'carregando') {
      histRes.innerHTML = head('…') + '<div class="ar-empty-row">Carregando o histórico.</div>';
      return;
    }
    if (histState.estado === 'erro') {
      histRes.innerHTML = head('—') + '<div class="ar-empty-row">O histórico não carregou. Confira a conexão e mude as datas.</div>';
      return;
    }
    const l = histState.itens || [];
    if (!l.length) {
      histRes.innerHTML = head(0) + '<div class="ar-empty-row">Nenhum recebimento encontrado. Mude as datas ou a busca.</div>';
      return;
    }
    histRes.innerHTML = head(histState.total) + `<div class="ar-tblw"><table class="ar-tbl"><thead><tr>
      <th>Data</th><th>Ordem</th><th>Placa</th><th>Motorista</th><th>Fornecedor</th><th>NF-e</th>
      <th>Situação</th><th class="ar-num">Chegada</th><th class="ar-num">Espera</th><th class="ar-num">Descarga</th>
      <th>Conferentes</th><th>Divergência</th></tr></thead><tbody>
      ${l.map((c) => {
        const nfsTxt = (c.nfs || []).map((n) => n.numero).filter(Boolean).join(', ');
        const stCls = c.status === 'concluido' ? 'C' : c.status === 'parcial' ? 'P' : c.status === 'recusado' || c.status === 'nao_compareceu' ? 'R' : c.status === 'em_descarga' ? 'D' : 'A';
        return `<tr>
          <td>${esc(diaBRde(c.data_ref))}</td>
          <td><button type="button" class="ar-lk" data-ar-detalhe="${c.id}" title="Ver detalhes">${p2(c.ordem)}</button></td>
          <td>${c.placa ? placaHtml(c.placa) : '—'}</td>
          <td>${esc(c.motorista_nome || '')}${c.telefone ? `<br><small style="color:var(--ar-mut)">${esc(telFmt(c.telefone))}</small>` : ''}</td>
          <td>${esc(c.fornecedor_nome || '')}</td>
          <td>${esc(nfsTxt)}</td>
          <td><span class="ar-tag ar-${stCls}">${esc(STATUS[c.status] || c.status)}</span>${c.aberto ? ' <small style="color:var(--ar-mut)">em aberto</small>' : ''}</td>
          <td class="ar-num">${hhmm(c.chegada_em)}</td>
          <td class="ar-num">${c.espera_ms != null ? duracao(c.espera_ms) : '—'}</td>
          <td class="ar-num">${c.descarga_ms != null ? duracao(c.descarga_ms) : '—'}</td>
          <td>${esc((c.conferentes || []).join(', '))}</td>
          <td>${c.divergencia ? `<span class="ar-tag ar-R">${esc((c.div_tipos || []).map((k) => DIV_TIPOS[k] || k).join(', ') || 'Sim')}</span>` : ''}</td>
        </tr>`;
      }).join('')}
      </tbody></table></div>
      ${histState.total > l.length ? `<p class="ar-note" style="padding:0 18px 14px">Mostrando os ${l.length} mais recentes. Refine a busca ou baixe a planilha.</p>` : ''}`;
  }

  async function carregarHistorico(forceDates) {
    if (!histForm) return;
    if (!histForm.elements.de.value || forceDates) {
      histForm.elements.de.value = histState.de || diaISO(-29);
    }
    if (!histForm.elements.ate.value || forceDates) {
      histForm.elements.ate.value = histState.ate || diaISO(0);
    }
    histState.de = histForm.elements.de.value;
    histState.ate = histForm.elements.ate.value;
    histState.estado = 'carregando';
    renderHistorico();
    try {
      const data = await api('/api/ar/historico?' + histQs());
      histState.itens = data.itens || [];
      histState.total = data.total || 0;
      histState.de = data.de || histState.de;
      histState.ate = data.ate || histState.ate;
      histState.estado = '';
    } catch (e) {
      console.error('[AR] historico', e);
      histState.estado = 'erro';
    }
    renderHistorico();
  }

  const histPendBtn = root.querySelector('[data-ar-hist-pendencias]');
  if (histPendBtn) histPendBtn.classList.toggle('ar-hidden', !pode('encerrar_dia'));

  function finalizarPendenciasDlg() {
    const ontem = diaISO(-1);
    dlg.abrir({
      titulo: 'Finalizar pendências antigas',
      sub: 'As cargas em aberto de dias anteriores serão marcadas como “não compareceu” e saem do bloqueio.',
      ok: 'Finalizar pendências',
      classe: 'warn',
      campos: `<label>Finalizar até o dia<input type="date" name="ate" value="${esc(ontem)}"></label>`,
      async aoConfirmar(d) {
        if (!d.ate) return 'Informe a data.';
        try {
          const out = await api('/api/ar/pendencias/finalizar', {
            method: 'POST',
            body: JSON.stringify({ ate: d.ate })
          });
          if (!out.finalizadas) {
            aviso('Nenhuma pendência antiga para finalizar.');
          } else {
            aviso(pl(out.finalizadas, 'pendência finalizada', 'pendências finalizadas') +
              (out.dias && out.dias.length ? ` (dias: ${out.dias.join(', ')})` : '') + '.');
          }
          await carregarDia();
          if (histRes) carregarHistorico();
        } catch (e) {
          return e.message;
        }
      }
    });
  }

  if (histPendBtn) {
    histPendBtn.addEventListener('click', () => {
      if (!pode('encerrar_dia')) return;
      finalizarPendenciasDlg();
    });
  }

  if (histForm) {
    let histQTimer = null;
    histForm.addEventListener('submit', (e) => e.preventDefault());
    histForm.addEventListener('input', (e) => {
      if (e.target.name === 'q' || e.target.name === 'st') {
        clearTimeout(histQTimer);
        histQTimer = setTimeout(() => carregarHistorico(), 280);
      }
    });
    histForm.addEventListener('change', (e) => {
      if (e.target.name === 'de' || e.target.name === 'ate' || e.target.name === 'st') {
        carregarHistorico();
      }
    });
  }
  if (histExportBtn) {
    histExportBtn.addEventListener('click', () => {
      window.location.href = '/api/ar/historico/export?' + histQs();
    });
  }
  if (histRes) {
    histRes.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-ar-detalhe]');
      if (!btn) return;
      detalhesDlg(btn.getAttribute('data-ar-detalhe')).catch((err) => aviso(err.message || 'Falha', 'e'));
    });
  }

  /* ---- Indicadores ---- */
  const indPer = root.querySelector('[data-ar-ind-per]');
  const indRange = root.querySelector('[data-ar-ind-range]');
  const indCorpo = root.querySelector('[data-ar-ind-corpo]');
  const indExportBtn = root.querySelector('[data-ar-ind-export]');

  function barra(v, max, cls) {
    const pctW = max && v ? Math.max(2, Math.round((v / max) * 100)) : 0;
    return `<div class="ar-hb${cls ? ' ' + cls : ''}"><i style="width:${pctW}%"></i><span>${v}</span></div>`;
  }

  function kpi(v, t, sub) {
    return `<div class="ar-k"><b>${v}</b><span>${t}</span>${sub ? `<em>${sub}</em>` : ''}</div>`;
  }

  function renderIndicadores() {
    if (!indPer || !indCorpo) return;
    indPer.innerHTML = [[1, 'Hoje'], [7, '7 dias'], [30, '30 dias'], [90, '90 dias']]
      .map(([n, t]) => `<button type="button" class="${indState.dias === n ? 'ar-on' : ''}" data-ar-ind-dias="${n}"${indState.dias === n ? ' aria-pressed="true"' : ''}>${t}</button>`)
      .join('');
    const d = indState.data;
    if (indRange) {
      indRange.textContent = !d
        ? ''
        : (indState.dias === 1 ? diaBRde(d.de) : `${diaBRde(d.de)} a ${diaBRde(d.ate)}`);
    }
    if (indState.estado === 'carregando') {
      indCorpo.innerHTML = '<div class="ar-panel"><div class="ar-empty-row">Calculando.</div></div>';
      return;
    }
    if (indState.estado === 'erro') {
      indCorpo.innerHTML = '<div class="ar-panel"><div class="ar-empty-row">Os dados não carregaram. Escolha o período de novo.</div></div>';
      return;
    }
    if (!d || !d.k || (!d.k.cargas && !d.k.nao_comparecimentos)) {
      indCorpo.innerHTML = '<div class="ar-panel"><div class="ar-empty-row">Ainda não há recebimentos neste período.</div></div>';
      return;
    }
    const k = d.k;
    const maxF = Math.max(1, ...d.por_fornecedor.map((f) => f.cargas));
    const maxD = Math.max(1, ...d.por_dia_semana.map((x) => x.cargas));
    const maxDiv = Math.max(1, ...d.divergencias_por_tipo.map((x) => x.n));
    const horas = d.por_hora.filter((h) => h.n);
    const h0 = horas.length ? horas[0].hora : 6;
    const h1 = horas.length ? horas[horas.length - 1].hora : 18;
    const faixa = d.por_hora.slice(Math.min(h0, 6), Math.max(h1, 18) + 1);
    const maxH = Math.max(1, ...faixa.map((h) => h.n));

    indCorpo.innerHTML = `<div class="ar-kgrid">
        ${kpi(k.cargas, 'Cargas recebidas', `${pl(k.parciais, 'parcial', 'parciais')}, ${pl(k.recusas, 'recusada', 'recusadas')}`)}
        ${kpi(duracao(k.espera_ms), 'Espera média', 'Da chegada ao início da descarga')}
        ${kpi(duracao(k.descarga_ms), 'Descarga média', 'Do início ao fim')}
        ${kpi(k.agendadas ? pct(k.pontuais, k.agendadas) : '—', 'Chegaram no horário', k.agendadas ? `${k.pontuais} de ${k.agendadas} agendadas` : 'Nenhuma entrega agendada')}
        ${kpi(pct(k.divergencias, k.cargas), 'Com divergência', pl(k.divergencias, 'carga', 'cargas'))}
        ${kpi(pct(k.recusas, k.cargas), 'Recusadas', pl(k.recusas, 'carga', 'cargas'))}
        ${kpi(k.nao_comparecimentos, 'Não comparecimentos', 'Agendas sem chegada')}
        ${kpi(atrasoTxt(k.atraso_medio_ms), 'Pontualidade média', 'Em relação à agenda')}
      </div>
      <section class="ar-panel"><div class="ar-panel-h"><h2>Por fornecedor</h2><span class="ar-n">${d.por_fornecedor.length}</span></div>
        <div class="ar-tblw"><table class="ar-tbl"><thead><tr>
          <th>Fornecedor</th><th>Cargas</th><th class="ar-num">Espera média</th><th class="ar-num">Descarga média</th>
          <th class="ar-num">Pontualidade</th><th class="ar-num">Divergências</th><th class="ar-num">Recusas</th>
        </tr></thead><tbody>
        ${d.por_fornecedor.slice(0, 25).map((f) => `<tr>
          <td><b>${esc(f.nome)}</b></td><td>${barra(f.cargas, maxF)}</td>
          <td class="ar-num">${duracao(f.espera_ms)}</td><td class="ar-num">${duracao(f.descarga_ms)}</td>
          <td class="ar-num">${atrasoTxt(f.atraso_ms)}</td>
          <td class="ar-num">${f.divergencias ? `<span style="color:var(--ar-red-ink)">${f.divergencias} (${pct(f.divergencias, f.cargas)})</span>` : '0'}</td>
          <td class="ar-num">${f.recusas}</td></tr>`).join('')}
        </tbody></table></div>
        ${d.por_fornecedor.length > 25 ? '<p class="ar-note" style="padding:0 18px 14px">Mostrando os 25 fornecedores com mais entregas.</p>' : ''}
      </section>
      <div class="ar-duo">
        <section class="ar-panel"><div class="ar-panel-h"><h2>Por dia da semana</h2></div>
          <table class="ar-tbl"><thead><tr><th>Dia</th><th>Cargas</th><th class="ar-num">Espera média</th><th class="ar-num">Descarga média</th></tr></thead><tbody>
          ${d.por_dia_semana.map((x) => `<tr><td>${x.nome}</td><td>${barra(x.cargas, maxD)}</td>
            <td class="ar-num">${duracao(x.espera_ms)}</td><td class="ar-num">${duracao(x.descarga_ms)}</td></tr>`).join('')}
          </tbody></table></section>
        <section class="ar-panel"><div class="ar-panel-h"><h2>Chegadas por hora</h2></div>
          <div class="ar-vbars">${faixa.map((h) => `<div class="${h.n && h.n === maxH ? 'ar-top' : ''}" title="${h.n} chegadas às ${p2(h.hora)}h">
            <b>${h.n || ''}</b><i style="height:${Math.round((h.n / maxH) * 100)}%"></i>${p2(h.hora)}</div>`).join('')}</div>
          <p class="ar-note" style="padding:0 18px 16px">O horário de pico aparece em vermelho.</p>
        </section>
      </div>
      <section class="ar-panel ar-mt"><div class="ar-panel-h"><h2>Divergências por tipo</h2></div>
        <table class="ar-tbl"><tbody>
        ${d.divergencias_por_tipo.map((x) => `<tr><td style="width:220px">${esc(x.nome)}</td><td>${barra(x.n, maxDiv, 'ar-r')}</td></tr>`).join('')}
        </tbody></table>
      </section>`;
  }

  async function carregarIndicadores() {
    indState.estado = 'carregando';
    renderIndicadores();
    try {
      indState.data = await api('/api/ar/indicadores?dias=' + indState.dias);
      indState.estado = '';
    } catch (e) {
      console.error('[AR] indicadores', e);
      indState.estado = 'erro';
    }
    renderIndicadores();
  }

  if (indPer) {
    indPer.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-ar-ind-dias]');
      if (!btn) return;
      indState.dias = Number(btn.getAttribute('data-ar-ind-dias')) || 30;
      carregarIndicadores();
    });
  }
  if (indExportBtn) {
    indExportBtn.addEventListener('click', () => {
      const de = (indState.data && indState.data.de) || diaISO(-(indState.dias - 1));
      const ate = (indState.data && indState.data.ate) || diaISO(0);
      window.location.href = `/api/ar/historico/export?de=${encodeURIComponent(de)}&ate=${encodeURIComponent(ate)}`;
    });
  }

  /* ---- Ajustes ---- */
  const ajCorpo = root.querySelector('[data-ar-aj-corpo]');

  function renderAjustesShell() {
    if (!ajCorpo) return;
    if (!pode('ajustes')) {
      ajCorpo.innerHTML = '<div class="ar-panel"><div class="ar-empty-row">Só o encarregado altera os ajustes.</div></div>';
      return;
    }
    if (ajState.estado === 'carregando' && !ajState.data) {
      ajCorpo.innerHTML = '<div class="ar-panel"><div class="ar-empty-row">Carregando ajustes…</div></div>';
      return;
    }
    if (ajState.estado === 'erro' && !ajState.data) {
      ajCorpo.innerHTML = '<div class="ar-panel"><div class="ar-empty-row">Não foi possível carregar os ajustes.</div></div>';
      return;
    }
    const d = ajState.data || {};
    const p = d.parametros || {};
    const confs = d.conferentes || [];
    const equipe = d.equipe || [];
    const forns = d.fornecedores || [];
    const mots = d.motoristas || [];
    const n = (nome, rot, dica, val) =>
      `<label>${rot}<input type="number" min="1" max="999" name="${nome}" value="${esc(val)}"><small>${dica}</small></label>`;

    ajCorpo.innerHTML = `<div class="ar-aj-duo">
      <form class="ar-panel" data-ar-fcfg autocomplete="off">
        <div class="ar-panel-h"><h2>Alertas e portão</h2></div>
        <div class="ar-panel-b">
          <div class="ar-two">${n('espera_atencao_min', 'Espera em âmbar', 'Minutos na fila', p.espera_atencao_min)}
            ${n('espera_critico_min', 'Espera em vermelho', 'Minutos na fila', p.espera_critico_min)}</div>
          <div class="ar-two">${n('descarga_atencao_min', 'Descarga em âmbar', 'Minutos no portão', p.descarga_atencao_min)}
            ${n('descarga_critico_min', 'Descarga em vermelho', 'Minutos no portão', p.descarga_critico_min)}</div>
          <div class="ar-two">${n('tolerancia_agenda_min', 'Tolerância da agenda', 'Minutos de atraso aceitos', p.tolerancia_agenda_min)}
            ${n('capacidade_portao', 'Descargas ao mesmo tempo', 'Caminhões no portão', p.capacidade_portao)}</div>
          <div class="ar-two">
            <label>Janela início<input type="time" name="janela_inicio" value="${esc(p.janela_inicio || '06:00')}"><small>Início do recebimento</small></label>
            <label>Janela fim<input type="time" name="janela_fim" value="${esc(p.janela_fim || '18:00')}"><small>Fim do recebimento</small></label>
          </div>
          <label class="ar-chk"><input type="checkbox" name="voz_monitor"${p.voz_monitor ? ' checked' : ''}> Falar as chamadas no monitor da TV</label>
          <div class="ar-err" data-ar-cfg-err style="margin-top:10px"></div>
          <button class="ar-btn ar-pri" type="submit" style="margin-top:12px">Salvar ajustes</button>
        </div>
      </form>
      <section class="ar-panel">
        <div class="ar-panel-h"><h2>Conferentes</h2>
          <span class="ar-sp"></span>
          <button type="button" class="ar-btn ar-sm ar-dark" data-ar-conf-add>Novo conferente</button>
        </div>
        <div class="ar-panel-b">
          <p class="ar-note" style="margin:0 0 12px">Aparecem ao iniciar e finalizar a descarga. Defina turno e intervalo de almoço de cada um.</p>
          <div data-ar-aj-confs>${confs.length
            ? `<div class="ar-tblw"><table class="ar-tbl"><thead><tr>
                <th>Nome</th><th>Turno</th><th>Almoço</th><th></th>
              </tr></thead><tbody>
              ${confs.map((c) => `<tr>
                <td><b>${esc(c.nome)}</b></td>
                <td>${esc(c.turno_inicio || '08:00')} – ${esc(c.turno_fim || '18:00')}</td>
                <td>${esc(c.almoco_inicio || '12:00')} – ${esc(c.almoco_fim || '13:00')}</td>
                <td style="text-align:right;white-space:nowrap">
                  <button type="button" class="ar-btn ar-sm" data-ar-conf-edit="${c.id}">Horários</button>
                  <button type="button" class="ar-btn ar-sm ar-r" data-ar-conf-del="${c.id}">Remover</button>
                </td>
              </tr>`).join('')}
              </tbody></table></div>`
            : '<span class="ar-note" style="margin:0">Nenhum conferente cadastrado.</span>'}</div>
        </div>
      </section>
    </div>
    <section class="ar-panel ar-mt">
      <div class="ar-panel-h"><h2>Equipe e funções</h2></div>
      <div class="ar-panel-b" style="padding-bottom:6px">
        <p class="ar-note" style="margin:0"><b>Lançador de NF</b> registra chegadas, chama e agenda.
          <b>Conferente</b> também inicia, finaliza e recusa.
          <b>Encarregado</b> pode tudo, inclusive prioridade, reabrir, encerrar o dia e estes ajustes.</p>
      </div>
      <div data-ar-aj-equipe>${equipe.length
        ? `<div class="ar-tblw"><table class="ar-tbl"><thead><tr><th>Matrícula</th><th>Função</th><th></th></tr></thead><tbody>
          ${equipe.map((e) => `<tr>
            <td><b>${esc(e.nome || e.usuario_id)}</b>${e.voce ? ' (você)' : ''}<br><small>${esc(e.usuario_id)}</small></td>
            <td><select data-ar-uf-uid="${esc(e.usuario_id)}" aria-label="Função">
              <option value="lancador"${e.funcao === 'lancador' ? ' selected' : ''}>Lançador de NF</option>
              <option value="conferente"${e.funcao === 'conferente' ? ' selected' : ''}>Conferente</option>
              <option value="encarregado"${e.funcao === 'encarregado' ? ' selected' : ''}>Encarregado</option>
            </select></td>
            <td style="text-align:right">${e.id
              ? `<button type="button" class="ar-btn ar-sm ar-r" data-ar-uf-del="${e.id}">Remover</button>`
              : ''}</td>
          </tr>`).join('')}
          </tbody></table></div>`
        : '<div class="ar-empty-row">Ninguém cadastrado ainda.</div>'}
        <div class="ar-panel-b">
          <div class="ar-inl" style="margin-top:8px">
            <input data-ar-uf-mat placeholder="Matrícula Consulta NF-e" aria-label="Matrícula">
            <select data-ar-uf-fn aria-label="Função nova">
              <option value="lancador">Lançador de NF</option>
              <option value="conferente">Conferente</option>
              <option value="encarregado">Encarregado</option>
            </select>
            <button type="button" class="ar-btn ar-dark" data-ar-uf-add>Incluir</button>
          </div>
        </div>
      </div>
    </section>
    <section class="ar-panel ar-mt">
      <div class="ar-panel-h"><h2>Pendências antigas</h2></div>
      <div class="ar-panel-b">
        <p class="ar-note" style="margin:0 0 12px">Cargas que ficaram em aberto (aguardando ou descarregando) em dias anteriores continuam bloqueando a chegada do mesmo motorista/placa. Finalize-as para liberar novos registros.</p>
        <button type="button" class="ar-btn ar-r" data-ar-pend-finalizar>Finalizar pendências até ontem</button>
      </div>
    </section>
    <section class="ar-panel ar-mt">
      <div class="ar-panel-h"><h2>Fornecedores</h2><span class="ar-sp"></span>
        <button type="button" class="ar-btn ar-sm ar-dark" data-ar-forn-novo>Novo fornecedor</button></div>
      <div class="ar-panel-b" style="padding-bottom:6px">
        <p class="ar-note" style="margin:0">Cadastro extra do módulo (CNPJ). Cresce sozinho nas chegadas.</p>
      </div>
      <div data-ar-aj-forn>${forns.length
        ? `<div class="ar-tblw"><table class="ar-tbl"><thead><tr>
            <th>Nome</th><th>CNPJ</th><th>Carga</th><th>Transportadora</th><th class="ar-num">Entregas</th><th></th>
          </tr></thead><tbody>
          ${forns.map((x) => `<tr>
            <td><b>${esc(x.nome)}</b></td><td>${esc(cnpjFmt(x.cnpj))}</td>
            <td>${tipoHtml(x.tipo_carga)}</td><td>${esc(x.transportadora || '—')}</td>
            <td class="ar-num">${x.usos || 0}</td>
            <td style="text-align:right;white-space:nowrap">
              <button type="button" class="ar-btn ar-sm" data-ar-forn-edit="${x.id}">Editar</button>
              <button type="button" class="ar-btn ar-sm ar-r" data-ar-forn-del="${x.id}">Excluir</button>
            </td></tr>`).join('')}
          </tbody></table></div>`
        : '<div class="ar-empty-row">Nenhum fornecedor ainda.</div>'}</div>
    </section>
    <section class="ar-panel ar-mt">
      <div class="ar-panel-h"><h2>Motoristas</h2><span class="ar-sp"></span>
        <button type="button" class="ar-btn ar-sm ar-dark" data-ar-mot-novo>Novo motorista</button></div>
      <div class="ar-panel-b" style="padding-bottom:6px">
        <p class="ar-note" style="margin:0">Chave = telefone. Nome e telefone ficam só nas telas internas.</p>
      </div>
      <div data-ar-aj-mot>${mots.length
        ? `<div class="ar-tblw"><table class="ar-tbl"><thead><tr>
            <th>Nome</th><th>Telefone</th><th>Placa</th><th>Transportadora</th><th class="ar-num">Entregas</th><th></th>
          </tr></thead><tbody>
          ${mots.map((m) => `<tr>
            <td><b>${esc(m.nome)}</b></td><td>${esc(telFmt(m.telefone))}</td>
            <td>${m.placa ? placaHtml(m.placa) : '—'}</td><td>${esc(m.transportadora || '—')}</td>
            <td class="ar-num">${m.usos || 0}</td>
            <td style="text-align:right;white-space:nowrap">
              <button type="button" class="ar-btn ar-sm" data-ar-mot-edit="${m.id}">Editar</button>
              <button type="button" class="ar-btn ar-sm ar-r" data-ar-mot-del="${m.id}">Excluir</button>
            </td></tr>`).join('')}
          </tbody></table></div>`
        : '<div class="ar-empty-row">Nenhum motorista ainda.</div>'}</div>
    </section>`;

    ligarAjustes();
  }

  function ligarAjustes() {
    if (!ajCorpo) return;
    const form = ajCorpo.querySelector('[data-ar-fcfg]');
    if (form && !form._arBound) {
      form._arBound = true;
      form.addEventListener('input', () => { ajState.sujo = true; });
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const errEl = form.querySelector('[data-ar-cfg-err]');
        const fd = new FormData(form);
        const body = {
          espera_atencao_min: Number(fd.get('espera_atencao_min')),
          espera_critico_min: Number(fd.get('espera_critico_min')),
          descarga_atencao_min: Number(fd.get('descarga_atencao_min')),
          descarga_critico_min: Number(fd.get('descarga_critico_min')),
          tolerancia_agenda_min: Number(fd.get('tolerancia_agenda_min')),
          capacidade_portao: Number(fd.get('capacidade_portao')),
          janela_inicio: String(fd.get('janela_inicio') || ''),
          janela_fim: String(fd.get('janela_fim') || ''),
          voz_monitor: form.elements.voz_monitor.checked
        };
        if (errEl) errEl.textContent = '';
        try {
          const out = await api('/api/ar/ajustes', { method: 'PUT', body: JSON.stringify(body) });
          if (ajState.data) ajState.data.parametros = out.parametros;
          ajState.sujo = false;
          aviso('Ajustes salvos.');
          await carregarDia();
        } catch (err) {
          if (errEl) errEl.textContent = err.message || 'Falha ao salvar.';
          else aviso(err.message || 'Falha', 'e');
        }
      });
    }

    const btnPend = ajCorpo.querySelector('[data-ar-pend-finalizar]');
    if (btnPend && !btnPend._arBound) {
      btnPend._arBound = true;
      btnPend.addEventListener('click', () => {
        if (!pode('encerrar_dia')) return;
        finalizarPendenciasDlg();
      });
    }

    const addConf = ajCorpo.querySelector('[data-ar-conf-add]');
    if (addConf && !addConf._arBound) {
      addConf._arBound = true;
      addConf.addEventListener('click', () => dialogoConferente(null));
    }
    ajCorpo.querySelectorAll('[data-ar-conf-edit]').forEach((btn) => {
      if (btn._arBound) return;
      btn._arBound = true;
      btn.addEventListener('click', () => {
        const id = Number(btn.getAttribute('data-ar-conf-edit'));
        const c = (ajState.data && ajState.data.conferentes || []).find((x) => Number(x.id) === id);
        if (c) dialogoConferente(c);
      });
    });
  }

  function dialogoConferente(c) {
    const x = c || {
      nome: '',
      turno_inicio: '08:00',
      turno_fim: '18:00',
      almoco_inicio: '12:00',
      almoco_fim: '13:00'
    };
    dlg.abrir({
      titulo: c ? `Horários — ${x.nome}` : 'Novo conferente',
      sub: 'Turno de trabalho e intervalo de almoço',
      ok: c ? 'Salvar horários' : 'Cadastrar',
      wide: true,
      campos: `<div class="ar-field-grid">
        <label class="ar-span2">Nome<input name="nome" value="${esc(x.nome || '')}" ${c ? '' : 'autofocus'}></label>
        <label>Início do turno<input type="time" name="turno_inicio" value="${esc(x.turno_inicio || '08:00')}"></label>
        <label>Fim do turno<input type="time" name="turno_fim" value="${esc(x.turno_fim || '18:00')}"></label>
        <label>Início do almoço<input type="time" name="almoco_inicio" value="${esc(x.almoco_inicio || '12:00')}"></label>
        <label>Fim do almoço<input type="time" name="almoco_fim" value="${esc(x.almoco_fim || '13:00')}"></label>
      </div>`,
      async aoConfirmar(d) {
        if (!d.nome) return 'Informe o nome.';
        const body = {
          nome: upperTxt(d.nome),
          turno_inicio: d.turno_inicio,
          turno_fim: d.turno_fim,
          almoco_inicio: d.almoco_inicio,
          almoco_fim: d.almoco_fim
        };
        try {
          if (c && c.id) {
            await api('/api/ar/conferentes/' + c.id, { method: 'PUT', body: JSON.stringify(body) });
          } else {
            await api('/api/ar/conferentes', { method: 'POST', body: JSON.stringify(body) });
          }
          aviso('Conferente salvo.');
          await carregarAjustes(true);
          await carregarDia();
        } catch (e) {
          return e.message;
        }
      }
    });
  }

  function dialogoForn(f) {
    const x = f || { nome: '', cnpj: '', tipo_carga: 'S', transportadora: '' };
    dlg.abrir({
      titulo: f ? 'Editar fornecedor' : 'Novo fornecedor',
      ok: f ? 'Salvar alterações' : 'Cadastrar fornecedor',
      wide: true,
      campos: `<div class="ar-field-grid">
        <label class="ar-span2">Nome<input name="nome" value="${esc(x.nome)}"></label>
        <label>CNPJ<input name="cnpj" inputmode="numeric" value="${esc(cnpjFmt(x.cnpj))}" placeholder="Só os números"></label>
        <label>Carga de costume<select name="tipo_carga">${Object.keys(TIPOS).map((k) =>
          `<option value="${k}"${(x.tipo_carga || 'S') === k ? ' selected' : ''}>${TIPOS[k]}</option>`).join('')}</select></label>
        <label class="ar-span2">Transportadora<input name="transportadora" value="${esc(x.transportadora || '')}"></label>
      </div>`,
      async aoConfirmar(d) {
        if (!d.nome) return 'Informe o nome.';
        const cnpj = soDigitos(d.cnpj);
        if (!cnpj || cnpj.length !== 14) return 'O CNPJ precisa ter 14 dígitos.';
        try {
          const body = {
            nome: upperTxt(d.nome),
            cnpj,
            tipo_carga: d.tipo_carga,
            transportadora: upperTxt(d.transportadora || '')
          };
          if (f && f.id) {
            await api('/api/ar/fornecedores/' + f.id, { method: 'PUT', body: JSON.stringify(body) });
          } else {
            await api('/api/ar/fornecedores', { method: 'POST', body: JSON.stringify(body) });
          }
          aviso('Fornecedor salvo.');
          await carregarAjustes(true);
        } catch (e) {
          return e.message;
        }
      }
    });
  }

  function dialogoMot(m) {
    const x = m || { nome: '', telefone: '', placa: '', transportadora: '' };
    dlg.abrir({
      titulo: m ? 'Editar motorista' : 'Novo motorista',
      ok: m ? 'Salvar alterações' : 'Cadastrar motorista',
      wide: true,
      campos: `<div class="ar-field-grid">
        <label class="ar-span2">Nome<input name="nome" value="${esc(x.nome)}"></label>
        <label>Telefone<input name="telefone" type="tel" value="${esc(telFmt(x.telefone))}"></label>
        <label>Placa<input name="placa" maxlength="8" value="${esc(x.placa || '')}"></label>
        <label class="ar-span2">Transportadora<input name="transportadora" value="${esc(x.transportadora || '')}"></label>
      </div>`,
      async aoConfirmar(d) {
        const tel = soDigitos(d.telefone);
        if (!d.nome) return 'Informe o nome.';
        if (tel.length < 10 || tel.length > 11) return 'Informe o telefone com DDD.';
        try {
          const body = {
            nome: upperTxt(d.nome),
            telefone: tel,
            placa: upperTxt(d.placa || ''),
            transportadora: upperTxt(d.transportadora || '')
          };
          if (m && m.id) {
            await api('/api/ar/motoristas/' + m.id, { method: 'PUT', body: JSON.stringify(body) });
          } else {
            await api('/api/ar/motoristas', { method: 'POST', body: JSON.stringify(body) });
          }
          aviso('Motorista salvo.');
          await carregarAjustes(true);
        } catch (e) {
          return e.message;
        }
      }
    });
  }

  if (ajCorpo) {
    ajCorpo.addEventListener('click', async (e) => {
      const delC = e.target.closest('[data-ar-conf-del]');
      if (delC) {
        const id = delC.getAttribute('data-ar-conf-del');
        try {
          await api('/api/ar/conferentes/' + id, { method: 'DELETE' });
          aviso('Conferente removido.');
          await carregarAjustes(true);
          await carregarDia();
        } catch (err) {
          aviso(err.message || 'Falha', 'e');
        }
        return;
      }
      if (e.target.closest('[data-ar-forn-novo]')) {
        dialogoForn(null);
        return;
      }
      const fe = e.target.closest('[data-ar-forn-edit]');
      if (fe) {
        const id = Number(fe.getAttribute('data-ar-forn-edit'));
        const f = (ajState.data && ajState.data.fornecedores || []).find((x) => Number(x.id) === id);
        if (f) dialogoForn(f);
        return;
      }
      const fd = e.target.closest('[data-ar-forn-del]');
      if (fd) {
        const id = fd.getAttribute('data-ar-forn-del');
        dlg.abrir({
          titulo: 'Excluir fornecedor?',
          ok: 'Excluir',
          classe: 'warn',
          async aoConfirmar() {
            try {
              await api('/api/ar/fornecedores/' + id, { method: 'DELETE' });
              aviso('Fornecedor excluído.');
              await carregarAjustes(true);
            } catch (err) {
              return err.message;
            }
          }
        });
        return;
      }
      if (e.target.closest('[data-ar-mot-novo]')) {
        dialogoMot(null);
        return;
      }
      const meBtn = e.target.closest('[data-ar-mot-edit]');
      if (meBtn) {
        const id = Number(meBtn.getAttribute('data-ar-mot-edit'));
        const m = (ajState.data && ajState.data.motoristas || []).find((x) => Number(x.id) === id);
        if (m) dialogoMot(m);
        return;
      }
      const md = e.target.closest('[data-ar-mot-del]');
      if (md) {
        const id = md.getAttribute('data-ar-mot-del');
        dlg.abrir({
          titulo: 'Excluir motorista?',
          ok: 'Excluir',
          classe: 'warn',
          async aoConfirmar() {
            try {
              await api('/api/ar/motoristas/' + id, { method: 'DELETE' });
              aviso('Motorista excluído.');
              await carregarAjustes(true);
            } catch (err) {
              return err.message;
            }
          }
        });
        return;
      }
      const ufAdd = e.target.closest('[data-ar-uf-add]');
      if (ufAdd) {
        const mat = (ajCorpo.querySelector('[data-ar-uf-mat]') || {}).value || '';
        const fn = (ajCorpo.querySelector('[data-ar-uf-fn]') || {}).value || 'lancador';
        try {
          await api('/api/ar/usuarios-funcao', {
            method: 'POST',
            body: JSON.stringify({ usuario_id: String(mat).trim(), funcao: fn })
          });
          aviso('Função salva.');
          await carregarAjustes(true);
          await carregarMe();
        } catch (err) {
          aviso(err.message || 'Falha', 'e');
        }
        return;
      }
      const ufDel = e.target.closest('[data-ar-uf-del]');
      if (ufDel) {
        const id = ufDel.getAttribute('data-ar-uf-del');
        try {
          await api('/api/ar/usuarios-funcao/' + id, { method: 'DELETE' });
          aviso('Função removida (volta ao padrão lançador).');
          await carregarAjustes(true);
          await carregarMe();
        } catch (err) {
          aviso(err.message || 'Falha', 'e');
        }
      }
    });

    ajCorpo.addEventListener('change', async (e) => {
      const sel = e.target.closest('select[data-ar-uf-uid]');
      if (!sel) return;
      try {
        await api('/api/ar/usuarios-funcao', {
          method: 'PUT',
          body: JSON.stringify({
            usuario_id: sel.getAttribute('data-ar-uf-uid'),
            funcao: sel.value
          })
        });
        aviso('Função atualizada.');
        await carregarMe();
        atualizarPermUi();
      } catch (err) {
        aviso(err.message || 'Falha', 'e');
        await carregarAjustes(true);
      }
    });
  }

  async function carregarAjustes(force) {
    if (!pode('ajustes')) {
      renderAjustesShell();
      return;
    }
    if (ajState.sujo && !force && ajState.data) return;
    ajState.estado = 'carregando';
    if (!ajState.data) renderAjustesShell();
    try {
      ajState.data = await api('/api/ar/ajustes');
      ajState.estado = '';
      ajState.sujo = false;
    } catch (e) {
      console.error('[AR] ajustes', e);
      ajState.estado = 'erro';
      if (!ajState.data) aviso(e.message || 'Falha ao carregar ajustes', 'e');
    }
    renderAjustesShell();
  }

  /* ---- Resumo / planilha do dia ---- */
  const btnCopiarResumo = root.querySelector('[data-ar-copiar-resumo]');
  if (btnCopiarResumo) {
    btnCopiarResumo.addEventListener('click', () => {
      copiarResumoDia().catch((e) => aviso(e.message || 'Falha ao copiar', 'e'));
    });
  }
  const btnBaixarDia = root.querySelector('[data-ar-baixar-dia]');
  if (btnBaixarDia) {
    btnBaixarDia.addEventListener('click', () => baixarPlanilhaDia());
  }

  /* ---- Encerrar o dia ---- */
  const btnEncerrar = root.querySelector('[data-ar-encerrar-dia]');
  if (btnEncerrar) {
    btnEncerrar.addEventListener('click', () => {
      if (!pode('encerrar_dia')) return;
      const abertos = [
        ...(dia && dia.fila || []),
        ...(dia && dia.portao && dia.portao.em_descarga || [])
      ];
      const dataRef = (dia && dia.data_ref) || diaISO(0);
      dlg.abrir({
        titulo: 'Encerrar o dia',
        ok: 'Encerrar o dia',
        classe: 'warn',
        sub: 'Os registros finalizados vão para o histórico. Os que ainda aguardam ou descarregam viram pendências do dia seguinte, com prioridade na fila e check-in do motorista.',
        campos: `<label>Dia do histórico<input type="date" name="dia" value="${esc(dataRef)}"></label>
          ${abertos.length
            ? `<p class="ar-note" style="margin:6px 0 0">${abertos.length === 1 ? '1 caminhão segue' : abertos.length + ' caminhões seguem'} em aberto e ${abertos.length === 1 ? 'vira pendência' : 'viram pendências'} do próximo dia.</p>`
            : ''}`,
        async aoConfirmar(d) {
          if (!d.dia) return 'Informe o dia.';
          try {
            const out = await api('/api/ar/encerrar-dia', {
              method: 'POST',
              body: JSON.stringify({ data: d.dia })
            });
            const pend = Number(out.pendentes) || 0;
            aviso(pl(out.encerrados, 'registro enviado', 'registros enviados') + ' ao histórico.' +
              (pend ? ` ${pl(pend, 'pendência segue', 'pendências seguem')} para o dia seguinte.` : ''));
            await carregarDia();
          } catch (e) {
            return e.message;
          }
        }
      });
    });
  }

  async function carregarMe() {
    setSync('', 'Carregando…');
    try {
      const res = await fetch('/api/ar/me', { credentials: 'same-origin' });
      if (res.status === 401) {
        setSync('ar-off', 'Sem sessão');
        if (whoName) whoName.textContent = 'Faça login';
        if (whoFunc) whoFunc.textContent = 'Consulta NF-e';
        if (banner) {
          banner.innerHTML = '<div class="ar-w">Faça login no Consulta NF-e para usar o Controle.</div>';
        }
        return null;
      }
      if (!res.ok) throw new Error('HTTP ' + res.status);
      me = await res.json();
      if (whoName) whoName.textContent = me.nome || me.matricula || 'Usuário';
      if (whoFunc) whoFunc.textContent = labelFuncao(me.funcao);
      if (whoAv) whoAv.textContent = iniciais(me.nome || me.matricula || '?');
      atualizarPermUi();
      setSync('ar-on', 'Online');
      return me;
    } catch (err) {
      console.error('[AR] me', err);
      setSync('ar-off', 'Offline');
      return null;
    }
  }

  async function carregarDia() {
    try {
      dia = await api('/api/ar/dia');
      renderAll();
      setSync('ar-on', 'Atualizado ' + new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
    } catch (err) {
      console.error('[AR] dia', err);
      setSync('ar-off', 'Erro ao carregar');
      if (banner) banner.innerHTML = `<div class="ar-e">${esc(err.message)}</div>`;
    }
  }

  carregarMe().then((u) => {
    if (u) {
      carregarDia();
      pollTimer = setInterval(carregarDia, 8000);
      const abaAtual = (location.hash || '').replace(/^#/, '');
      if (abaAtual === 'ajustes' && pode('ajustes')) carregarAjustes(true);
      else if (abaAtual === 'ajustes' && !pode('ajustes')) ativarAba('controle');
    }
  });
})();
