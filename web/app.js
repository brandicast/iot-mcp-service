const state = {
  unlocked: false,
  homes: [],
  devices: [],
  alerts: [],
  scenes: [],
  routines: [],
  events: [],
  auditLogs: [],
  health: null,
  selectedHomeId: '',
  selectedRoom: '',
  searchQuery: '',
  selectedRoutineKind: '',
  routineSearchQuery: '',
  activeTab: 'overview',
  seriesHours: 24,
  pricePerKwh: 4.0,
  pendingAction: null,
  pendingCommands: new Set(),
  refreshInFlight: false
};

const els = {
  sseIndicator: document.getElementById('sseIndicator'),
  sseLabel: document.getElementById('sseLabel'),
  appVersion: document.getElementById('appVersion'),
  footerVersion: document.getElementById('footerVersion'),
  homeSelect: document.getElementById('homeSelect'),
  authBtn: document.getElementById('authBtn'),
  authIcon: document.getElementById('authIcon'),
  authText: document.getElementById('authText'),
  alertsBanner: document.getElementById('alertsBanner'),
  roomChips: document.getElementById('roomChips'),
  deviceSearch: document.getElementById('deviceSearch'),
  scenesBar: document.getElementById('scenesBar'),
  devicesGrid: document.getElementById('devicesGrid'),
  energyDeviceSelect: document.getElementById('energyDeviceSelect'),
  energyChart: document.getElementById('energyChart'),
  energyTableBody: document.getElementById('energyTableBody'),
  priceInput: document.getElementById('priceInput'),
  routineKindChips: document.getElementById('routineKindChips'),
  routineSearch: document.getElementById('routineSearch'),
  refreshRoutinesBtn: document.getElementById('refreshRoutinesBtn'),
  routinesGrid: document.getElementById('routinesGrid'),
  eventsTableBody: document.getElementById('eventsTableBody'),
  eventDeviceFilter: document.getElementById('eventDeviceFilter'),
  eventCapFilter: document.getElementById('eventCapFilter'),
  auditTableBody: document.getElementById('auditTableBody'),
  healthGrid: document.getElementById('healthGrid'),
  manageDevicesBody: document.getElementById('manageDevicesBody'),
  unlockModal: document.getElementById('unlockModal'),
  unlockForm: document.getElementById('unlockForm'),
  unlockPassword: document.getElementById('unlockPassword'),
  unlockError: document.getElementById('unlockError'),
  unlockCancelBtn: document.getElementById('unlockCancelBtn'),
  toast: document.getElementById('toast')
};

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(msg) {
  els.toast.textContent = msg;
  els.toast.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => els.toast.classList.add('hidden'), 3200);
}

function formatRelative(ts) {
  if (!ts) return '從未回報';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return `${diffSec}s 前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m 前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h 前`;
  return `${Math.floor(diffHr / 24)}d 前`;
}

function formatTime(ts) {
  if (!ts) return '-';
  return new Date(ts).toLocaleString('zh-TW', {
    timeZone: 'Asia/Taipei',
    hour12: false
  });
}

function formatMonthDay(ts) {
  if (!ts) return '-';
  return new Intl.DateTimeFormat('zh-TW', {
    timeZone: 'Asia/Taipei',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date(ts));
}

async function apiJson(url, options = {}) {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function updateAuthUi() {
  if (state.unlocked) {
    els.authIcon.textContent = '🔓';
    els.authText.textContent = '已解鎖控制 (點擊鎖定)';
  } else {
    els.authIcon.textContent = '🔒';
    els.authText.textContent = '唯讀模式 (解鎖控制)';
  }
}

async function ensureUnlockedOrPrompt(actionFn) {
  if (state.unlocked) {
    return actionFn();
  }
  state.pendingAction = actionFn;
  els.unlockError.classList.add('hidden');
  els.unlockPassword.value = '';
  els.unlockModal.classList.remove('hidden');
  els.unlockPassword.focus();
}

function applyVersionUi(version, buildInfo) {
  const label = version || '';
  if (els.appVersion) {
    els.appVersion.textContent = label;
    if (buildInfo?.builtAt) {
      els.appVersion.title = `系統版本 ${label} · 建置時間 ${formatTime(buildInfo.builtAt)}`;
    }
  }
  if (els.footerVersion) {
    els.footerVersion.textContent = label || '--';
  }
}

async function loadAppVersion() {
  try {
    const health = await apiJson('/api/health');
    applyVersionUi(health.version, health.buildInfo);
  } catch {
    // Keep UI resilient if initial health probe fails
  }
}

async function refreshAuthStatus() {
  const data = await apiJson('/api/auth/status');
  state.unlocked = Boolean(data.unlocked);
  updateAuthUi();
}

function isEditingManageInputs() {
  const active = document.activeElement;
  return Boolean(active && els.manageDevicesBody && els.manageDevicesBody.contains(active));
}

async function loadOverviewData(options = {}) {
  const homeQ = state.selectedHomeId ? `?home_id=${encodeURIComponent(state.selectedHomeId)}` : '';
  const [homesRes, devRes, alertsRes, scenesRes] = await Promise.all([
    apiJson('/api/homes'),
    apiJson(`/api/devices${homeQ}`),
    apiJson(`/api/alerts${homeQ}`),
    apiJson(`/api/scenes${homeQ}`).catch(() => ({ scenes: [] }))
  ]);

  state.homes = homesRes.homes || [];
  state.devices = devRes.devices || [];
  state.alerts = alertsRes.alerts || [];
  state.scenes = scenesRes.scenes || [];

  renderHomes();
  renderAlerts();
  renderRoomChips();
  renderScenes();
  renderDevicesGrid();
  if (!options.skipManageTable && !isEditingManageInputs()) {
    renderManageTable();
  }
  populateDeviceSelectors();
}

let debouncedRefreshTimer = null;
function scheduleActiveViewRefresh(delayMs = 600) {
  clearTimeout(debouncedRefreshTimer);
  debouncedRefreshTimer = setTimeout(() => {
    void refreshActiveView();
  }, delayMs);
}

async function refreshActiveView() {
  if (state.refreshInFlight) return;
  state.refreshInFlight = true;
  try {
    if (state.activeTab === 'overview') {
      await loadOverviewData({ skipManageTable: isEditingManageInputs() });
    } else if (state.activeTab === 'energy') {
      await Promise.all([
        loadOverviewData({ skipManageTable: true }),
        loadEnergyTab()
      ]);
    } else if (state.activeTab === 'routines') {
      await loadRoutinesTab();
    } else if (state.activeTab === 'events') {
      await loadEventsTab();
    } else if (state.activeTab === 'gateway') {
      await Promise.all([
        loadGatewayTab(),
        loadOverviewData({ skipManageTable: isEditingManageInputs() })
      ]);
    }
  } catch {
    // Silent background auto-refresh; keep UI responsive on transient errors
  } finally {
    state.refreshInFlight = false;
  }
}

function renderHomes() {
  const current = state.selectedHomeId;
  const opts = ['<option value="">全部場域</option>'];
  for (const h of state.homes) {
    const sel = h.homeId === current ? 'selected' : '';
    opts.push(`<option value="${escapeHtml(h.homeId)}" ${sel}>${escapeHtml(h.name)}</option>`);
  }
  els.homeSelect.innerHTML = opts.join('');
}

function renderAlerts() {
  const important = state.alerts.filter((a) => a.severity === 'critical' || a.severity === 'warning');
  if (important.length === 0) {
    els.alertsBanner.classList.add('hidden');
    return;
  }
  const top = important
    .slice(0, 3)
    .map((a) => `<strong>[${escapeHtml(a.deviceName)}]</strong> ${escapeHtml(a.message)}`)
    .join(' ｜ ');
  els.alertsBanner.innerHTML = `⚠️ 系統告警 (${important.length})：${top}`;
  els.alertsBanner.classList.remove('hidden');
}

function renderRoomChips() {
  const rooms = Array.from(
    new Set(state.devices.map((d) => d.room || '未分類'))
  );
  const chips = [
    `<button class="chip ${state.selectedRoom === '' ? 'active' : ''}" data-room="">全部 (${state.devices.length})</button>`
  ];
  for (const r of rooms) {
    const val = r === '未分類' ? '__unassigned__' : r;
    const active = state.selectedRoom === val ? 'active' : '';
    chips.push(`<button class="chip ${active}" data-room="${escapeHtml(val)}">${escapeHtml(r)}</button>`);
  }
  els.roomChips.innerHTML = chips.join('');
}

function renderScenes() {
  if (!state.scenes.length) {
    els.scenesBar.classList.add('hidden');
    return;
  }
  els.scenesBar.innerHTML = state.scenes
    .map(
      (s) =>
        `<button class="btn btn-sm btn-outline" data-scene="${escapeHtml(s.title)}" type="button">🎬 ${escapeHtml(s.title)}</button>`
    )
    .join('');
  els.scenesBar.classList.remove('hidden');
}

function renderAirQualityBadge(channel) {
  const val = channel.numericValue;
  if (val === null || val === undefined) return '';
  if (channel.unit === 'ppm') {
    const cls = val >= 1500 ? 'danger' : val >= 1000 ? 'warn' : 'ok';
    return `<span class="metric-pill"><span class="badge ${cls}">eCO2 ${val} ppm</span></span>`;
  }
  if (channel.unit === 'ppbv') {
    const cls = val >= 1000 ? 'danger' : val >= 300 ? 'warn' : 'ok';
    return `<span class="metric-pill"><span class="badge ${cls}">TVOC ${val} ppb</span></span>`;
  }
  return '';
}

function renderDevicesGrid() {
  const q = state.searchQuery.trim().toLowerCase();
  const filtered = state.devices.filter((d) => {
    if (state.selectedRoom === '__unassigned__' && d.room) return false;
    if (state.selectedRoom && state.selectedRoom !== '__unassigned__' && d.room !== state.selectedRoom) {
      return false;
    }
    if (!q) return true;
    return [d.alias, d.room, d.modelName, d.deviceId]
      .filter(Boolean)
      .some((f) => String(f).toLowerCase().includes(q));
  });

  if (filtered.length === 0) {
    els.devicesGrid.innerHTML = '<div class="card">目前沒有符合條件的裝置。</div>';
    return;
  }

  els.devicesGrid.innerHTML = filtered
    .map((d) => {
      const title = d.alias || d.modelName || d.deviceId;
      const roomLabel = d.room || '未分類';
      const isOffline = d.onlineStatus === 'offline';
      const powerBadge = isOffline
        ? '<span class="badge danger" title="插座已離線或未插電">⚡ 已離線</span>'
        : d.powerSource === 'ac'
          ? '<span class="badge ok">⚡ AC</span>'
          : d.powerSource === 'battery'
            ? `<span class="badge ${d.lowBattery ? 'danger' : ''}">🔋 ${d.batteryLevel ?? '?'}%</span>`
            : '<span class="badge">? 未知電源</span>';

      const switchChannels = d.channels.filter(
        (c) => c.capability === 'switch' || c.capability === 'dimmer'
      );

      const isStaleAc =
        d.powerSource === 'ac' && d.lastSeenAt && Date.now() - d.lastSeenAt > 86_400_000;

      const switchStatusHtml = switchChannels
        .map((ch) => {
          if (isOffline) {
            const wasOn =
              ch.capability === 'dimmer'
                ? (ch.numericValue ?? 0) > 0
                : (ch.basicValue ?? 0) > 0 || ch.stateText === 'on';
            return `<span class="status-pill is-offline"><span class="dot"></span>CH${escapeHtml(ch.channelId)} 已離線 / 未插電</span><span class="badge" title="斷電前最後已知開關狀態">斷電前: ${wasOn ? 'ON' : 'OFF'}</span>`;
          }
          if (ch.capability === 'dimmer') {
            const lvl = ch.numericValue ?? 0;
            const isOn = lvl > 0;
            return `<span class="status-pill ${isOn ? 'is-on' : 'is-off'}"><span class="dot"></span>CH${escapeHtml(ch.channelId)} ${isOn ? `已開啟 ${lvl}%` : '已關閉'}</span>`;
          }
          const isOn = (ch.basicValue ?? 0) > 0 || ch.stateText === 'on';
          return `<span class="status-pill ${isOn ? 'is-on' : 'is-off'}"><span class="dot"></span>CH${escapeHtml(ch.channelId)} ${isOn ? '已開啟 (ON)' : '已關閉 (OFF)'}</span>`;
        })
        .join('');

      const staleWarnHtml = !isOffline && isStaleAc
        ? '<span class="badge warn" title="裝置超過24小時未回報，狀態可能過期">⚠ 狀態待確認</span>'
        : '';

      const metricsHtml = d.channels
        .map((ch) => {
          if (ch.capability === 'air_quality') {
            const aq = renderAirQualityBadge(ch);
            if (aq) return aq;
          }
          if (ch.capability === 'switch') {
            const counter = d.energyCounters.find((c) => c.channelId === ch.channelId);
            const pills = [];
            if (!isOffline && ch.numericValue !== null && ch.unit === 'W') {
              pills.push(`<span class="metric-pill">功率 <strong>${ch.numericValue} W</strong></span>`);
            }
            if (counter) {
              pills.push(`<span class="metric-pill">累計 <strong>${counter.lifetimeKwh} kWh</strong></span>`);
            }
            return pills.join('');
          }
          return `<span class="metric-pill">${escapeHtml(ch.capability)}: <strong>${escapeHtml(ch.stateText || ch.numericValue || '-')}</strong></span>`;
        })
        .join('');

      const controlsHtml = switchChannels
        .map((ch) => {
          const isOn = (ch.basicValue ?? 0) > 0 || ch.stateText === 'on';
          const isPending = state.pendingCommands.has(`${d.deviceId}:${ch.channelId}`);
          const offlineHint = '裝置已離線，插上電源後可點擊 ↻ 立即重新偵測';
          if (ch.capability === 'dimmer') {
            const lvl = ch.numericValue ?? 0;
            return `<div class="switch-control-row">
              <span>CH${escapeHtml(ch.channelId)} 調光 ${lvl}%</span>
              <input type="range" min="0" max="100" value="${lvl}" ${isOffline ? `disabled title="${offlineHint}"` : ''} data-dimmer="${escapeHtml(d.deviceId)}" data-ch="${escapeHtml(ch.channelId)}" />
            </div>`;
          }
          return `<div class="switch-control-row">
            <label class="ios-switch ${isPending ? 'is-pending' : ''}" title="${isOffline ? offlineHint : (isOn ? '點擊關閉' : '點擊開啟')}">
              <input type="checkbox" ${isOn ? 'checked' : ''} ${isOffline ? 'disabled' : ''} data-ios-toggle="${escapeHtml(d.deviceId)}" data-ch="${escapeHtml(ch.channelId)}" aria-label="Toggle ${escapeHtml(title)} CH${escapeHtml(ch.channelId)}" />
              <span class="ios-slider"></span>
            </label>
            <button class="btn btn-xs ${isOn ? 'btn-on' : 'btn-outline'}" ${isOffline ? `disabled title="${offlineHint}"` : ''} data-cmd-switch="${escapeHtml(d.deviceId)}" data-ch="${escapeHtml(ch.channelId)}" data-state="on" type="button">開</button>
            <button class="btn btn-xs ${!isOn ? 'btn-off' : 'btn-outline'}" ${isOffline ? `disabled title="${offlineHint}"` : ''} data-cmd-switch="${escapeHtml(d.deviceId)}" data-ch="${escapeHtml(ch.channelId)}" data-state="off" type="button">關</button>
            ${isPending ? '<span class="device-meta">傳送中...</span>' : ''}
          </div>`;
        })
        .join('');

      const refreshBtn =
        d.powerSource !== 'battery'
          ? `<button class="btn btn-xs btn-outline" data-refresh="${escapeHtml(d.deviceId)}" type="button" title="主動查詢裝置最新狀態">↻</button>`
          : '<span class="device-meta">休眠裝置</span>';

      return `<article class="device-card${isOffline ? ' is-offline' : ''}">
        <div class="device-head">
          <div>
            <div class="device-title">${escapeHtml(title)}</div>
            <div class="device-meta">${escapeHtml(roomLabel)} · ${escapeHtml(d.modelName || d.productCode || '')}</div>
          </div>
          ${powerBadge}
        </div>
        ${switchStatusHtml || staleWarnHtml ? `<div class="status-row">${switchStatusHtml}${staleWarnHtml}</div>` : ''}
        <div class="metrics-list">${metricsHtml || (switchChannels.length ? '' : '<span class="device-meta">尚無通道資料</span>')}</div>
        <div class="device-actions">
          <div class="toolbar-inline">${controlsHtml || ''}${d.powerSource !== 'battery' ? refreshBtn : (controlsHtml ? '' : refreshBtn)}</div>
          <span class="device-meta">${formatRelative(d.lastSeenAt)}</span>
        </div>
      </article>`;
    })
    .join('');
}

function populateDeviceSelectors() {
  const devOpts = ['<option value="">全部裝置</option>'];
  for (const d of state.devices) {
    const label = d.alias || d.modelName || d.deviceId;
    devOpts.push(`<option value="${escapeHtml(d.deviceId)}">${escapeHtml(label)}</option>`);
  }
  els.eventDeviceFilter.innerHTML = devOpts.join('');

  const meterDevices = state.devices.filter(
    (d) =>
      d.energyCounters.length > 0 ||
      d.channels.some((c) => c.capability === 'power_meter' || c.capability === 'switch')
  );
  const currentEnergyId = els.energyDeviceSelect.value;
  const hasCurrent = meterDevices.some((d) => d.deviceId === currentEnergyId);
  const energyOpts = [
    `<option value="" ${!hasCurrent ? 'selected' : ''}>全部裝置（加總）</option>`
  ];
  for (const d of meterDevices) {
    const label = d.alias || d.modelName || d.deviceId;
    const sel = d.deviceId === currentEnergyId ? 'selected' : '';
    energyOpts.push(`<option value="${escapeHtml(d.deviceId)}" ${sel}>${escapeHtml(label)}</option>`);
  }
  els.energyDeviceSelect.innerHTML = energyOpts.join('');
}

async function loadEnergyTab() {
  const homeQ = state.selectedHomeId ? `&home_id=${encodeURIComponent(state.selectedHomeId)}` : '';
  const [today, week, month] = await Promise.all([
    apiJson(`/api/energy/summary?period=today${homeQ}`),
    apiJson(`/api/energy/summary?period=week${homeQ}`),
    apiJson(`/api/energy/summary?period=month${homeQ}`)
  ]);

  state.pricePerKwh = Number(els.priceInput.value || today.pricePerKwh || 4.0);

  document.getElementById('kpiLiveWatt').textContent = `${today.totalLiveWatt} W`;
  document.getElementById('kpiTodayLabel').textContent = `今日用電 (${formatMonthDay(today.fromMs)})`;
  document.getElementById('kpiTodayKwh').textContent = `${today.totalKwh} kWh`;
  document.getElementById('kpiTodayCost').textContent = `約 NT$ ${(today.totalKwh * state.pricePerKwh).toFixed(1)}`;
  document.getElementById('kpiWeekLabel').textContent = `本週用電 (${formatMonthDay(week.fromMs)} – ${formatMonthDay(week.toMs)})`;
  document.getElementById('kpiWeekKwh').textContent = `${week.totalKwh} kWh`;
  document.getElementById('kpiMonthLabel').textContent = `本月累計 (${formatMonthDay(month.fromMs)} – ${formatMonthDay(month.toMs)})`;
  document.getElementById('kpiMonthKwh').textContent = `${month.totalKwh} kWh`;
  document.getElementById('kpiMonthCost').textContent = `約 NT$ ${(month.totalKwh * state.pricePerKwh).toFixed(1)}`;

  const monthByKey = new Map(month.items.map((i) => [`${i.deviceId}:${i.channelId}`, i]));

  els.energyTableBody.innerHTML = today.items.length
    ? today.items
        .map((item) => {
          const m = monthByKey.get(`${item.deviceId}:${item.channelId}`);
          const resetBadge =
            item.resetCount > 0
              ? `<span class="badge warn" title="插座硬體累計度數曾歸零，系統已自動接續總度數">歸零 ${item.resetCount} 次</span>`
              : '<span class="badge">無</span>';
          const vc =
            item.latestVoltage !== null || item.latestCurrentMa !== null
              ? `${item.latestVoltage ?? '-'} V / ${item.latestCurrentMa ?? '-'} mA`
              : '-';
          const liveWattCell =
            item.onlineStatus === 'offline'
              ? '<span class="badge danger">已離線</span>'
              : `${item.latestWatt ?? '-'} W`;
          return `<tr>
            <td><strong>${escapeHtml(item.deviceName)}</strong><div class="device-meta">${escapeHtml(item.room || '未分類')} (CH${escapeHtml(item.channelId)})</div></td>
            <td>${liveWattCell}</td>
            <td>${vc}</td>
            <td>${item.periodKwh}</td>
            <td>${m ? m.periodKwh : 0}</td>
            <td><strong>${item.lifetimeKwh} kWh</strong></td>
            <td>${resetBadge}</td>
          </tr>`;
        })
        .join('')
    : '<tr><td colspan="7">尚無用電計量資料</td></tr>';

  await loadEnergySeries();
}

async function loadEnergySeries() {
  const deviceId = els.energyDeviceSelect.value;
  const params = new URLSearchParams({ hours: String(state.seriesHours) });
  if (deviceId) {
    params.set('device_id', deviceId);
  }
  if (state.selectedHomeId) {
    params.set('home_id', state.selectedHomeId);
  }
  const res = await apiJson(`/api/energy/series?${params.toString()}`);
  renderEnergyChart(res.series || [], !deviceId);
}

function renderEnergyChart(series, isAllDevices = false) {
  const svg = els.energyChart;
  if (!series.length) {
    svg.innerHTML = '<text x="400" y="110" text-anchor="middle" fill="#94a3b8" font-size="14">此區間尚無功率樣本</text>';
    return;
  }
  const watts = series.map((p) => p.watt ?? 0);
  const actualMaxW = Math.max(0, ...watts);
  const maxW = Math.max(10, actualMaxW);
  const minTs = series[0].sampledAt;
  const maxTs = Math.max(minTs + 1, series[series.length - 1].sampledAt);
  const w = 800;
  const h = 220;
  const pad = 20;

  const coords = series.map((p, idx) => {
    const x =
      series.length === 1
        ? w / 2
        : pad + ((p.sampledAt - minTs) / (maxTs - minTs)) * (w - pad * 2);
    const y = h - pad - ((p.watt ?? 0) / maxW) * (h - pad * 2);
    return { x: x.toFixed(1), y: y.toFixed(1), p, idx };
  });

  const polyline = coords.map((c) => `${c.x},${c.y}`).join(' ');
  const resets = coords
    .filter((c) => c.p.isResetDetected)
    .map((c) => `<circle cx="${c.x}" cy="${c.y}" r="5" fill="#9D8C56" stroke="#F2F6FB" stroke-width="1.2"><title>硬體計數歸零自動接續</title></circle>`)
    .join('');

  const areaPoints =
    coords.length > 1
      ? `${coords[0].x},${h - pad} ${polyline} ${coords[coords.length - 1].x},${h - pad}`
      : '';

  svg.innerHTML = `
    <defs>
      <linearGradient id="energyAreaGrad" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#B8D0ED" stop-opacity="0.28" />
        <stop offset="100%" stop-color="#1D3D5E" stop-opacity="0.02" />
      </linearGradient>
    </defs>
    <line x1="${pad}" y1="${h - pad}" x2="${w - pad}" y2="${h - pad}" stroke="#7B9098" stroke-opacity="0.4" />
    <text x="${pad}" y="16" fill="#7B9098" font-size="11">${isAllDevices ? '全部裝置加總 · ' : ''}峰值 ${actualMaxW.toFixed(1)} W (${series.length} 點)</text>
    ${areaPoints ? `<polygon fill="url(#energyAreaGrad)" points="${areaPoints}" />` : ''}
    <polyline fill="none" stroke="#B8D0ED" stroke-width="2.4" points="${polyline}" />
    ${resets}
  `;
}

async function loadRoutinesTab() {
  const params = new URLSearchParams();
  if (state.selectedHomeId) params.set('home_id', state.selectedHomeId);
  const qs = params.toString();
  const res = await apiJson(`/api/routines${qs ? `?${qs}` : ''}`);
  state.routines = res.routines || [];
  renderRoutineKindChips();
  renderRoutinesGrid();
}

function renderRoutineKindChips() {
  const total = state.routines.length;
  const countByKind = {
    schedule: state.routines.filter((r) => r.kind === 'schedule').length,
    macro: state.routines.filter((r) => r.kind === 'macro').length,
    scene: state.routines.filter((r) => r.kind === 'scene').length
  };
  const items = [
    { kind: '', label: `全部 (${total})` },
    { kind: 'schedule', label: `排程 (${countByKind.schedule})` },
    { kind: 'macro', label: `自動化 (${countByKind.macro})` },
    { kind: 'scene', label: `情境 (${countByKind.scene})` }
  ];
  els.routineKindChips.innerHTML = items
    .map(
      (item) =>
        `<button class="chip ${state.selectedRoutineKind === item.kind ? 'active' : ''}" data-routine-kind="${escapeHtml(item.kind)}">${escapeHtml(item.label)}</button>`
    )
    .join('');
}

function renderRoutinesGrid() {
  const q = state.routineSearchQuery.trim().toLowerCase();
  const filtered = state.routines.filter((r) => {
    if (state.selectedRoutineKind && r.kind !== state.selectedRoutineKind) return false;
    if (!q) return true;
    const haystacks = [
      r.title,
      r.summary,
      r.linkedSceneTitle,
      r.linkedMacroTitle,
      ...(r.actions || []).flatMap((a) => [a.deviceAlias, a.deviceRoom, a.targetUid !== null ? `uid ${a.targetUid}` : '']),
      ...(r.triggers || []).flatMap((t) => [t.deviceAlias, t.deviceRoom])
    ];
    return haystacks.some((h) => h && String(h).toLowerCase().includes(q));
  });

  if (filtered.length === 0) {
    els.routinesGrid.innerHTML = '<div class="card">目前沒有符合條件的排程、自動化規則或情境。</div>';
    return;
  }

  const kindLabelMap = {
    schedule: '排程 Schedule',
    macro: '自動化 Macro',
    scene: '情境 Scene'
  };

  els.routinesGrid.innerHTML = filtered
    .map((r) => {
      const kindLabel = kindLabelMap[r.kind] || r.kind;
      const statusBadge =
        r.kind === 'scene'
          ? '<span class="badge">手動觸發</span>'
          : r.enabled
            ? '<span class="badge ok">啟用中</span>'
            : '<span class="badge">已停用</span>';

      const scheduleHtml = r.schedule
        ? `<div class="routine-section">
            <div class="routine-section-title">執行時間</div>
            <div class="routine-time">${escapeHtml(r.schedule.endTime ? `${r.schedule.startTime} – ${r.schedule.endTime}` : r.schedule.startTime)}</div>
            <div class="device-meta">${escapeHtml(r.schedule.weekdaysLabel)}</div>
          </div>`
        : '';

      const triggersHtml =
        r.triggers && r.triggers.length
          ? `<div class="routine-section">
              <div class="routine-section-title">觸發條件${r.triggerMode ? ` (${escapeHtml(r.triggerMode.toUpperCase())})` : ''}</div>
              <div class="routine-action-list">
                ${r.triggers
                  .map((t) => {
                    const targetName = t.deviceAlias || (t.targetUid !== null ? `UID ${t.targetUid}` : '裝置');
                    const roomText = t.deviceRoom ? ` · ${escapeHtml(t.deviceRoom)}` : '';
                    const cond = `${t.operator || ''}${t.threshold !== null ? ` ${t.threshold}` : ''}`.trim();
                    const dur = t.durationSec > 0 ? ` · 延遲 ${t.durationSec}s` : '';
                    return `<div class="routine-action-item">
                      <div><strong>${escapeHtml(targetName)}</strong><span class="device-meta">${roomText}</span></div>
                      <span class="badge">${escapeHtml(cond || '觸發')}${escapeHtml(dur)}</span>
                    </div>`;
                  })
                  .join('')}
              </div>
            </div>`
          : '';

      const actionsList = r.actions || [];
      const actionsHtml = actionsList.length
        ? `<div class="routine-section">
            <div class="routine-section-title">執行動作</div>
            <div class="routine-action-list">
              ${actionsList
                .map((a) => {
                  const targetName = a.deviceAlias || (a.targetUid !== null ? `UID ${a.targetUid}` : '裝置');
                  const roomText = a.deviceRoom ? ` · ${escapeHtml(a.deviceRoom)}` : '';
                  const isOn = a.actionText === 'on';
                  const isOff = a.actionText === 'off';
                  const actionPill = isOn
                    ? '<span class="status-pill is-on"><span class="dot"></span>開啟 (ON)</span>'
                    : isOff
                      ? '<span class="status-pill is-off"><span class="dot"></span>關閉 (OFF)</span>'
                      : `<span class="badge">${escapeHtml(a.actionText)}</span>`;
                  return `<div class="routine-action-item">
                    <div>
                      <strong>${escapeHtml(targetName)}</strong>
                      <div class="device-meta">CH${escapeHtml(a.channelId)}${roomText}</div>
                    </div>
                    ${actionPill}
                  </div>`;
                })
                .join('')}
            </div>
          </div>`
        : r.linkedMacroTitle
          ? `<div class="routine-section"><div class="routine-section-title">關聯自動化</div><div class="device-meta">${escapeHtml(r.linkedMacroTitle)}</div></div>`
          : r.linkedSceneTitle
            ? `<div class="routine-section"><div class="routine-section-title">關聯情境</div><div class="device-meta">${escapeHtml(r.linkedSceneTitle)}</div></div>`
            : '';

      const footerHtml =
        r.kind === 'scene'
          ? `<div class="device-actions">
              <span class="device-meta">${escapeHtml(r.provider)}</span>
              <button class="btn btn-sm btn-primary" data-scene-run="${escapeHtml(r.title)}" type="button">🎬 執行情境</button>
            </div>`
          : `<div class="device-actions">
              <span class="device-meta">${escapeHtml(r.provider)}${r.aid !== null ? ` · ID ${escapeHtml(String(r.aid))}` : ''}</span>
              <span class="device-meta">唯讀檢視</span>
            </div>`;

      return `<article class="routine-card ${r.enabled === false ? 'is-disabled' : ''}">
        <div class="device-head">
          <div>
            <div class="device-title">${escapeHtml(r.title)}</div>
            <div class="device-meta">${escapeHtml(kindLabel)}</div>
          </div>
          ${statusBadge}
        </div>
        ${scheduleHtml}
        ${triggersHtml}
        ${actionsHtml}
        ${footerHtml}
      </article>`;
    })
    .join('');
}

async function loadEventsTab() {
  const params = new URLSearchParams({ limit: '100' });
  if (state.selectedHomeId) params.set('home_id', state.selectedHomeId);
  if (els.eventDeviceFilter.value) params.set('device_id', els.eventDeviceFilter.value);
  if (els.eventCapFilter.value) params.set('capability', els.eventCapFilter.value);

  const [evRes, auditRes] = await Promise.all([
    apiJson(`/api/events?${params.toString()}`),
    apiJson('/api/audit?limit=100')
  ]);
  state.events = evRes.events || [];
  state.auditLogs = auditRes.auditLogs || [];
  renderEventsTable();
  renderAuditTable();
}

function renderEventsTable() {
  els.eventsTableBody.innerHTML = state.events.length
    ? state.events
        .map(
          (e) => `<tr>
          <td>${escapeHtml(formatTime(e.occurredAt))}</td>
          <td>${escapeHtml(e.deviceAlias || e.deviceId)}<div class="device-meta">${escapeHtml(e.deviceRoom || '')}</div></td>
          <td><code>${escapeHtml(e.eventCode)}</code></td>
          <td><span class="badge">${escapeHtml(e.capability)}</span></td>
          <td>${escapeHtml(e.summary)}</td>
        </tr>`
        )
        .join('')
    : '<tr><td colspan="5">尚無事件紀錄</td></tr>';
}

function renderAuditTable() {
  els.auditTableBody.innerHTML = state.auditLogs.length
    ? state.auditLogs
        .map((a) => {
          const badgeCls =
            a.resultStatus === 'ok'
              ? 'ok'
              : a.resultStatus === 'queued'
                ? 'warn'
                : 'danger';
          return `<tr>
            <td>${escapeHtml(formatTime(a.createdAt))}</td>
            <td>${escapeHtml(a.actorType)} / <strong>${escapeHtml(a.actorName)}</strong></td>
            <td>${escapeHtml(a.deviceId || '-')}</td>
            <td><code>${escapeHtml(a.command)}</code></td>
            <td><span class="badge ${badgeCls}">${escapeHtml(a.resultStatus)}</span></td>
            <td>${escapeHtml(a.errorMessage || (a.respCode ? `Code ${a.respCode}` : 'OK'))}</td>
          </tr>`;
        })
        .join('')
    : '<tr><td colspan="6">尚無控制稽核紀錄</td></tr>';
}

async function loadGatewayTab() {
  state.health = await apiJson('/api/health');
  applyVersionUi(state.health.version, state.health.buildInfo);
  const providers = state.health.providers || [];
  els.healthGrid.innerHTML = providers.length
    ? providers
        .map((p) => {
          const tcp = p.details?.tcp || {};
          const q = p.details?.commandQueue || {};
          const chA = p.details?.channelA || {};
          const chB = p.details?.channelB || {};
          const badgeCls = p.status === 'healthy' ? 'ok' : p.status === 'degraded' ? 'warn' : 'danger';

          const chAConnected = Number(chA.connectedClients ?? tcp.connectedClients ?? 0);
          const chAListening = Boolean(chA.listening ?? tcp.listening);
          const chABadgeCls = !chAListening ? 'danger' : chAConnected > 0 ? 'ok' : 'warn';
          const chABadgeText = !chAListening
            ? '離線'
            : chAConnected > 0
              ? `已連線 (${chAConnected})`
              : '監聽中・等待推送';
          const secLabel =
            chA.gatewaySocketSec === '0'
              ? '明文 TCP'
              : chA.gatewaySocketSec
                ? `加密 (${chA.gatewaySocketSec})`
                : '-';
          const targetStr = chA.gatewaySocketTarget
            ? `${escapeHtml(chA.gatewaySocketTarget)} (${escapeHtml(secLabel)})`
            : '未讀取';

          const chBOk = chB.status ? chB.status === 'ok' : !p.lastError;
          const chBBadgeCls = chBOk ? 'ok' : 'danger';
          const chBBadgeText = chBOk ? '連線正常' : '連線異常';
          const syncIntervalMin =
            typeof chB.syncIntervalMs === 'number' && chB.syncIntervalMs > 0
              ? `每 ${Math.round(chB.syncIntervalMs / 60_000)} 分鐘`
              : '已停用';

          return `<div class="health-item health-item-wide">
            <div class="device-head">
              <div>
                <strong>Provider: ${escapeHtml(p.provider)} (${escapeHtml(p.homeId)})</strong>
                <div class="device-meta">${escapeHtml(p.details?.gatewayName || 'Gateway')} · ${escapeHtml(p.details?.gatewayModel || '-')} (${escapeHtml(p.details?.gatewayFw || '-')}) · Uptime: ${escapeHtml(p.details?.gatewayUptime || '-')} · Mem: ${escapeHtml(p.details?.gatewayMemusage || '-')}</div>
              </div>
              <span class="badge ${badgeCls}">${escapeHtml(p.status)}</span>
            </div>

            <div class="channel-grid">
              <div class="channel-box">
                <div class="channel-head">
                  <strong>Channel A · TCP 即時推播</strong>
                  <span class="badge ${chABadgeCls}">${escapeHtml(chABadgeText)}</span>
                </div>
                <div class="channel-meta">方向：Gateway 主動推送 → 本服務被動接收</div>
                <div class="channel-meta">本機監聽：<code>${escapeHtml(chA.listenHost || tcp.host || '0.0.0.0')}:${escapeHtml(String(chA.listenPort ?? tcp.port ?? 9613))}</code></div>
                <div class="channel-meta">Gateway 推播目標：<code>${targetStr}</code></div>
                <div class="channel-meta">已收封包：<strong>${chA.packetsReceived ?? tcp.packetsReceived ?? 0}</strong>（解碼 ${chA.eventsDecoded ?? tcp.eventsDecoded ?? 0} 筆事件）</div>
                <div class="channel-meta">最後封包：${formatTime(chA.lastPacketAt ?? tcp.lastPacketAt)}（${formatRelative(chA.lastPacketAt ?? tcp.lastPacketAt)}）${(chA.lastRemoteIp ?? tcp.lastRemoteIp) ? ` · 來源 ${escapeHtml(chA.lastRemoteIp ?? tcp.lastRemoteIp)}` : ''}</div>
              </div>

              <div class="channel-box">
                <div class="channel-head">
                  <strong>Channel B · HTTP CGI 主動通道</strong>
                  <span class="badge ${chBBadgeCls}">${escapeHtml(chBBadgeText)}</span>
                </div>
                <div class="channel-meta">方向：本服務主動同步／控制 → Gateway</div>
                <div class="channel-meta">Gateway 位址：<code>${escapeHtml(chB.gatewayHost || p.details?.gatewayHost || '-')}:${escapeHtml(String(chB.gatewayPort ?? 80))}</code></div>
                <div class="channel-meta">上次完整同步：${formatTime(chB.lastSyncAt ?? p.lastSyncAt)}</div>
                <div class="channel-meta">上次補抓／健檢：${formatTime(chB.lastCheckAt)}（排程：${escapeHtml(syncIntervalMin)}）</div>
                <div class="channel-meta">RF 指令佇列：${(chB.commandQueue?.inFlight ?? q.inFlight) ? '執行中' : '閒置'} · 等待中 <strong>${chB.commandQueue?.pending ?? q.pending ?? 0}</strong> 筆</div>
              </div>
            </div>

            ${p.lastError ? `<div class="form-error">${escapeHtml(p.lastError)}</div>` : ''}
          </div>`;
        })
        .join('')
    : '<div class="health-item">無已註冊 Provider</div>';
}

function renderManageTable() {
  els.manageDevicesBody.innerHTML = state.devices
    .map(
      (d) => `<tr data-manage-id="${escapeHtml(d.deviceId)}">
        <td><code>${escapeHtml(d.deviceId)}</code></td>
        <td>${escapeHtml(d.modelName || d.productCode || '-')}<div class="device-meta">${escapeHtml(d.powerSource)}</div></td>
        <td><input class="input-inline" data-field="alias" value="${escapeHtml(d.alias || '')}" placeholder="輸入別名" /></td>
        <td><input class="input-inline" data-field="room" value="${escapeHtml(d.room || '')}" placeholder="輸入房間" /></td>
        <td><button class="btn btn-sm btn-primary" data-save-meta="${escapeHtml(d.deviceId)}" type="button">儲存</button></td>
      </tr>`
    )
    .join('');
}

function connectSse() {
  let hasConnectedOnce = false;
  const es = new EventSource('/api/events/stream');
  es.addEventListener('connected', () => {
    els.sseIndicator.className = 'brand-dot online';
    els.sseLabel.textContent = '即時連線 (自動同步)';
    if (hasConnectedOnce) {
      void refreshActiveView();
    }
    hasConnectedOnce = true;
  });
  es.addEventListener('device_update', (ev) => {
    try {
      const { device } = JSON.parse(ev.data);
      if (!device) return;
      upsertDeviceInState(device);
      if (state.activeTab === 'energy' || state.activeTab === 'gateway') {
        scheduleActiveViewRefresh(600);
      }
    } catch {
      // Ignore malformed SSE payload
    }
  });
  es.addEventListener('event', (ev) => {
    try {
      const { event } = JSON.parse(ev.data);
      if (!event) return;
      state.events.unshift(event);
      if (state.events.length > 200) state.events.length = 200;
      renderEventsTable();
      scheduleActiveViewRefresh(600);
    } catch {
      // Ignore malformed SSE payload
    }
  });
  es.onerror = () => {
    els.sseIndicator.className = 'brand-dot offline';
    els.sseLabel.textContent = 'SSE 重連中...';
  };
}

// Event listeners
document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    const tab = btn.dataset.tab;
    state.activeTab = tab;
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === btn));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${tab}`));
    if (tab === 'overview') void loadOverviewData();
    if (tab === 'energy') void loadEnergyTab();
    if (tab === 'routines') void loadRoutinesTab();
    if (tab === 'events') void loadEventsTab();
    if (tab === 'gateway') void loadGatewayTab();
  });
});

document.querySelectorAll('[data-subtab]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const target = btn.dataset.subtab;
    document.querySelectorAll('[data-subtab]').forEach((b) => b.classList.toggle('active', b === btn));
    document.getElementById('subtab-stream').classList.toggle('hidden', target !== 'stream');
    document.getElementById('subtab-audit').classList.toggle('hidden', target !== 'audit');
  });
});

els.homeSelect.addEventListener('change', () => {
  state.selectedHomeId = els.homeSelect.value;
  void refreshActiveView();
});

els.deviceSearch.addEventListener('input', () => {
  state.searchQuery = els.deviceSearch.value;
  renderDevicesGrid();
});

els.roomChips.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-room]');
  if (!btn) return;
  state.selectedRoom = btn.dataset.room || '';
  renderRoomChips();
  renderDevicesGrid();
});

function upsertDeviceInState(updatedDevice) {
  if (!updatedDevice) return;
  const idx = state.devices.findIndex((d) => d.deviceId === updatedDevice.deviceId);
  if (idx >= 0) state.devices[idx] = updatedDevice;
  else state.devices.push(updatedDevice);
  renderRoomChips();
  renderDevicesGrid();
  if (!isEditingManageInputs()) {
    renderManageTable();
  }
  populateDeviceSelectors();
}

async function sendSwitchCommand(deviceId, channelId, nextState) {
  const key = `${deviceId}:${channelId}`;
  state.pendingCommands.add(key);
  renderDevicesGrid();
  try {
    const res = await apiJson(`/api/devices/${encodeURIComponent(deviceId)}/command`, {
      method: 'POST',
      body: JSON.stringify({ action: 'switch', state: nextState, channelId })
    });
    if (res.device) {
      upsertDeviceInState(res.device);
    } else {
      await loadOverviewData();
    }
    showToast(`已送出開關 ${nextState.toUpperCase()} 指令`);
    scheduleActiveViewRefresh(1500);
  } finally {
    state.pendingCommands.delete(key);
    renderDevicesGrid();
  }
}

els.devicesGrid.addEventListener('click', (e) => {
  const switchBtn = e.target.closest('[data-cmd-switch]');
  if (switchBtn) {
    const deviceId = switchBtn.dataset.cmdSwitch;
    const channelId = switchBtn.dataset.ch;
    const nextState = switchBtn.dataset.state;
    void ensureUnlockedOrPrompt(() => sendSwitchCommand(deviceId, channelId, nextState)).catch((err) => {
      showToast(err.message);
      renderDevicesGrid();
    });
    return;
  }

  const refreshBtn = e.target.closest('[data-refresh]');
  if (refreshBtn) {
    const deviceId = refreshBtn.dataset.refresh;
    void ensureUnlockedOrPrompt(async () => {
      const res = await apiJson(`/api/devices/${encodeURIComponent(deviceId)}/command`, {
        method: 'POST',
        body: JSON.stringify({ action: 'refresh' })
      });
      if (res.device) upsertDeviceInState(res.device);
      else await loadOverviewData();
      showToast('已更新裝置狀態');
    }).catch((err) => showToast(err.message));
  }
});

els.devicesGrid.addEventListener('change', (e) => {
  const iosCheckbox = e.target.closest('[data-ios-toggle]');
  if (iosCheckbox) {
    const deviceId = iosCheckbox.dataset.iosToggle;
    const channelId = iosCheckbox.dataset.ch;
    const nextState = iosCheckbox.checked ? 'on' : 'off';
    void ensureUnlockedOrPrompt(() => sendSwitchCommand(deviceId, channelId, nextState)).catch((err) => {
      showToast(err.message);
      renderDevicesGrid();
    });
    return;
  }

  const slider = e.target.closest('[data-dimmer]');
  if (!slider) return;
  const deviceId = slider.dataset.dimmer;
  const channelId = slider.dataset.ch;
  const level = Number(slider.value);
  void ensureUnlockedOrPrompt(async () => {
    const res = await apiJson(`/api/devices/${encodeURIComponent(deviceId)}/command`, {
      method: 'POST',
      body: JSON.stringify({ action: 'dimmer', level, channelId })
    });
    if (res.device) upsertDeviceInState(res.device);
    showToast(`已調整亮度為 ${level}%`);
  }).catch((err) => {
    showToast(err.message);
    renderDevicesGrid();
  });
});

els.scenesBar.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-scene]');
  if (!btn) return;
  const sceneTitle = btn.dataset.scene;
  void ensureUnlockedOrPrompt(async () => {
    await apiJson('/api/scenes/trigger', {
      method: 'POST',
      body: JSON.stringify({ homeId: state.selectedHomeId || undefined, sceneTitle })
    });
    showToast(`已執行情境「${sceneTitle}」`);
  }).catch((err) => showToast(err.message));
});

els.routineKindChips.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-routine-kind]');
  if (!btn) return;
  state.selectedRoutineKind = btn.dataset.routineKind || '';
  renderRoutineKindChips();
  renderRoutinesGrid();
});

els.routineSearch.addEventListener('input', () => {
  state.routineSearchQuery = els.routineSearch.value;
  renderRoutinesGrid();
});

els.refreshRoutinesBtn.addEventListener('click', () => void loadRoutinesTab());

els.routinesGrid.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-scene-run]');
  if (!btn) return;
  const sceneTitle = btn.dataset.sceneRun;
  void ensureUnlockedOrPrompt(async () => {
    await apiJson('/api/scenes/trigger', {
      method: 'POST',
      body: JSON.stringify({ homeId: state.selectedHomeId || undefined, sceneTitle })
    });
    showToast(`已執行情境「${sceneTitle}」`);
  }).catch((err) => showToast(err.message));
});

els.manageDevicesBody.addEventListener('click', (e) => {
  const saveBtn = e.target.closest('[data-save-meta]');
  if (!saveBtn) return;
  const deviceId = saveBtn.dataset.saveMeta;
  const row = saveBtn.closest('tr');
  const alias = row.querySelector('[data-field="alias"]').value.trim() || null;
  const room = row.querySelector('[data-field="room"]').value.trim() || null;

  void ensureUnlockedOrPrompt(async () => {
    await apiJson(`/api/devices/${encodeURIComponent(deviceId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ alias, room })
    });
    showToast('已儲存裝置設定');
    await loadOverviewData();
  }).catch((err) => showToast(err.message));
});

document.getElementById('syncBtn').addEventListener('click', () => {
  void ensureUnlockedOrPrompt(async () => {
    const res = await apiJson('/api/providers/philio/sync', { method: 'POST', body: '{}' });
    showToast(`同步完成：${res.syncedCount} 個裝置`);
    await Promise.all([loadOverviewData(), loadGatewayTab()]);
  }).catch((err) => showToast(err.message));
});

document.getElementById('seriesRangeGroup').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-hours]');
  if (!btn) return;
  state.seriesHours = Number(btn.dataset.hours);
  document.querySelectorAll('#seriesRangeGroup .btn').forEach((b) => b.classList.toggle('active', b === btn));
  void loadEnergySeries();
});

els.energyDeviceSelect.addEventListener('change', () => void loadEnergySeries());
els.priceInput.addEventListener('change', () => void loadEnergyTab());
els.eventDeviceFilter.addEventListener('change', () => void loadEventsTab());
els.eventCapFilter.addEventListener('change', () => void loadEventsTab());
document.getElementById('refreshEventsBtn').addEventListener('click', () => void loadEventsTab());
document.getElementById('refreshAuditBtn').addEventListener('click', () => void loadEventsTab());

els.authBtn.addEventListener('click', async () => {
  if (state.unlocked) {
    await apiJson('/api/auth/lock', { method: 'POST', body: '{}' });
    state.unlocked = false;
    updateAuthUi();
    showToast('已切換回唯讀鎖定模式');
  } else {
    void ensureUnlockedOrPrompt(() => showToast('控制權限已解鎖'));
  }
});

els.unlockCancelBtn.addEventListener('click', () => {
  state.pendingAction = null;
  els.unlockModal.classList.add('hidden');
  renderDevicesGrid();
});

els.unlockForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  els.unlockError.classList.add('hidden');
  try {
    await apiJson('/api/auth/unlock', {
      method: 'POST',
      body: JSON.stringify({ password: els.unlockPassword.value })
    });
    state.unlocked = true;
    updateAuthUi();
    els.unlockModal.classList.add('hidden');
    showToast('控制權限已解鎖');
    const pending = state.pendingAction;
    state.pendingAction = null;
    if (pending) await pending();
  } catch (err) {
    els.unlockError.textContent = err.message || '密碼錯誤';
    els.unlockError.classList.remove('hidden');
  }
});

async function init() {
  await Promise.all([refreshAuthStatus(), loadOverviewData(), loadAppVersion()]);
  connectSse();

  // Auto-refresh active view every 15s while tab is visible (no manual browser refresh needed)
  setInterval(() => {
    if (!document.hidden) {
      void refreshActiveView();
    }
  }, 15_000);

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      void refreshActiveView();
    }
  });
}

init().catch((err) => {
  showToast(`初始化失敗: ${err.message}`);
});
