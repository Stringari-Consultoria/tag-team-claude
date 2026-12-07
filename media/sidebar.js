// @ts-check
/* Desenha o painel a partir do ViewModel enviado pela extensão (src/ui/viewModel.ts). */
(function () {
  // @ts-ignore acquireVsCodeApi é injetado pelo VS Code
  const vscode = acquireVsCodeApi();
  const app = /** @type {HTMLElement} */ (document.getElementById('app'));
  /** @type {any} */
  let model;
  /** @type {Record<string, string>} */
  let S = {};
  let locale = 'en';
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
    shield: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1 2.5 3v4.2c0 3.4 2.3 6.4 5.5 7.8 3.2-1.4 5.5-4.4 5.5-7.8V3L8 1Zm4.5 6.2c0 2.8-1.8 5.3-4.5 6.7-2.7-1.4-4.5-3.9-4.5-6.7V3.7L8 2.1l4.5 1.6v3.5Z"/></svg>',
    cloud: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M12 7.1A4.5 4.5 0 0 0 3.3 6 3.5 3.5 0 0 0 4 13h7.5a3 3 0 0 0 .5-5.9ZM11.5 12H4a2.5 2.5 0 0 1-.3-5l.4-.1.1-.4a3.5 3.5 0 0 1 6.8.9l.1.5.5.1a2 2 0 0 1-.1 4Z"/></svg>',
    stop: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1a7 7 0 1 1 0 14A7 7 0 0 1 8 1Zm0 1a6 6 0 1 0 0 12A6 6 0 0 0 8 2Zm-2 4h4v4H6V6Z"/></svg>',
  };

  /** @param {unknown} s */
  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] || c);
  }

  /** Texto traduzido com {0}, {1}… já escapados. */
  function tr(key, ...args) {
    return esc(S[key] ?? key).replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)] ?? ''));
  }

  /** "2h 14m", "3d 9h", "12m" */
  function countdown(ms, now) {
    const total = Math.max(1, Math.ceil((ms - now) / 60000));
    const d = Math.floor(total / 1440);
    const h = Math.floor((total % 1440) / 60);
    const m = total % 60;
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
    return `${m}m`;
  }

  /** "16:10" hoje, "seg 02:00" em outro dia */
  function clock(ms, now) {
    const date = new Date(ms);
    const time = date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
    if (new Date(now).toDateString() === date.toDateString()) return time;
    return `${date.toLocaleDateString(locale, { weekday: 'short' }).replace('.', '')} ${time}`;
  }

  function dateShort(ms) {
    return new Date(ms).toLocaleDateString(locale, { day: '2-digit', month: '2-digit' });
  }

  function age(ms, now) {
    const min = Math.round((now - ms) / 60000);
    if (min < 1) return tr('now');
    if (min < 60) return tr('minutesAgo', min);
    const h = Math.round(min / 60);
    return h < 48 ? tr('hoursAgo', h) : tr('daysAgo', Math.round(h / 24));
  }

  function duration(minutes) {
    if (minutes < 60) return `${minutes}m`;
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return m ? `${h}h ${String(m).padStart(2, '0')}m` : `${h}h`;
  }

  function daysLeft(ms, now) {
    return Math.max(0, Math.ceil((ms - now) / 86400000));
  }

  function avatar(a, dot) {
    return `<div class="avatar" data-hue="${Number(a.hue) || 0}" aria-hidden="true">${esc(a.initials)}${dot ? `<span class="dot ${dot}"></span>` : ''}</div>`;
  }

  function meter(u, now, compact) {
    const pct = u.reset ? 0 : u.pct;
    let sub;
    if (u.lockedReason) sub = tr('blocked', u.lockedReason);
    else if (u.reset) sub = tr('windowReset');
    else if (u.resetsAt) sub = compact ? tr('resetsAt', clock(u.resetsAt, now)) : tr('resetsIn', tr('in', countdown(u.resetsAt, now)), clock(u.resetsAt, now));
    else sub = '';
    const full = S[`label_${u.key}`] ? tr(`label_${u.key}`) : esc(u.label);
    const label = compact ? (u.key === 'fiveHour' ? tr('fiveHourShort') : u.key === 'sevenDay' ? tr('weekShort') : full) : full;
    const capText = u.cap ? (u.capReleased ? tr('limitReleased', u.cap) : tr('limitPct', u.cap)) : '';
    if (capText && !compact) sub = sub ? `${capText} · ${sub}` : capText;
    const mark = u.cap ? `<div class="cap-mark${u.capReleased ? ' released' : ''}" data-cap="${Number(u.cap) || 0}" title="${capText}"></div>` : '';
    return `<div class="meter" role="meter" aria-label="${full}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"${capText ? ` title="${capText}"` : ''}>
      <div class="meter-top"><span>${label}</span><span class="pct ${u.reset ? '' : u.level}">${u.reset ? '—' : pct + '%'}</span></div>
      <div class="track"><div class="fill ${u.level}" data-pct="${pct}"></div>${mark}</div>
      ${sub ? `<div class="meter-sub">${sub}</div>` : ''}
    </div>`;
  }

  /** Barras dos minutos de uso por dia (últimos 7 dias). */
  function activityChart(a, now) {
    const act = a.activity;
    if (!act || act.total === 0) return '';
    const max = Math.max(...act.days.map((d) => d.minutes), 1);
    const bars = act.days
      .map((d, i) => {
        const h = Math.max(d.minutes ? 3 : 1, Math.round((d.minutes / max) * 22));
        const date = new Date(`${d.day}T12:00:00`);
        const label = `${date.toLocaleDateString(locale, { weekday: 'short', day: '2-digit' })}: ${duration(d.minutes)}${d.peak5h !== undefined ? ` · ${S.peakOfDay?.replace('{0}', String(d.peak5h)) ?? ''}` : ''}`;
        return `<rect x="${i * 14}" y="${24 - h}" width="10" height="${h}" rx="2" class="${i === act.days.length - 1 ? 'today' : ''}${d.minutes ? '' : ' zero'}"><title>${esc(label)}</title></rect>`;
      })
      .join('');
    return `<div class="activity" title="${tr('activityTitle')}">
      <svg class="bars" viewBox="0 0 94 24" preserveAspectRatio="none" role="img" aria-label="${tr('activityTitle')}">${bars}</svg>
      <div class="activity-text"><span>${tr('today', duration(act.today))}</span><span>${tr('last7', duration(act.total))}</span></div>
    </div>`;
  }

  function planBadge(a) {
    return a.plan ? `<span class="badge">${esc(a.plan)}</span>` : '';
  }

  function expiryLine(a, now) {
    if (a.needsLogin || a.health === 'expired') return `<span class="danger">${tr('loginExpired')}</span>`;
    if (!a.expiresAt) return '';
    if (a.health === 'expiring') return `<span class="warn">${tr('loginExpiresIn', daysLeft(a.expiresAt, now))}</span>`;
    return `<span>${tr('loginValidUntil', dateShort(a.expiresAt))}</span>`;
  }

  function whoLine(a, withOrg) {
    const parts = [esc(a.email)];
    if (withOrg && a.organizationName) parts.push(esc(a.organizationName));
    return `<div class="email" title="${esc(a.email)}">${parts.join(' · ')}</div>${a.owner ? `<div class="owner">${tr('owner', a.owner)}</div>` : ''}`;
  }

  function activeCard(a, now) {
    const locked = model.banner?.kind === 'locked';
    const capLocked = locked && model.banner.reason === 'usageCap';
    const warn = model.banner?.kind === 'mismatch';
    let usage = '';
    // Bloqueada pelo limite: as barras mostram por quê.
    if (capLocked && a.usage.length) usage = `<div class="usage">${a.usage.map((u) => meter(u, now, false)).join('')}</div>`;
    else if (!locked && a.usage.length) usage = `<div class="usage">${a.usage.map((u) => meter(u, now, false)).join('')}</div>`;
    else if (!locked && model.usageEnabled && !a.unsaved) {
      usage = a.usageUnavailable
        ? `<div class="foot"><span class="warn">${tr('usageUnavailable')}</span></div>`
        : `<div class="foot"><span class="spinner" aria-hidden="true"></span><span>${tr('fetchingUsage')}</span></div>`;
    }
    let foot;
    if (a.unsaved) {
      foot = `<div class="foot"><span class="warn">${tr('notSaved')}</span></div>
         <div class="mt-10"><button class="btn block" data-action="saveCurrent">${ICONS.save}${tr('saveThis')}</button></div>`;
    } else if (capLocked) {
      foot = `<div class="mt-12"><button class="btn block" data-action="unlock">${ICONS.lock}${tr('allowMore')}</button></div>`;
    } else if (locked) {
      foot = `<div class="mt-12"><button class="btn block" data-action="unlock">${ICONS.lock}${tr('unlock')}</button></div>`;
    } else {
      const release = a.capPressing
        ? `<div class="mt-10"><button class="btn block secondary" data-action="releaseCap" data-id="${esc(a.id)}">${ICONS.lock}${tr('allowMoreThanLimit')}</button></div>`
        : '';
      foot = `${release}${activityChart(a, now)}<div class="foot">${expiryLine(a, now)}${a.usageFetchedAt ? `<span>${tr('usageRead', age(a.usageFetchedAt, now))}</span>` : ''}</div>`;
    }
    const cls = ['card', 'active', warn ? 'warn' : '', locked ? 'locked' : ''].filter(Boolean).join(' ');
    return `<section class="${cls}" aria-label="${tr('activeAccount', a.label)}">
      <div class="head">
        ${avatar(a, locked ? 'lock' : warn ? 'warn' : 'ok')}
        <div class="who">
          <div class="name"><span class="label">${esc(a.label)}</span>${a.locked ? `<span class="lock" title="${tr('pinProtected')}">${ICONS.lock}</span>` : ''}</div>
          ${whoLine(a, true)}
        </div>
        <div class="actions">
          ${planBadge(a)}
          ${a.unsaved ? '' : `<button class="icon-btn" data-action="actions" data-id="${esc(a.id)}" title="${tr('moreActions')}" aria-label="${tr('moreActionsFor', a.label)}">${ICONS.more}</button>`}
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
        ? `<button class="btn secondary" data-action="login" data-id="${esc(a.id)}" aria-label="${tr('loginAgainWith', a.label)}">${tr('login')}</button>`
        : `<button class="btn" data-action="switch" data-id="${esc(a.id)}" aria-label="${tr('useAccount', a.label)}">${tr('use')}</button>`;
    const mini = a.usage.filter((u) => u.key === 'fiveHour' || u.key === 'sevenDay');
    const foot = [expiryLine(a, now), a.usageStale && a.usageFetchedAt ? `<span>${tr('usageRead', age(a.usageFetchedAt, now))}</span>` : '']
      .filter(Boolean)
      .join('');
    return `<article class="card compact${busy ? ' busy' : ''}" aria-label="${tr('account', a.label)}">
      <div class="head">
        ${avatar(a, '')}
        <div class="who">
          <div class="name"><span class="label">${esc(a.label)}</span>${a.locked ? `<span class="lock" title="${tr('pinProtected')}">${ICONS.lock}</span>` : ''}</div>
          ${whoLine(a, false)}
        </div>
        <div class="actions">
          ${primary}
          <button class="icon-btn" data-action="actions" data-id="${esc(a.id)}" title="${tr('moreActions')}" aria-label="${tr('moreActionsFor', a.label)}">${ICONS.more}</button>
        </div>
      </div>
      ${mini.length ? `<div class="mini${a.usageStale ? ' stale' : ''}" ${a.usageStale ? `title="${tr('staleUsage')}"` : ''}>${mini.map((u) => meter(u, now, true)).join('')}</div>` : ''}
      ${foot ? `<div class="foot">${foot}</div>` : ''}
    </article>`;
  }

  function banner(b) {
    if (!b) return '';
    if (b.kind === 'mismatch') {
      const expected = `<b>${esc(b.expected || S.anAccount)}</b>`;
      const owner = b.tokenOwner ? `<b>${esc(b.tokenOwner)}</b>` : esc(S.anotherAccount);
      const detail = esc(S.swappedDetail).replace('{0}', expected).replace('{1}', owner);
      return `<div class="banner" role="alert">${ICONS.warning}<div class="text"><strong>${tr('swappedTitle')}</strong>${detail}<br>
        <button class="btn" data-action="repair">${tr('fix')}</button>
        <button class="btn secondary" data-action="closeSessions">${tr('closeSessions')}</button></div></div>`;
    }
    if (b.kind === 'locked' && b.reason === 'usageCap') {
      return `<div class="banner" role="status">${ICONS.warning}<div class="text"><strong>${tr('capLockedTitle')}</strong>${tr('capLockedDetail', b.label)}</div></div>`;
    }
    if (b.kind === 'locked') {
      return `<div class="banner info" role="status">${ICONS.lock}<div class="text"><strong>${tr('lockedTitle')}</strong>${tr('lockedDetail', b.label)}</div></div>`;
    }
    return '';
  }

  function empty() {
    const loggedOut = model.banner?.kind === 'loggedOut';
    return `<div class="empty">
      <div class="art">${ICONS.people}</div>
      <h2>${loggedOut ? tr('loggedOutTitle') : tr('emptyTitle')}</h2>
      <p>${loggedOut ? tr('loggedOutAdd') : tr('emptyDetail')}</p>
      <div class="stack">
        ${loggedOut ? '' : `<button class="btn block" data-action="saveCurrent">${ICONS.save}${tr('saveCurrent')}</button>`}
        <button class="btn block ${loggedOut ? '' : 'secondary'}" data-action="add">${ICONS.plus}${tr('addAccount')}</button>
      </div>
    </div>`;
  }

  /** Conta salva em outra máquina (Settings Sync), sem login nesta: botão "Entrar". */
  function remoteCard(r) {
    return `<article class="card compact remote" aria-label="${tr('account', r.label)}">
      <div class="head">
        ${avatar(r, '')}
        <div class="who">
          <div class="name"><span class="label">${esc(r.label)}</span>${r.locked ? `<span class="lock" title="${tr('pinProtected')}">${ICONS.lock}</span>` : ''}</div>
          ${whoLine(r, false)}
        </div>
        <div class="actions">
          <button class="btn secondary" data-action="loginRemote" data-id="${esc(r.id)}" aria-label="${tr('loginHereWith', r.label)}">${tr('loginHere')}</button>
          <button class="icon-btn" data-action="remoteActions" data-id="${esc(r.id)}" title="${tr('moreActions')}" aria-label="${tr('moreActionsFor', r.label)}">${ICONS.more}</button>
        </div>
      </div>
    </article>`;
  }

  function remoteSection() {
    const remote = model.remote || [];
    if (!remote.length) return '';
    return `<div class="section-title" title="${tr('remoteHint')}">${ICONS.cloud}<span class="section-label">${tr('remoteTitle')}</span><span>${remote.length}</span></div>
      <div class="stack">${remote.map(remoteCard).join('')}</div>`;
  }

  /**
   * A CSP do webview (sem 'unsafe-inline') descarta estilos inline no HTML: valores dinâmicos vão em
   * data-* e são aplicados aqui via CSSOM, que a CSP permite.
   */
  function applyDynamicStyles() {
    app.querySelectorAll('[data-pct]').forEach((el) => {
      /** @type {HTMLElement} */ (el).style.setProperty('--pct', `${Math.max(0, Math.min(100, Number(el.getAttribute('data-pct')) || 0))}%`);
    });
    app.querySelectorAll('[data-cap]').forEach((el) => {
      /** @type {HTMLElement} */ (el).style.setProperty('--cap', `${Math.max(0, Math.min(100, Number(el.getAttribute('data-cap')) || 0))}%`);
    });
    app.querySelectorAll('[data-hue]').forEach((el) => {
      /** @type {HTMLElement} */ (el).style.setProperty('--hue', String(Number(el.getAttribute('data-hue')) || 0));
    });
  }

  function render() {
    renderHtml();
    applyDynamicStyles();
  }

  function renderHtml() {
    if (!model) return;
    const now = Date.now();
    const { active, others } = model;
    if (!active && others.length === 0) {
      app.innerHTML = banner(model.banner) + (model.remote?.length ? `<div class="empty-remote">${tr('remoteEmpty')}</div>${remoteSection()}` : empty());
      return;
    }
    const loggedOut =
      model.banner?.kind === 'loggedOut'
        ? `<div class="banner" role="status">${ICONS.warning}<div class="text"><strong>${tr('loggedOutTitle')}</strong>${tr('loggedOutPick')}</div></div>`
        : '';
    const privacy = model.privateHistory
      ? `<div class="chip" title="${tr('privateOnHint')}">${ICONS.shield}<span>${tr('privateOn')}</span></div>`
      : '';
    app.innerHTML = `
      ${banner(model.banner)}${loggedOut}
      ${active ? `<div class="section-title first">${tr('inUse')}${privacy}</div>${activeCard(active, now)}` : ''}
      ${others.length ? `<div class="section-title">${active ? tr('otherAccounts') : tr('accounts')} <span>${others.length}</span></div><div class="stack">${others.map((a) => otherCard(a, now)).join('')}</div>` : ''}
      ${remoteSection()}
      <div class="mt-14"><button class="btn block secondary" data-action="add">${ICONS.plus}${tr('addAccount')}</button></div>
      <div class="hint">
        <button class="btn ghost" data-action="refresh">${ICONS.refresh} ${tr('refresh')}</button>
        <button class="btn ghost" data-action="closeSessions">${ICONS.stop} ${tr('closeSessions')}</button>
        <button class="btn ghost" data-action="settings">${ICONS.gear} ${tr('settings')}</button>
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
    S = e.data.strings || S;
    locale = e.data.locale || locale;
    busyId = undefined;
    render();
  });

  // Contagens regressivas andam sozinhas.
  setInterval(render, 30000);
  vscode.postMessage({ type: 'ready' });
})();
