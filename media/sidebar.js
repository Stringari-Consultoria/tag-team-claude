// @ts-check
/* Desenha o painel a partir do ViewModel enviado pela extensão (src/ui/viewModel.ts). */
(function () {
  // @ts-ignore acquireVsCodeApi é injetado pelo VS Code
  const vscode = acquireVsCodeApi();
  const app = /** @type {HTMLElement} */ (document.getElementById('app'));
  /** @type {any} */
  let model;
  /** Conta com troca em andamento (feedback imediato até o próximo modelo chegar). */
  let busyId = /** @type {string|undefined} */ (undefined);

  const ICONS = {
    lock: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M11 6V4.5a3 3 0 1 0-6 0V6H4a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V7a1 1 0 0 0-1-1h-1Zm-5-1.5a2 2 0 1 1 4 0V6H6V4.5ZM4 7h8v7H4V7Zm4 2a1 1 0 0 0-.5 1.87V12h1v-1.13A1 1 0 0 0 8 9Z"/></svg>',
    more: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="3.5" cy="8" r="1.3"/><circle cx="8" cy="8" r="1.3"/><circle cx="12.5" cy="8" r="1.3"/></svg>',
    plus: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M7.5 2h1v5.5H14v1H8.5V14h-1V8.5H2v-1h5.5V2Z"/></svg>',
    save: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 2h8.6L14 4.4V13a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Zm1 1v3h7V3H4Zm0 10h8V8H4v5Zm1-9h2v1H5V4Z"/></svg>',
    warning: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M7.13 1.5a1 1 0 0 1 1.74 0l6.5 11.5A1 1 0 0 1 14.5 14.5h-13a1 1 0 0 1-.87-1.5l6.5-11.5ZM8 2l-6.5 11.5h13L8 2Zm-.5 4h1v4h-1V6Zm0 5h1v1h-1v-1Z"/></svg>',
    people: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.5 7a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Zm0-1a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3ZM1 13c0-2.2 2-4 4.5-4S10 10.8 10 13v1H1v-1Zm1 0h7c-.1-1.6-1.6-3-3.5-3S2.1 11.4 2 13Zm9.5-6a2 2 0 1 0 0-4 2 2 0 0 0 0 4Zm0-1a1 1 0 1 1 0-2 1 1 0 0 1 0 2Zm.5 2c1.7.2 3 1.5 3 3.2V13h-4v-1h3v-.8c0-1.1-.9-2-2-2.2h-.3l.3-1Z"/></svg>',
    refresh: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13.5 8A5.5 5.5 0 0 1 3.3 10.9l.9-.5A4.5 4.5 0 1 0 5 4.4V6H4V2.5h3.5v1H5.6A5.5 5.5 0 0 1 13.5 8Z"/></svg>',
    gear: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M9.1 1l.4 1.8c.4.1.8.3 1.1.5l1.6-1 1.5 1.5-1 1.6c.2.3.4.7.5 1.1l1.8.4v2.2l-1.8.4c-.1.4-.3.8-.5 1.1l1 1.6-1.5 1.5-1.6-1c-.3.2-.7.4-1.1.5L9.1 15H6.9l-.4-1.8c-.4-.1-.8-.3-1.1-.5l-1.6 1-1.5-1.5 1-1.6a4 4 0 0 1-.5-1.1L1 9.1V6.9l1.8-.4c.1-.4.3-.8.5-1.1l-1-1.6 1.5-1.5 1.6 1c.3-.2.7-.4 1.1-.5L6.9 1h2.2ZM8 5.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Zm0 1a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3Z"/></svg>',
  };

  /** @param {unknown} s */
  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] || c);
  }

  /** "em 2h 14min", "em 3d 9h", "em 12min" */
  function countdown(ms, now) {
    let diff = Math.max(0, ms - now);
    const d = Math.floor(diff / 86400000);
    diff -= d * 86400000;
    const h = Math.floor(diff / 3600000);
    diff -= h * 3600000;
    const m = Math.max(1, Math.round(diff / 60000));
    if (d > 0) return `em ${d}d ${h}h`;
    if (h > 0) return `em ${h}h ${String(m).padStart(2, '0')}min`;
    return `em ${m}min`;
  }

  /** "16:10" hoje, "seg 02:00" em outro dia */
  function clock(ms, now) {
    const date = new Date(ms);
    const time = date.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    const sameDay = new Date(now).toDateString() === date.toDateString();
    if (sameDay) return time;
    return `${date.toLocaleDateString('pt-BR', { weekday: 'short' }).replace('.', '')} ${time}`;
  }

  function dateShort(ms) {
    return new Date(ms).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
  }

  function age(ms, now) {
    const min = Math.round((now - ms) / 60000);
    if (min < 1) return 'agora';
    if (min < 60) return `há ${min} min`;
    const h = Math.round(min / 60);
    return h < 48 ? `há ${h} h` : `há ${Math.round(h / 24)} dias`;
  }

  function daysLeft(ms, now) {
    return Math.max(0, Math.ceil((ms - now) / 86400000));
  }

  function avatar(a, withDot) {
    return `<div class="avatar" style="--hue:${Number(a.hue) || 0}" aria-hidden="true">${esc(a.initials)}${withDot ? '<span class="dot"></span>' : ''}</div>`;
  }

  function meter(u, now, compact) {
    const pct = u.reset ? 0 : u.pct;
    let sub;
    if (u.lockedReason) sub = `Bloqueado: ${esc(u.lockedReason)}`;
    else if (u.reset) sub = 'Janela já resetou';
    else if (u.resetsAt) sub = compact ? `reseta ${esc(clock(u.resetsAt, now))}` : `Reseta ${esc(countdown(u.resetsAt, now))} · ${esc(clock(u.resetsAt, now))}`;
    else sub = '';
    const label = compact ? (u.key === 'fiveHour' ? '5h' : u.key === 'sevenDay' ? 'Semana' : u.label.replace('Semanal ', '')) : u.label;
    return `<div class="meter" role="meter" aria-label="${esc(u.label)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}">
      <div class="meter-top"><span>${esc(label)}</span><span class="pct ${u.reset ? '' : u.level}">${u.reset ? '—' : pct + '%'}</span></div>
      <div class="track"><div class="fill ${u.level}" style="--pct:${pct}%"></div></div>
      ${sub ? `<div class="meter-sub">${sub}</div>` : ''}
    </div>`;
  }

  function planBadge(a) {
    return a.plan ? `<span class="badge">${esc(a.plan)}</span>` : '';
  }

  function expiryLine(a, now) {
    if (a.needsLogin || a.health === 'expired') return '<span class="danger">Login expirado</span>';
    if (!a.expiresAt) return '';
    const d = daysLeft(a.expiresAt, now);
    if (a.health === 'expiring') return `<span class="warn">Login expira em ${d} ${d === 1 ? 'dia' : 'dias'}</span>`;
    return `<span>Login válido até ${esc(dateShort(a.expiresAt))}</span>`;
  }

  function activeCard(a, now) {
    const usage = a.usage.length
      ? `<div class="usage">${a.usage.map((u) => meter(u, now, false)).join('')}</div>`
      : model.usageEnabled && !a.unsaved
        ? '<div class="foot"><span class="spinner" aria-hidden="true"></span><span>Buscando limites de uso…</span></div>'
        : '';
    const foot = a.unsaved
      ? `<div class="foot"><span class="warn">Esta conta ainda não está salva.</span></div>
         <div style="margin-top:10px"><button class="btn block" data-action="saveCurrent">${ICONS.save}Salvar esta conta</button></div>`
      : `<div class="foot">${expiryLine(a, now)}${a.usageFetchedAt ? `<span>Uso lido ${esc(age(a.usageFetchedAt, now))}</span>` : ''}</div>`;
    const warn = model.banner?.kind === 'mismatch';
    return `<section class="card active${warn ? ' warn' : ''}" aria-label="Conta ativa ${esc(a.label)}">
      <div class="head">
        ${avatar(a, true)}
        <div class="who">
          <div class="name">${esc(a.label)}${a.locked ? `<span class="lock" title="Protegida por PIN">${ICONS.lock}</span>` : ''}</div>
          <div class="email" title="${esc(a.email)}">${esc(a.email)}${a.organizationName ? ` · ${esc(a.organizationName)}` : ''}</div>
        </div>
        <div class="actions">
          ${planBadge(a)}
          ${a.unsaved ? '' : `<button class="icon-btn" data-action="actions" data-id="${esc(a.id)}" title="Mais ações" aria-label="Mais ações para ${esc(a.label)}">${ICONS.more}</button>`}
        </div>
      </div>
      ${usage}
      ${foot}
    </section>`;
  }

  function otherCard(a, now) {
    const busy = busyId === a.id;
    const expired = a.needsLogin || a.health === 'expired';
    const primary = busy
      ? '<button class="btn" disabled><span class="spinner" aria-hidden="true"></span></button>'
      : expired
        ? `<button class="btn secondary" data-action="login" data-id="${esc(a.id)}" aria-label="Fazer login de novo com ${esc(a.label)}">Fazer login</button>`
        : `<button class="btn" data-action="switch" data-id="${esc(a.id)}" aria-label="Usar a conta ${esc(a.label)}">Usar</button>`;
    const mini = a.usage.filter((u) => u.key === 'fiveHour' || u.key === 'sevenDay');
    const foot = [expiryLine(a, now), a.usageStale && a.usageFetchedAt ? `<span>Uso lido ${esc(age(a.usageFetchedAt, now))}</span>` : '']
      .filter(Boolean)
      .join('');
    return `<article class="card compact${busy ? ' busy' : ''}" aria-label="Conta ${esc(a.label)}">
      <div class="head">
        ${avatar(a, false)}
        <div class="who">
          <div class="name">${esc(a.label)}${a.locked ? `<span class="lock" title="Protegida por PIN">${ICONS.lock}</span>` : ''}</div>
          <div class="email" title="${esc(a.email)}">${esc(a.email)}</div>
        </div>
        <div class="actions">
          ${primary}
          <button class="icon-btn" data-action="actions" data-id="${esc(a.id)}" title="Mais ações" aria-label="Mais ações para ${esc(a.label)}">${ICONS.more}</button>
        </div>
      </div>
      ${mini.length ? `<div class="mini${a.usageStale ? ' stale' : ''}" ${a.usageStale ? 'title="Leitura antiga: o valor atual pode ser outro"' : ''}>${mini.map((u) => meter(u, now, true)).join('')}</div>` : ''}
      ${foot ? `<div class="foot">${foot}</div>` : ''}
    </article>`;
  }

  function banner(b) {
    if (!b) return '';
    if (b.kind === 'mismatch') {
      const detail = `O perfil ativo é de <b>${esc(b.expected || 'uma conta')}</b>, mas os tokens em disco são de ${b.tokenOwner ? `<b>${esc(b.tokenOwner)}</b>` : 'outra conta'}. Uma sessão aberta provavelmente renovou o token depois da troca.`;
      return `<div class="banner" role="alert">${ICONS.warning}<div class="text"><strong>Login trocado</strong>${detail}<br><button class="btn" data-action="repair">Corrigir</button></div></div>`;
    }
    return '';
  }

  function empty() {
    const loggedOut = model.banner?.kind === 'loggedOut';
    return `<div class="empty">
      <div class="art">${ICONS.people}</div>
      <h2>${loggedOut ? 'Claude Code sem login' : 'Nenhuma conta salva'}</h2>
      <p>${loggedOut ? 'Adicione uma conta para começar.' : 'Salve a conta logada agora e adicione a de quem mais usa esta máquina.'}</p>
      <div class="stack">
        ${loggedOut ? '' : `<button class="btn block" data-action="saveCurrent">${ICONS.save}Salvar conta atual</button>`}
        <button class="btn block ${loggedOut ? '' : 'secondary'}" data-action="add">${ICONS.plus}Adicionar conta</button>
      </div>
    </div>`;
  }

  function render() {
    if (!model) return;
    const now = Date.now();
    const { active, others } = model;
    if (!active && others.length === 0) {
      app.innerHTML = banner(model.banner) + empty();
      return;
    }
    const loggedOut = model.banner?.kind === 'loggedOut'
      ? `<div class="banner" role="status">${ICONS.warning}<div class="text"><strong>Claude Code sem login</strong>Escolha uma conta abaixo para entrar.</div></div>`
      : '';
    app.innerHTML = `
      ${banner(model.banner)}${loggedOut}
      ${active ? `<div class="section-title" style="margin-top:0">Em uso</div>${activeCard(active, now)}` : ''}
      ${others.length ? `<div class="section-title">${active ? 'Outras contas' : 'Contas'} <span>${others.length}</span></div><div class="stack">${others.map((a) => otherCard(a, now)).join('')}</div>` : ''}
      <div style="margin-top:14px"><button class="btn block secondary" data-action="add">${ICONS.plus}Adicionar conta</button></div>
      <div class="hint">
        <button class="btn ghost" data-action="refresh">${ICONS.refresh} Atualizar</button>
        <button class="btn ghost" data-action="settings">${ICONS.gear} Configurações</button>
      </div>`;
  }

  app.addEventListener('click', (e) => {
    const target = /** @type {HTMLElement} */ (e.target).closest('[data-action]');
    if (!target) return;
    const action = target.getAttribute('data-action');
    const id = target.getAttribute('data-id') || undefined;
    if (action === 'switch' && id) {
      busyId = id;
      render();
      // Se a troca for cancelada (PIN, confirmação), o próximo modelo ou o timeout limpa o estado.
      setTimeout(() => {
        if (busyId === id) {
          busyId = undefined;
          render();
        }
      }, 15000);
    }
    vscode.postMessage({ type: action, id });
  });

  window.addEventListener('message', (e) => {
    if (e.data?.type !== 'model') return;
    model = e.data.model;
    busyId = undefined;
    render();
  });

  // Contagens regressivas andam sozinhas.
  setInterval(render, 30000);
  vscode.postMessage({ type: 'ready' });
})();
