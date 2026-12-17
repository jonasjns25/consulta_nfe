'use strict';

/**
 * Monitor da TV — polling ≤ 5 s, chamada 25 s, som/voz após um toque.
 */
(function () {
  const POLL_MS = 4000;
  const MAX_FILA = 6;

  const el = {
    lojaLogo: document.querySelector('[data-ar-loja-logo]'),
    sub: document.querySelector('[data-ar-sub]'),
    badge: document.querySelector('[data-ar-badge]'),
    clock: document.querySelector('[data-ar-clock]'),
    date: document.querySelector('[data-ar-date]'),
    portao: document.getElementById('arTvPortao'),
    agenda: document.getElementById('arTvAgenda'),
    filaN: document.getElementById('arTvFilaN'),
    fila: document.getElementById('arTvFila'),
    esperaMedia: document.querySelector('[data-ar-espera-media]'),
    syncTxt: document.querySelector('[data-ar-sync-txt]'),
    rodape: document.getElementById('arTvRodape'),
    call: document.getElementById('arTvCall'),
    hint: document.getElementById('arTvHint'),
    err: document.getElementById('arTvErr'),
    somBtn: document.getElementById('arTvSom'),
    fsBtn: document.getElementById('arTvFs'),
    gate: document.getElementById('arTvTokenGate'),
    gateForm: document.getElementById('arTvTokenForm'),
    gateInput: document.getElementById('arTvTokenInput')
  };

  let ultimoPayload = null;
  let chamadaAtiva = null;
  let chamadaAtivaKey = null;
  let chamadaJaExibidaKey = null;
  let chamadaTimer = null;
  let chamadaTick = null;
  let pollTimer = null;

  const Voz = {
    ativada: false,
    ctx: null,
    vozPt: null,
    async ativar() {
      try {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (AC && !this.ctx) this.ctx = new AC();
        if (this.ctx && this.ctx.state === 'suspended') await this.ctx.resume();
      } catch (_e) { /* ignore */ }
      this.ativada = true;
      this.escolherVoz();
      // Desbloqueia speechSynthesis no gesto do usuário (Chrome/Edge)
      try {
        if (window.speechSynthesis) {
          const warm = new SpeechSynthesisUtterance(' ');
          warm.volume = 0;
          warm.lang = 'pt-BR';
          speechSynthesis.speak(warm);
          speechSynthesis.cancel();
        }
      } catch (_eWarm) { /* ignore */ }
      this.bip();
      if (el.somBtn) {
        el.somBtn.classList.add('ar-on');
        el.somBtn.innerHTML = '<span class="ar-tv-dot" aria-hidden="true"></span> Som ativo';
      }
      if (el.hint) el.hint.innerHTML = '';
      try {
        localStorage.setItem('ar_monitor_som', '1');
      } catch (_e2) { /* ignore */ }
      // Se já há chamada na tela, fala agora que o som foi liberado
      if (chamadaAtiva) {
        this.chamar(chamadaAtiva, true);
      } else if (window.speechSynthesis) {
        this.falar('Som ativado. As chamadas serão faladas.');
      }
    },
    escolherVoz() {
      if (!window.speechSynthesis) return;
      try {
        const vos = speechSynthesis.getVoices() || [];
        const ptBr = vos.filter((v) => /pt[-_]?BR/i.test(v.lang));
        const pt = vos.filter((v) => /^pt/i.test(v.lang));
        // Preferência: Microsoft Francisca (Natural/Online) → outras Microsoft pt-BR → qualquer pt-BR
        this.vozPt =
          ptBr.find((v) => /francisca/i.test(v.name)) ||
          pt.find((v) => /francisca/i.test(v.name)) ||
          ptBr.find((v) => /microsoft/i.test(v.name) && /natural|online/i.test(v.name)) ||
          ptBr.find((v) => /microsoft/i.test(v.name)) ||
          ptBr[0] ||
          pt[0] ||
          null;
      } catch (_e) {
        this.vozPt = null;
      }
    },
    bip() {
      const c = this.ctx;
      if (!c) return;
      try {
        [0, 0.3].forEach((t, i) => {
          const o = c.createOscillator();
          const g = c.createGain();
          o.type = 'sine';
          o.frequency.value = i ? 660 : 880;
          g.gain.setValueAtTime(0.0001, c.currentTime + t);
          g.gain.exponentialRampToValueAtTime(0.35, c.currentTime + t + 0.02);
          g.gain.exponentialRampToValueAtTime(0.0001, c.currentTime + t + 0.26);
          o.connect(g).connect(c.destination);
          o.start(c.currentTime + t);
          o.stop(c.currentTime + t + 0.3);
        });
      } catch (_e) { /* ignore */ }
    },
    texto(ch) {
      const nome = (ch && ch.primeiro_nome) || '';
      const placa = (ch && (ch.placa || ch.placa_fmt)) || '';
      let quem;
      if (placa) {
        const letras = String(placa).replace(/[^A-Z0-9]/gi, '').split('').join(', ');
        quem = `motorista${nome ? ' ' + nome : ''}, placa ${letras}`;
      } else {
        quem = `motorista ${nome || (ch && ch.display) || ''}`;
      }
      const forn = (ch && ch.fornecedor) || '';
      return `Atenção, ${quem}. ${forn}. Dirija-se ao portão de descarga.`;
    },
    chamar(ch, forcar) {
      if (!this.ativada) return;
      const vozOff = (ch && ch.voz === false)
        || (ultimoPayload && ultimoPayload.parametros && ultimoPayload.parametros.voz_monitor === false);
      if (vozOff) {
        this.bip();
        return;
      }
      this.bip();
      const txt = this.texto(ch);
      setTimeout(() => this.falar(txt), forcar ? 200 : 900);
    },
    falar(txt) {
      if (!window.speechSynthesis) return;
      try {
        this.escolherVoz();
        const u = new SpeechSynthesisUtterance(txt);
        u.lang = 'pt-BR';
        u.rate = 0.95;
        if (this.vozPt) u.voice = this.vozPt;
        speechSynthesis.cancel();
        speechSynthesis.speak(u);
      } catch (_e) { /* ignore */ }
    }
  };

  if (window.speechSynthesis) {
    try {
      speechSynthesis.addEventListener('voiceschanged', () => Voz.escolherVoz());
      Voz.escolherVoz();
    } catch (_e) { /* ignore */ }
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function apiBase() {
    try {
      if (window.ArNative && typeof window.ArNative.apiBase === 'function') {
        const b = String(window.ArNative.apiBase() || '').trim().replace(/\/$/, '');
        if (b) return b;
      }
    } catch (_e) { /* ignore */ }
    if (window.AR_API_BASE) return String(window.AR_API_BASE).trim().replace(/\/$/, '');
    const q = new URLSearchParams(location.search);
    const fromQ = q.get('api');
    if (fromQ) return String(fromQ).trim().replace(/\/$/, '');
    return '';
  }

  function tokenMonitor() {
    try {
      if (window.ArNative && typeof window.ArNative.token === 'function') {
        const t = String(window.ArNative.token() || '').trim();
        if (t) return t;
      }
    } catch (_e) { /* ignore */ }
    const q = new URLSearchParams(location.search);
    return q.get('token') || localStorage.getItem('ar_monitor_token') || '';
  }

  function urlMonitorApi(token) {
    const base = apiBase();
    const path = '/api/ar/monitor?token=' + encodeURIComponent(token || '');
    return base ? (base + path) : path;
  }

  function p2(n) {
    return String(n).padStart(2, '0');
  }

  function duracao(ms) {
    if (ms == null || ms < 0 || !Number.isFinite(ms)) return '—';
    const m = Math.floor(ms / 60000);
    if (m < 60) return m + ' min';
    return Math.floor(m / 60) + 'h ' + p2(m % 60);
  }

  function hhmmIso(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) {
      const m = String(iso).match(/(\d{2}):(\d{2})/);
      return m ? `${m[1]}:${m[2]}` : '—';
    }
    return d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  }

  function placaHtml(item) {
    const placa = String((item && (item.placa_fmt || item.placa)) || '')
      .replace(/[^A-Z0-9-]/gi, '')
      .toUpperCase();
    if (placa) {
      const code = placa.replace(/-/g, '');
      return `<div class="ar-plate-m" title="${esc(code)}">
        <div class="ar-plate-m-h"><span><i></i>BRASIL</span><span>MERCOSUL</span></div>
        <div class="ar-plate-m-b">${esc(code)}</div>
      </div>`;
    }
    return `<span class="ar-tv-nid">${esc((item && item.display) || 'Sem placa')}</span>`;
  }

  function tipoHtml(item) {
    const label = (item && item.tipo_label) || (item && item.tipo_carga) || 'Outros';
    return `<span class="ar-cargo">${esc(label)}</span>`;
  }

  function atualizarRelogio(serverMs) {
    const d = serverMs ? new Date(serverMs) : new Date();
    if (el.clock) {
      el.clock.textContent = p2(d.getHours()) + ':' + p2(d.getMinutes());
    }
    if (el.date) {
      let t = d.toLocaleDateString('pt-BR', { weekday: 'long', day: 'numeric', month: 'long' });
      t = t.charAt(0).toUpperCase() + t.slice(1);
      el.date.textContent = t;
    }
  }

  function renderPortao(data) {
    const p = data.portao || {};
    const itens = p.em_descarga || [];
    const chamada = data.chamada;
    const prox = (data.fila && data.fila[0]) || p.proximo || null;

    if (!itens.length) {
      const proxCard = prox
        ? `<div class="ar-tvg-foot">
            <div class="ar-tvg-foot-h">
              <span>Próximo a encostar</span>
              ${chamada ? '<span class="ar-tvg-call">Chamada ativa</span>' : ''}
            </div>
            <div class="ar-tvg-next">
              ${placaHtml(prox)}
              <div class="ar-tvg-next-meta">
                <small>Fornecedor convocado</small>
                <b title="${esc(prox.fornecedor || '')}">${esc(prox.fornecedor || prox.display || '—')}</b>
                <span>${esc((prox.tipo_label || '') || 'Carga')} · Portão</span>
              </div>
            </div>
          </div>`
        : `<div class="ar-tvg-foot"><div class="ar-tvg-desc">Nenhum caminhão convocado no momento.</div></div>`;

      el.portao.innerHTML = `<div class="ar-tvg ar-free">
        <div class="ar-tvg-top">
          <span>Terminal principal</span>
          <span class="ar-tvg-pill ar-ok"><i></i>Operação normal</span>
        </div>
        <div class="ar-tvg-label">Status do portão</div>
        <div class="ar-tvg-big">Livre</div>
        <p class="ar-tvg-desc">Doca disponível. O motorista convocado deve se dirigir à cancela.</p>
        ${proxCard}
      </div>`;
      return;
    }

    el.portao.innerHTML = itens.map((c) => {
      const n = c.nivel || 0;
      return `<div class="ar-tvg ar-busy">
        <div class="ar-tvg-top">
          <span>Terminal principal</span>
          <span class="ar-tvg-pill ar-busy"><i></i>Em descarga</span>
        </div>
        <div class="ar-tvg-label">Status do portão</div>
        <div class="ar-tvg-big">Ocupado</div>
        <p class="ar-tvg-desc">Descarga em andamento desde ${esc(hhmmIso(c.inicio_em))} · ${esc(duracao(c.tempo_ms))}${n >= 2 ? ' (crítico)' : n === 1 ? ' (atenção)' : ''}.</p>
        <div class="ar-tvg-foot">
          <div class="ar-tvg-foot-h"><span>No portão agora</span></div>
          <div class="ar-tvg-next">
            ${placaHtml(c)}
            <div class="ar-tvg-next-meta">
              <small>Fornecedor</small>
              <b>${esc(c.fornecedor || '—')}</b>
              <span>${esc(c.tipo_label || 'Carga')}</span>
            </div>
          </div>
        </div>
      </div>`;
    }).join('');
  }

  function renderAgenda(data) {
    const ag = data.agendados || [];
    const total = data.agendados_total != null ? data.agendados_total : ag.length;
    if (!el.agenda) return;
    if (!ag.length) {
      el.agenda.innerHTML = '';
      return;
    }
    const more = total > ag.length
      ? `<div class="ar-tv-more">e mais ${total - ag.length} agendados</div>`
      : '';
    el.agenda.innerHTML = `<div class="ar-tv-ag"><h3>Agendados a seguir · ${total}</h3>${
      ag.map((a) => `<div class="${a.atrasado ? 'ar-late' : ''}"><b>${esc(a.hora)}</b><span>${esc(a.fornecedor)}</span></div>`).join('')
    }${more}</div>`;
  }

  function renderFila(data) {
    const fila = data.fila || [];
    const total = data.fila_total != null ? data.fila_total : fila.length;
    const n = data.numeros || {};
    if (el.filaN) el.filaN.textContent = String(total);
    if (el.esperaMedia) {
      el.esperaMedia.innerHTML = total
        ? `Tempo médio na fila: <strong>${esc(duracao(n.espera_media_ms))}</strong>`
        : '';
    }
    if (!fila.length) {
      el.fila.innerHTML = `<div class="ar-tv-empty">
        <b>Fila limpa</b>
        <span>Não há caminhões aguardando. Novos cadastros aparecem automaticamente aqui.</span>
      </div>`;
      return;
    }
    const rows = fila.map((c) => {
      const nivel = c.nivel || 0;
      const badges = [
        c.proximo ? '<span class="ar-tg ar-nx">Próximo</span>' : '',
        c.chamado_recente ? '<span class="ar-tg ar-cl">Chamado ao portão</span>' : '',
        c.pendente ? '<span class="ar-tg ar-pd">Pendência de ontem</span>' : '',
        c.prioridade && !c.pendente ? '<span class="ar-tg ar-pr">Prioridade</span>' : ''
      ].filter(Boolean).join('');
      return `<div class="ar-tq-r ar-w${nivel}${c.proximo ? ' ar-next' : ''}">
        ${badges ? `<div class="ar-tq-badges">${badges}</div>` : ''}
        <div class="ar-pos">${c.vez}</div>
        ${placaHtml(c)}
        <div class="ar-fn">
          <b title="${esc(c.fornecedor || '')}">${esc(c.fornecedor || '—')}</b>
          <small>${esc(c.transportadora || '')}</small>
          ${c.proximo ? '<span class="ar-ok-txt">Aguardando liberação do portão</span>' : ''}
        </div>
        ${tipoHtml(c)}
        <div class="ar-hr">${esc(hhmmIso(c.chegada_em))}</div>
        <div class="ar-wt">${esc(duracao(c.espera_ms))}</div>
      </div>`;
    }).join('');
    const more = total > (data.parametros && data.parametros.max_fila || MAX_FILA)
      ? `<div class="ar-tv-more">e mais ${total - fila.length} aguardando</div>`
      : '';
    el.fila.innerHTML = rows + more;
  }

  function renderRodape(data) {
    const n = data.numeros || {};
    const items = [
      [n.fila, 'na fila', ''],
      [n.descarga, 'em descarga', ''],
      [n.concluidos, 'concluídos hoje', 'ar-ok'],
      [duracao(n.espera_media_ms), 'de espera média', '']
    ];
    el.rodape.innerHTML = `<div class="ar-tv-f-kpis">${items.map(([v, t, cls]) =>
      `<div class="ar-kpi ${cls}"><b>${esc(v)}</b><span>${esc(t)}</span></div>`
    ).join('')}</div>
    <div class="ar-tv-f-sync"><i></i> Sistema sincronizado</div>`;
  }

  function chaveChamada(ch) {
    if (!ch) return '';
    return String(ch.carga_id) + '|' + String(ch.ate || '');
  }

  function fecharOverlayChamada() {
    if (el.call) el.call.innerHTML = '';
    chamadaAtiva = null;
    chamadaAtivaKey = null;
    if (chamadaTimer) {
      clearTimeout(chamadaTimer);
      chamadaTimer = null;
    }
    if (chamadaTick) {
      clearInterval(chamadaTick);
      chamadaTick = null;
    }
  }

  function mostrarChamada(ch, seg) {
    if (!ch || !el.call) return;
    const key = chaveChamada(ch);
    if (!key || chamadaJaExibidaKey === key || chamadaAtivaKey === key) return;
    chamadaAtivaKey = key;
    chamadaJaExibidaKey = key;
    chamadaAtiva = ch;
    const restMs = Math.max(0, Number(seg != null ? seg : ch.segundos_restantes) || 0) * 1000;
    const capMs = (ch.segundos || 25) * 1000;
    const ms = restMs > 0 ? Math.min(restMs, capMs) : capMs;
    const callMs = Math.max(3000, ms);
    const endsAt = Date.now() + callMs;
    const segRest = Math.max(1, Math.ceil(callMs / 1000));
    const ordem = ch.ordem != null ? String(ch.ordem).padStart(2, '0') : '—';
    const placaBlock = (ch.placa || ch.placa_fmt)
      ? `<div class="ar-call-platewrap">
          <span class="ar-call-kicker">Placa autorizada no portal</span>
          ${placaHtml(ch)}
        </div>`
      : `<div class="ar-callname">${esc(ch.display || 'Sem placa')}</div>`;
    const condutor = ch.primeiro_nome
      ? `<div class="ar-call-driver">
          <span class="ar-call-kicker">Condutor</span>
          <b>${esc(String(ch.primeiro_nome).toUpperCase())}</b>
        </div>`
      : '';
    const forn = esc(ch.fornecedor || ch.transportadora || '—');
    const transp = ch.transportadora && ch.fornecedor && ch.transportadora !== ch.fornecedor
      ? `<small>${esc(ch.transportadora)}</small>`
      : '';
    const tipo = esc(ch.tipo_label || 'Carga');
    const vols = ch.vol_nf != null && ch.vol_nf !== ''
      ? `${esc(ch.vol_nf)}`
      : '—';

    el.call.innerHTML = `<div class="ar-callov" role="alert" aria-live="assertive" style="--ar-call-ms:${callMs}ms">
      <div class="ar-call-card">
        <div class="ar-call-ribbon">
          <span class="ar-call-ribbon-t">Atenção motorista · entrada liberada</span>
          <span class="ar-call-ribbon-pills">
            <span>Cancela liberada</span>
            <span>Ordem na fila <b>#${esc(ordem)}</b></span>
          </span>
        </div>
        <div class="ar-call-stage">
          ${placaBlock}
          <div class="ar-call-mid">
            <span class="ar-call-kicker">Transportadora / fornecedor</span>
            <h2 class="ar-call-forn">${forn}</h2>
            ${transp}
            ${condutor}
            <div class="ar-call-specs">
              <div><span>Tipo</span><b>${tipo}</b></div>
              <div><span>Volumes (NF)</span><b>${vols}</b></div>
              <div><span>Ordem na fila</span><b>${esc(ordem)}</b></div>
            </div>
          </div>
          <div class="ar-call-dest">
            <span class="ar-call-dest-live">Destino designado</span>
            <span class="ar-call-dest-sub">Dirija-se ao</span>
            <div class="ar-call-dest-badge">PORTÃO</div>
            <span class="ar-call-dest-go">Portão de descarga</span>
            <span class="ar-call-dest-speed">Velocidade máx. no pátio: 20 km/h</span>
          </div>
        </div>
        <div class="ar-call-foot">
          <div class="ar-call-route">
            <b>Orientação:</b> Apresente o DANFE na portaria · EPI obrigatório (colete e bota)
          </div>
          <div class="ar-call-timer">Tempo de exibição: <b data-ar-call-sec>${segRest}s restantes</b></div>
        </div>
        <div class="ar-callbar" aria-hidden="true"><i></i></div>
      </div>
    </div>`;
    Voz.chamar(ch);
    if (chamadaTick) clearInterval(chamadaTick);
    chamadaTick = setInterval(() => {
      const left = Math.max(0, Math.ceil((endsAt - Date.now()) / 1000));
      const secEl = el.call && el.call.querySelector('[data-ar-call-sec]');
      if (secEl) secEl.textContent = left > 0 ? `${left}s restantes` : '0s restantes';
      if (left <= 0 && chamadaTick) {
        clearInterval(chamadaTick);
        chamadaTick = null;
      }
    }, 250);
    if (chamadaTimer) clearTimeout(chamadaTimer);
    chamadaTimer = setTimeout(fecharOverlayChamada, callMs);
  }

  function verChamada(data) {
    const ch = data.chamada;
    if (!ch) {
      chamadaJaExibidaKey = null;
      fecharOverlayChamada();
      return;
    }
    const key = chaveChamada(ch);
    if (chamadaJaExibidaKey && chamadaJaExibidaKey !== key) {
      chamadaJaExibidaKey = null;
      fecharOverlayChamada();
    }
    mostrarChamada(ch, ch.segundos_restantes);
  }

  function mostrarErro(msg) {
    if (!el.err) return;
    el.err.classList.remove('ar-hidden');
    el.err.textContent = msg;
  }

  function limparErro() {
    if (!el.err) return;
    el.err.classList.add('ar-hidden');
    el.err.textContent = '';
  }

  function mostrarGate(motivo) {
    if (!el.gate) {
      mostrarErro(motivo || 'Token ausente. Use ?token=…');
      return;
    }
    el.gate.classList.remove('ar-hidden');
    if (el.gateInput) {
      try { el.gateInput.value = tokenMonitor(); } catch (_e) { /* ignore */ }
      el.gateInput.focus();
    }
    if (motivo) mostrarErro(motivo);
  }

  function esconderGate() {
    if (el.gate) el.gate.classList.add('ar-hidden');
  }

  function salvarToken(tok) {
    const t = String(tok || '').trim();
    if (!t) return '';
    try { localStorage.setItem('ar_monitor_token', t); } catch (_e) { /* ignore */ }
    const u = new URL(location.href);
    u.searchParams.set('token', t);
    history.replaceState(null, '', u.pathname + u.search + u.hash);
    return t;
  }

  function render(data) {
    ultimoPayload = data;
    limparErro();
    if (el.lojaLogo && data.loja && data.loja.nome) {
      el.lojaLogo.alt = data.loja.nome;
    }
    if (el.sub && data.loja) el.sub.textContent = data.loja.subtitulo || '';
    atualizarRelogio(data.server_time_ms || Date.now());
    renderPortao(data);
    renderAgenda(data);
    renderFila(data);
    renderRodape(data);
    verChamada(data);
    atualizarHintSom(data);
  }

  function atualizarHintSom(data) {
    const vozOff = data && data.parametros && data.parametros.voz_monitor === false;
    if (el.somBtn) {
      el.somBtn.classList.toggle('ar-on', Boolean(Voz.ativada));
      el.somBtn.innerHTML = Voz.ativada
        ? '<span class="ar-tv-dot" aria-hidden="true"></span> Som ativo'
        : '<span class="ar-tv-dot" aria-hidden="true"></span> Ativar som';
    }
    if (el.fsBtn && document.fullscreenElement) {
      el.fsBtn.textContent = 'Sair da tela cheia';
    } else if (el.fsBtn) {
      el.fsBtn.textContent = 'Tela cheia';
    }
    if (el.syncTxt) {
      const agora = new Date();
      el.syncTxt.textContent = 'Atualizado ' +
        String(agora.getHours()).padStart(2, '0') + ':' +
        String(agora.getMinutes()).padStart(2, '0') + ':' +
        String(agora.getSeconds()).padStart(2, '0');
    }
    if (!el.hint) return;
    if (Voz.ativada || vozOff) {
      el.hint.innerHTML = '';
      return;
    }
    el.hint.innerHTML = '<button type="button" class="ar-somhint" data-ar-som-hint>Toque aqui para ativar o som das chamadas</button>';
  }

  async function carregar() {
    const token = tokenMonitor();
    if (!token) {
      mostrarGate('Informe o token do monitor para continuar.');
      return;
    }
    const url = urlMonitorApi(token);
    try {
      const res = await fetch(url, {
        credentials: 'omit',
        headers: { 'x-ar-monitor-token': token },
        cache: 'no-store',
        mode: 'cors'
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) {
        try { localStorage.removeItem('ar_monitor_token'); } catch (_e) { /* ignore */ }
        mostrarGate(data.erro || 'Token inválido. Confira AR_MONITOR_TOKEN no servidor.');
        return;
      }
      if (!res.ok) {
        mostrarErro(data.erro || 'Falha ao carregar o monitor.');
        return;
      }
      esconderGate();
      salvarToken(token);
      render(data);
    } catch (err) {
      console.error('[AR] monitor', err);
      mostrarErro('Sem conexão com o servidor. Tentando de novo…');
    }
  }

  if (el.gateForm) {
    el.gateForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const tok = el.gateInput ? el.gateInput.value : '';
      if (!salvarToken(tok)) return;
      limparErro();
      esconderGate();
      carregar();
    });
  }

  function ativarSomGesture() {
    Voz.ativar();
  }

  if (el.somBtn) {
    el.somBtn.addEventListener('click', (e) => {
      e.preventDefault();
      ativarSomGesture();
    });
  }
  document.addEventListener('click', (e) => {
    const t = e.target;
    if (t && (t.closest('[data-ar-som-hint]') || t.closest('.ar-somhint'))) {
      e.preventDefault();
      ativarSomGesture();
    }
  });
  // Um toque em qualquer lugar na primeira interação também libera o áudio
  let gestureOnce = false;
  document.body.addEventListener('pointerdown', () => {
    if (gestureOnce) return;
    gestureOnce = true;
    if (!Voz.ativada) {
      /* não força ativação automática — só prepara contexto se já marcado */
      try {
        if (localStorage.getItem('ar_monitor_som') === '1') ativarSomGesture();
      } catch (_e) { /* ignore */ }
    }
  }, { passive: true });

  if (el.fsBtn) {
    el.fsBtn.addEventListener('click', () => {
      const root = document.documentElement;
      if (!document.fullscreenElement) {
        if (root.requestFullscreen) root.requestFullscreen().catch(() => {});
        el.fsBtn.textContent = 'Sair da tela cheia';
      } else if (document.exitFullscreen) {
        document.exitFullscreen().catch(() => {});
        el.fsBtn.textContent = 'Tela cheia';
      }
    });
    document.addEventListener('fullscreenchange', () => {
      if (!el.fsBtn) return;
      el.fsBtn.textContent = document.fullscreenElement ? 'Sair da tela cheia' : 'Tela cheia';
    });
  }

  setInterval(() => {
    if (ultimoPayload) atualizarRelogio(Date.now());
    else atualizarRelogio();
  }, 1000);

  /* Modo kiosk / Android TV: mantém tela ligada e favorece fullscreen */
  const modoKiosk = document.body.classList.contains('ar-tv-kiosk')
    || new URLSearchParams(location.search).has('kiosk');
  let wakeLock = null;
  async function pedirWakeLock() {
    if (!modoKiosk || !('wakeLock' in navigator)) return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } catch (_e) { /* TV/browser pode negar */ }
  }
  function tentarFullscreen() {
    if (!modoKiosk || document.fullscreenElement) return;
    const root = document.documentElement;
    if (root.requestFullscreen) root.requestFullscreen().catch(() => {});
  }
  if (modoKiosk) {
    document.body.classList.add('ar-tv-kiosk');
    pedirWakeLock();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') pedirWakeLock();
    });
    // Primeiro OK/Enter do controle remoto: som + tela cheia
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ' || e.key === 'MediaPlayPause') {
        if (!Voz.ativada) ativarSomGesture();
        tentarFullscreen();
      }
    });
  }

  carregar();
  pollTimer = setInterval(carregar, POLL_MS);
  window.addEventListener('beforeunload', () => {
    if (pollTimer) clearInterval(pollTimer);
    if (chamadaTimer) clearTimeout(chamadaTimer);
    if (chamadaTick) clearInterval(chamadaTick);
  });
})();
