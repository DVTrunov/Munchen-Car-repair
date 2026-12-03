/**
 * appointments.js — Календарь записей клиентов.
 *
 * Вид «День»: колонки по мастерам. Вид «Неделя»: колонки по дням.
 * Клик по пустому времени — новая запись, клик по записи — карточка записи.
 * «Клиент приехал» создаёт по записи заказ-наряд.
 * Часы работы и шаг сетки — в «Настройки → Календарь записей».
 */

const APPT_STATUSES = [
  { value: 'booked',    label: 'Записан',     icon: '🕓' },
  { value: 'confirmed', label: 'Подтвердил',  icon: '✅' },
  { value: 'arrived',   label: 'Приехал',     icon: '🚗' },
  { value: 'no_show',   label: 'Не приехал',  icon: '⚠️' },
  { value: 'cancelled', label: 'Отменена',    icon: '✕' },
];
const APPT_DURATIONS = [30, 60, 90, 120, 180, 240, 360, 480];
const WEEKDAYS_SHORT = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
const APPT_SLOT_PX = 44;  // высота одного шага сетки

const Appt = {
  schedule: null,
  employees: [],
  items: [],
  view: 'day',
  date: null,      // 'YYYY-MM-DD' — выбранный день (для недели — любой день недели)
  master: '',      // фильтр по мастеру в виде «Неделя»
};

// ─── Даты (всё в местном времени, без часовых поясов) ─────────────────────────

function _apptPad(n) { return String(n).padStart(2, '0'); }
function _apptIso(d) { return `${d.getFullYear()}-${_apptPad(d.getMonth() + 1)}-${_apptPad(d.getDate())}`; }
function _apptParse(iso) { const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d); }
function _apptAddDays(iso, n) { const d = _apptParse(iso); d.setDate(d.getDate() + n); return _apptIso(d); }
function _apptWeekday(iso) { return (_apptParse(iso).getDay() + 6) % 7 + 1; }  // 1 = пн … 7 = вс
function _apptWeekStart(iso) { return _apptAddDays(iso, 1 - _apptWeekday(iso)); }
function _apptMin(hhmm) { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; }
function _apptHHMM(min) { return `${_apptPad(Math.floor(min / 60))}:${_apptPad(min % 60)}`; }
function _apptDayOf(a) { return a.start_at.slice(0, 10); }
/** Окончание записи 'YYYY-MM-DDTHH:MM' (для старых записей — начало + длительность) */
function _apptEnd(a) {
  if (a.end_at) return a.end_at.slice(0, 16);
  const d = _apptParse(_apptDayOf(a));
  d.setMinutes(_apptStartMin(a) + a.duration_min);
  return `${_apptIso(d)}T${_apptPad(d.getHours())}:${_apptPad(d.getMinutes())}`;
}
function _apptIsMulti(a) { return _apptEnd(a).slice(0, 10) > _apptDayOf(a); }
function _apptDaysBetween(a, b) { return Math.round((_apptParse(b) - _apptParse(a)) / 86400000); }
/** Кусок записи на конкретный день: минуты начала/конца в этом дне или null */
function _apptSeg(a, day) {
  const startDay = _apptDayOf(a), end = _apptEnd(a), endDay = end.slice(0, 10);
  const endMin = _apptMin(end.slice(11, 16));
  if (day < startDay || day > endDay || (day === endDay && day !== startDay && endMin === 0)) return null;
  const s = Appt.schedule;
  // Выходные внутри многодневной работы не показываем и не считаем
  const counts = d => d === startDay || d === endDay || s.days.includes(_apptWeekday(d));
  if (!counts(day)) return null;
  let st = day === startDay ? _apptStartMin(a) : _apptMin(s.start);
  let en = day === endDay ? endMin : (day === startDay ? Math.max(_apptMin(s.end), st + s.step) : _apptMin(s.end));
  if (en <= st) en = st + s.step;
  let total = 0, dayNo = 0;
  for (let d = startDay; d <= endDay; d = _apptAddDays(d, 1)) {
    if (!counts(d) || (d === endDay && d !== startDay && endMin === 0)) continue;
    total++;
    if (d <= day) dayNo++;
  }
  return { a, st, en, dayNo, total };
}
/** «3 дек, 10:00 — 5 дек, 19:00» или «10:00–12:00» */
function _apptPeriod(a) {
  const end = _apptEnd(a);
  if (!_apptIsMulti(a)) return `${a.start_at.slice(11, 16)}–${end.slice(11, 16)}`;
  const d = iso => _apptDateLabel(iso, { day: 'numeric', month: 'short' });
  return `${d(_apptDayOf(a))}, ${a.start_at.slice(11, 16)} — ${d(end.slice(0, 10))}, ${end.slice(11, 16)}`;
}
function _apptStartMin(a) { return _apptMin(a.start_at.slice(11, 16)); }
function _apptDurLabel(min) {
  const h = Math.floor(min / 60), m = min % 60;
  return [h ? `${h} ч` : '', m ? `${m} мин` : ''].filter(Boolean).join(' ');
}
function _apptDateLabel(iso, opts) {
  return _apptParse(iso).toLocaleDateString('ru-RU', opts);
}

function _apptMechanics() {
  // В колонках — все сотрудники, кроме владельца и менеджера (их можно выбрать в записи вручную)
  return Appt.employees.filter(e => !['owner', 'manager'].includes(e.role));
}

// ─── Страница ────────────────────────────────────────────────────────────────

async function renderAppointments() {
  const params = new URLSearchParams(window.location.hash.split('?')[1] || '');
  const today = _apptIso(new Date());
  Appt.date = /^\d{4}-\d{2}-\d{2}$/.test(params.get('date') || '') ? params.get('date') : today;
  Appt.view = params.get('view') === 'week' ? 'week' : 'day';
  Appt.master = params.get('master') || '';
  const scoped = Permissions.isOrderScoped();

  App.setContent(`
    <div class="page-header">
      <div>
        <h1 class="page-title">Записи</h1>
        <p class="page-subtitle">${scoped ? 'Ваши записи клиентов' : 'Календарь записей клиентов по мастерам'}</p>
      </div>
      ${scoped ? '' : `
      <button class="btn btn-primary" onclick="openAppointmentModal()">
        <svg viewBox="0 0 20 20" fill="currentColor"><path fill-rule="evenodd" d="M10 5a1 1 0 011 1v3h3a1 1 0 110 2h-3v3a1 1 0 11-2 0v-3H6a1 1 0 110-2h3V6a1 1 0 011-1z" clip-rule="evenodd"/></svg>
        Новая запись
      </button>`}
    </div>
    <div class="page-body">
      <div class="appt-toolbar">
        <div class="flex gap-2" style="align-items:center">
          <button class="btn btn-secondary btn-icon" onclick="apptShift(-1)" title="Назад">‹</button>
          <button class="btn btn-secondary btn-sm" onclick="apptToday()">Сегодня</button>
          <button class="btn btn-secondary btn-icon" onclick="apptShift(1)" title="Вперёд">›</button>
          <input type="date" class="form-control appt-date-input" id="appt-date" value="${Appt.date}"
            onchange="if (this.value) { Appt.date = this.value; apptReload(); }" />
        </div>
        <div class="appt-period" id="appt-period"></div>
        <div class="flex gap-2 appt-toolbar-right">
          <select class="form-control appt-master-filter ${Appt.view === 'week' && !scoped ? '' : 'hidden'}" id="appt-master"
            onchange="Appt.master = this.value; apptReload()"></select>
          <div class="card-tabs appt-view-tabs">
            <a class="card-tab ${Appt.view === 'day' ? 'active' : ''}" onclick="apptSetView('day')">День</a>
            <a class="card-tab ${Appt.view === 'week' ? 'active' : ''}" onclick="apptSetView('week')">Неделя</a>
          </div>
        </div>
      </div>
      <div id="appt-inservice"></div>
      <div id="appt-calendar">${App.spinner()}</div>
      <div class="appt-legend">
        ${APPT_STATUSES.map(s => `<span class="appt-legend-item"><span class="appt-dot appt-st-${s.value}"></span>${s.label}</span>`).join('')}
      </div>
    </div>
  `);

  try {
    const [schedule, employees] = await Promise.all([
      App.api('/appointments/settings'),
      App.api('/employees/'),
    ]);
    Appt.schedule = schedule;
    Appt.employees = employees || [];
  } catch (err) {
    document.getElementById('appt-calendar').innerHTML = `<div class="empty-state">${App.escHtml(err.message)}</div>`;
    return;
  }
  const masterSel = document.getElementById('appt-master');
  masterSel.innerHTML = `<option value="">Все мастера</option>` +
    Appt.employees.map(e => `<option value="${e.id}" ${String(e.id) === Appt.master ? 'selected' : ''}>${App.escHtml(e.full_name)}</option>`).join('');
  await apptReload();
  const planOrder = Number(params.get('order'));
  if (planOrder && !scoped) apptPlanOrder(planOrder);
  const openId = Number(params.get('open'));
  if (openId) openAppointmentCard(openId);
}

function apptSetView(view) {
  Appt.view = view;
  document.querySelectorAll('.appt-view-tabs .card-tab').forEach((el, i) =>
    el.classList.toggle('active', (i === 0) === (view === 'day')));
  document.getElementById('appt-master')?.classList.toggle('hidden', view !== 'week' || Permissions.isOrderScoped());
  apptReload();
}

function apptShift(dir) {
  Appt.date = _apptAddDays(Appt.date, dir * (Appt.view === 'week' ? 7 : 1));
  apptReload();
}

function apptToday() {
  Appt.date = _apptIso(new Date());
  apptReload();
}

function _apptRange() {
  if (Appt.view === 'day') return [Appt.date, Appt.date];
  const start = _apptWeekStart(Appt.date);
  return [start, _apptAddDays(start, 6)];
}

async function apptReload() {
  const wrap = document.getElementById('appt-calendar');
  if (!wrap) return;
  App.setQuery({ date: Appt.date, view: Appt.view === 'week' ? 'week' : '', master: Appt.view === 'week' ? Appt.master : '' });
  const dateInput = document.getElementById('appt-date');
  if (dateInput) dateInput.value = Appt.date;

  const [from, to] = _apptRange();
  const period = document.getElementById('appt-period');
  if (period) {
    const label = Appt.view === 'day'
      ? _apptDateLabel(from, { weekday: 'long', day: 'numeric', month: 'long' })
      : `${_apptDateLabel(from, { day: 'numeric', month: 'long' })} — ${_apptDateLabel(to, { day: 'numeric', month: 'long' })}`;
    period.textContent = label.charAt(0).toUpperCase() + label.slice(1);
  }

  const qs = new URLSearchParams({ date_from: from, date_to: to });
  if (Appt.view === 'week' && Appt.master) qs.set('employee_id', Appt.master);
  try {
    Appt.items = await App.api(`/appointments/?${qs}`) || [];
  } catch (err) {
    wrap.innerHTML = `<div class="empty-state">${App.escHtml(err.message)}</div>`;
    return;
  }
  wrap.innerHTML = _apptGridHtml(from);
  _apptLoadInService();
  // Прокрутить к текущему времени, если смотрим сегодня
  const now = wrap.querySelector('.appt-now');
  if (now) wrap.querySelector('.appt-scroll').scrollTop = Math.max(0, now.offsetTop - 120);
}

// ─── Сетка ───────────────────────────────────────────────────────────────────

function _apptColumns(from) {
  const items = Appt.items;
  if (Appt.view === 'week') {
    const cols = [];
    for (let i = 0; i < 7; i++) {
      const day = _apptAddDays(from, i);
      const working = Appt.schedule.days.includes(i + 1);
      const dayItems = items.filter(a => _apptSeg(a, day));
      if (!working && !dayItems.length) continue;
      cols.push({
        key: day, day, employeeId: Appt.master ? Number(Appt.master) : null,
        title: `${WEEKDAYS_SHORT[i]}, ${_apptDateLabel(day, { day: 'numeric', month: 'short' })}`,
        isToday: day === _apptIso(new Date()), off: !working, items: dayItems,
      });
    }
    return cols;
  }
  // День: колонка на каждого мастера + «Без мастера»
  const scoped = Permissions.isOrderScoped();
  let emps = scoped ? Appt.employees.filter(e => e.id === App.user?.employee_id) : _apptMechanics();
  const extraIds = new Set(items.map(a => a.employee_id).filter(id => id && !emps.some(e => e.id === id)));
  emps = emps.concat(Appt.employees.filter(e => extraIds.has(e.id)));
  const cols = emps.map(e => ({
    key: `e${e.id}`, day: from, employeeId: e.id, title: e.full_name,
    items: items.filter(a => a.employee_id === e.id),
  }));
  if (!scoped) {
    cols.push({
      key: 'none', day: from, employeeId: null, title: 'Без мастера', muted: true,
      items: items.filter(a => !a.employee_id),
    });
  }
  return cols;
}

function _apptGridHtml(from) {
  const s = Appt.schedule;
  const step = s.step;
  const cols = _apptColumns(from);
  const items = Appt.items;
  // Рабочие часы, расширенные на записи вне их
  for (const col of cols) col.segs = col.items.map(a => _apptSeg(a, col.day)).filter(Boolean);
  let startMin = _apptMin(s.start), endMin = _apptMin(s.end);
  for (const col of cols) for (const g of col.segs) {
    startMin = Math.min(startMin, Math.floor(g.st / step) * step);
    endMin = Math.max(endMin, Math.min(24 * 60, Math.ceil(g.en / step) * step));
  }
  const slots = [];
  for (let m = startMin; m < endMin; m += step) slots.push(m);
  const height = slots.length * APPT_SLOT_PX;
  const pxPerMin = APPT_SLOT_PX / step;
  const scoped = Permissions.isOrderScoped();

  if (!cols.length) {
    return `<div class="empty-state">На этой неделе нет рабочих дней. Их можно выбрать в «Настройки → Календарь записей».</div>`;
  }
  if (Appt.view === 'day' && !scoped && cols.length === 1 && !_apptMechanics().length) {
    // Нет мастеров — подскажем, но календарь всё равно работает в колонке «Без мастера»
    cols[0].title = 'Записи';
  }

  const nowIso = _apptIso(new Date());
  const now = new Date();
  const nowMin = now.getHours() * 60 + now.getMinutes();

  const timeCol = slots.map(m => `<div class="appt-time" style="height:${APPT_SLOT_PX}px">${m % 60 === 0 || step >= 60 ? _apptHHMM(m) : `<span class="appt-time-half">${_apptHHMM(m)}</span>`}</div>`).join('');

  const colHtml = cols.map(col => {
    const lanes = _apptLanes(col.segs);
    const blocks = col.segs.map(g => {
      const a = g.a;
      const top = (g.st - startMin) * pxPerMin;
      const h = Math.max((g.en - g.st) * pxPerMin - 2, 20);
      const lane = lanes.get(a.id);
      const width = 100 / lane.count;
      return `
        <div class="appt-block appt-st-${a.status} ${g.total > 1 ? 'appt-multi' : ''}" style="top:${top}px;height:${h}px;left:calc(${lane.index * width}% + 2px);width:calc(${width}% - 4px)"
          onclick="event.stopPropagation(); openAppointmentCard(${a.id})" title="${App.escHtml(_apptTitle(a))}">
          <div class="appt-block-time">${g.total > 1 ? `День ${g.dayNo} из ${g.total} · ` : ''}${_apptHHMM(g.st)}–${_apptHHMM(g.en)}${a.order_id ? ' · 📄' : ''}</div>
          <div class="appt-block-client">${App.escHtml(a.client?.full_name || 'Без клиента')}</div>
          <div class="appt-block-meta">${App.escHtml(_apptCar(a))}</div>
          ${a.work ? `<div class="appt-block-meta">${App.escHtml(a.work)}</div>` : ''}
          ${Appt.view === 'week' && !Appt.master && a.employee ? `<div class="appt-block-meta appt-block-master">🔧 ${App.escHtml(a.employee.full_name)}</div>` : ''}
        </div>`;
    }).join('');
    const clickable = !scoped;
    const cells = slots.map(m => `<div class="appt-cell ${m % 60 === 0 ? 'appt-cell-hour' : ''}" style="height:${APPT_SLOT_PX}px"
      ${clickable ? `onclick="openAppointmentModal(null, { date: '${col.day}', time: '${_apptHHMM(m)}', employee_id: ${col.employeeId ?? 'null'} })"` : ''}></div>`).join('');
    const nowLine = col.day === nowIso && nowMin >= startMin && nowMin <= endMin
      ? `<div class="appt-now" style="top:${(nowMin - startMin) * pxPerMin}px"></div>` : '';
    return `
      <div class="appt-col ${col.off ? 'appt-col-off' : ''}">
        <div class="appt-col-body" style="height:${height}px">${cells}${blocks}${nowLine}</div>
      </div>`;
  }).join('');

  const headHtml = cols.map(col => `
    <div class="appt-col-head ${col.isToday ? 'appt-today' : ''} ${col.muted ? 'appt-muted' : ''}"
      ${Appt.view === 'week' ? `onclick="Appt.date='${col.day}'; apptSetView('day')" style="cursor:pointer" title="Открыть день"` : ''}>
      ${App.escHtml(col.title)}
      <span class="appt-col-count">${col.items.filter(a => a.status !== 'cancelled').length || ''}</span>
    </div>`).join('');

  const total = items.filter(a => a.status !== 'cancelled').length;
  const hint = !_apptMechanics().length && !scoped
    ? `<p class="text-muted" style="font-size:12px;margin-bottom:8px">Чтобы записи раскладывались по мастерам, добавьте механиков в разделе «Сотрудники».</p>` : '';

  return `
    ${hint}
    <div class="card appt-card">
      <div class="appt-scroll">
        <div class="appt-grid" style="--appt-cols:${cols.length}">
          <div class="appt-corner">${total ? `${total} зап.` : ''}</div>
          ${headHtml}
          <div class="appt-time-col">${timeCol}</div>
          ${colHtml}
        </div>
      </div>
    </div>`;
}

/** Раскладка пересекающихся записей в колонке по дорожкам (бок о бок) */
function _apptLanes(segs) {
  const sorted = [...segs].sort((x, y) => x.st - y.st || x.a.id - y.a.id);
  const result = new Map();
  let group = [], laneEnds = [], groupEnd = -1;
  const flush = () => { group.forEach(id => { result.get(id).count = laneEnds.length; }); group = []; laneEnds = []; };
  for (const g of sorted) {
    const a = g.a, st = g.st, en = g.en;
    if (st >= groupEnd) { flush(); groupEnd = -1; }
    let lane = laneEnds.findIndex(e => e <= st);
    if (lane < 0) { lane = laneEnds.length; laneEnds.push(en); } else laneEnds[lane] = en;
    result.set(a.id, { index: lane, count: 1 });
    group.push(a.id);
    groupEnd = Math.max(groupEnd, en);
  }
  flush();
  return result;
}

function _apptCar(a) {
  if (a.vehicle) return App.vehicleLabel(a.vehicle);
  return a.car_text || '';
}

function _apptTitle(a) {
  return [
    _apptIsMulti(a) ? _apptPeriod(a) : `${_apptPeriod(a)}, ${_apptDurLabel(a.duration_min)}`,
    a.client ? `${a.client.full_name} ${a.client.phone}` : '',
    _apptCar(a), a.work, a.employee ? `Мастер: ${a.employee.full_name}` : '',
  ].filter(Boolean).join('\n');
}

function _apptStatus(value) { return APPT_STATUSES.find(s => s.value === value) || APPT_STATUSES[0]; }

// ─── Карточка записи ─────────────────────────────────────────────────────────

function openAppointmentCard(id) {
  const a = Appt.items.find(x => x.id === id);
  if (!a) return;
  const scoped = Permissions.isOrderScoped();
  const st = _apptStatus(a.status);
  const row = (label, value) => value ? `<div class="appt-info-row"><span>${label}</span><div>${value}</div></div>` : '';
  const phone = a.client?.phone;
  const quick = APPT_STATUSES.filter(s => !['arrived', a.status].includes(s.value));

  App.openModal({
    title: `Запись на ${_apptDateLabel(_apptDayOf(a), { day: 'numeric', month: 'long' })}, ${a.start_at.slice(11, 16)}`,
    noFooter: true,
    body: `
      <div class="appt-info">
        ${row('Статус', `<span class="appt-status-pill appt-st-${a.status}">${st.icon} ${st.label}</span>`)}
        ${row(_apptIsMulti(a) ? 'Срок' : 'Время', _apptIsMulti(a) ? `${_apptPeriod(a)} (рабочих дней: ${_apptSeg(a, _apptDayOf(a))?.total || 1})` : `${_apptPeriod(a)} (${_apptDurLabel(a.duration_min)})`)}
        ${row('Клиент', a.client ? `<a href="#/clients/${a.client.id}">${App.escHtml(a.client.full_name)}</a>` : '—')}
        ${row('Телефон', phone ? `<a href="tel:${App.escHtml(phone)}">${App.escHtml(phone)}</a>
            · <a href="https://wa.me/${phone.replace(/\D/g, '')}" target="_blank" rel="noopener">WhatsApp</a>` : '')}
        ${row('Автомобиль', App.escHtml(_apptCar(a)))}
        ${row('Мастер', App.escHtml(a.employee?.full_name || ''))}
        ${row('Что сделать', App.escHtml(a.work || '').replace(/\n/g, '<br>'))}
        ${row('Комментарий', App.escHtml(a.comment || '').replace(/\n/g, '<br>'))}
        ${row('Заказ-наряд', a.order_id ? `<a href="#/orders/${a.order_id}">№${a.order_id}</a>` : '')}
        ${row('Записал', a.created_by ? `${App.escHtml(a.created_by)}, ${App.formatDate(a.created_at + 'Z')}` : '')}
      </div>
      ${scoped ? (a.order_id ? `<a class="btn btn-primary" href="#/orders/${a.order_id}">Открыть заказ-наряд</a>` : '') : `
      <div class="appt-actions">
        ${a.order_id
          ? `<a class="btn btn-primary" href="#/orders/${a.order_id}">📄 Открыть заказ-наряд №${a.order_id}</a>`
          : `<button class="btn btn-primary" onclick="apptToOrder(${a.id})">🚗 Клиент приехал → заказ-наряд</button>`}
        <button class="btn btn-secondary" onclick="openAppointmentModal(${a.id})">✏️ Изменить</button>
      </div>
      <div class="appt-actions">
        <button class="btn btn-secondary btn-sm" onclick="apptShiftAppointment(${a.id}, 'extend')" title="Работа затянулась — запись продлится до конца следующего рабочего дня">➕ Продлить на день</button>
        <button class="btn btn-secondary btn-sm" onclick="apptShiftAppointment(${a.id}, 'move')" title="Перенести всю запись на следующий рабочий день">⏭ Перенести на след. день</button>
      </div>
      <div class="appt-actions">
        ${quick.map(s => `<button class="btn btn-ghost btn-sm" onclick="apptSetStatus(${a.id}, '${s.value}')">${s.icon} ${s.label}</button>`).join('')}
        <button class="btn btn-ghost btn-sm" style="color:var(--clr-danger)" onclick="apptDelete(${a.id})">🗑 Удалить</button>
      </div>`}
    `,
  });
}

async function apptShiftAppointment(id, action) {
  try {
    const a = await App.api(`/appointments/${id}/shift`, { method: 'POST', body: { action } });
    App.closeModal();
    App.toast(action === 'extend'
      ? `Продлено до ${_apptPeriod(a).split(' — ').pop()}`
      : `Перенесено на ${_apptDateLabel(_apptDayOf(a), { day: 'numeric', month: 'long' })}`);
    apptReload();
  } catch (err) {
    App.toast(err.message, 'error');
  }
}

async function apptSetStatus(id, status) {
  try {
    await App.api(`/appointments/${id}/status`, { method: 'POST', body: { status } });
    App.closeModal();
    App.toast(`Статус: ${_apptStatus(status).label}`);
    apptReload();
  } catch (err) {
    App.toast(err.message, 'error');
  }
}

async function apptDelete(id) {
  if (!await App.confirm('Удалить запись? Если клиент просто не приедет, лучше поставить статус «Отменена» — запись останется в истории.')) return;
  try {
    await App.api(`/appointments/${id}`, { method: 'DELETE' });
    App.closeModal();
    App.toast('Запись удалена');
    apptReload();
  } catch (err) {
    App.toast(err.message, 'error');
  }
}

async function apptToOrder(id) {
  try {
    const a = await App.api(`/appointments/${id}/order`, { method: 'POST' });
    App.toast(`Создан заказ-наряд №${a.order_id}`);
    App.navigate(`/orders/${a.order_id}`);
  } catch (err) {
    App.toast(err.message, 'error');
  }
}

// ─── Форма записи ────────────────────────────────────────────────────────────

/** id — изменить запись; preset — { date, time, employee_id } для новой */
async function openAppointmentModal(id = null, preset = {}) {
  const a = id ? Appt.items.find(x => x.id === id) : null;
  const s = Appt.schedule;
  const date = a ? _apptDayOf(a) : (preset.date || Appt.date);
  const time = a ? a.start_at.slice(11, 16) : (preset.time || s.start);
  const employeeId = a ? a.employee_id : preset.employee_id;
  const duration = a ? a.duration_min : 60;
  const multi = a ? _apptIsMulti(a) : false;
  const endIso = a ? _apptEnd(a) : '';
  // Данные для заполнения: сама запись или заказ-наряд, для которого ставим запись
  const src = a || preset.source || null;
  const orderId = a?.order_id || preset.source?.order_id || null;

  // Варианты времени по шагу сетки (весь день, чтобы можно было записать и вне часов)
  const times = [];
  for (let m = 0; m < 24 * 60; m += s.step) times.push(_apptHHMM(m));
  if (!times.includes(time)) times.push(time), times.sort();
  const durations = APPT_DURATIONS.includes(duration) ? APPT_DURATIONS : [...APPT_DURATIONS, duration].sort((x, y) => x - y);

  App.openModal({
    title: a ? 'Изменить запись' : 'Новая запись',
    wide: true,
    submitLabel: a ? 'Сохранить' : 'Записать',
    body: `
      <form id="appt-form" onsubmit="event.preventDefault()">
        <input type="hidden" name="order_id" value="${orderId || ''}" />
        ${orderId ? `<div class="appt-order-note">📄 Запись для заказ-наряда <a href="#/orders/${orderId}">№${orderId}</a></div>` : ''}
        <div class="form-row appt-form-row3">
          <div class="form-group">
            <label>Дата <span class="required">*</span></label>
            <input type="date" name="date" class="form-control" required value="${date}" />
          </div>
          <div class="form-group">
            <label>Время <span class="required">*</span></label>
            <select name="time" class="form-control">
              ${times.map(t => `<option value="${t}" ${t === time ? 'selected' : ''}>${t}</option>`).join('')}
            </select>
          </div>
          <div class="form-group">
            <label>Длительность</label>
            <select name="duration_min" id="appt-duration" class="form-control" onchange="_apptToggleMulti()">
              ${durations.map(d => `<option value="${d}" ${!multi && d === duration ? 'selected' : ''}>${_apptDurLabel(d)}</option>`).join('')}
              <option value="multi" ${multi ? 'selected' : ''}>Несколько дней…</option>
            </select>
          </div>
        </div>
        <div class="form-row ${multi ? '' : 'hidden'}" id="appt-multi-row">
          <div class="form-group">
            <label>Окончание: дата</label>
            <input type="date" name="end_date" class="form-control" value="${multi ? endIso.slice(0, 10) : ''}" />
          </div>
          <div class="form-group">
            <label>Окончание: время</label>
            <select name="end_time" class="form-control">
              ${times.map(t => `<option value="${t}" ${t === (multi ? endIso.slice(11, 16) : s.end) ? 'selected' : ''}>${t}</option>`).join('')}
            </select>
          </div>
        </div>
        <div class="form-group">
          <label>Мастер</label>
          <select name="employee_id" class="form-control">
            <option value="">— без мастера —</option>
            ${Appt.employees.map(e => `<option value="${e.id}" ${e.id === employeeId ? 'selected' : ''}>${App.escHtml(e.full_name)}</option>`).join('')}
          </select>
        </div>

        <input type="hidden" name="client_id" id="appt-client-id" value="${src?.client_id || ''}" />
        <div class="form-row">
          <div class="form-group">
            <label>Телефон клиента</label>
            <input name="client_phone" id="appt-client-phone" class="form-control" placeholder="+7 (___) ___-__-__"
              inputmode="numeric" autocomplete="off" value="${App.escHtml(src?.client?.phone || '')}" />
          </div>
          <div class="form-group">
            <label>Имя клиента</label>
            <input name="client_name" id="appt-client-name" class="form-control" placeholder="Начните вводить имя или телефон"
              autocomplete="off" value="${App.escHtml(src?.client?.full_name || '')}" />
          </div>
        </div>
        <div id="appt-client-found" class="appt-client-found"></div>
        <div id="appt-client-suggest" class="appt-suggest hidden"></div>

        <div class="form-row">
          <div class="form-group" id="appt-vehicle-group">
            <label>Автомобиль</label>
            <select name="vehicle_id" id="appt-vehicle" class="form-control" onchange="_apptToggleCarText()"></select>
          </div>
          <div class="form-group" id="appt-car-text-group">
            <label>Авто текстом</label>
            <input name="car_text" id="appt-car-text" class="form-control" maxlength="150"
              placeholder="BMW X5 F15, 123ABC01" value="${App.escHtml(a?.car_text || '')}" />
          </div>
        </div>
        <div class="form-group">
          <label>Что сделать</label>
          <textarea name="work" class="form-control" rows="2" placeholder="ТО, замена масла; стук в подвеске…">${App.escHtml(src?.work || '')}</textarea>
        </div>
        <div class="form-group">
          <label>Комментарий</label>
          <textarea name="comment" class="form-control" rows="2" placeholder="Привезёт свои запчасти, перезвонить накануне…">${App.escHtml(a?.comment || '')}</textarea>
        </div>
        ${a ? `
        <div class="form-group">
          <label>Статус</label>
          <select name="status" class="form-control">
            ${APPT_STATUSES.map(st => `<option value="${st.value}" ${st.value === a.status ? 'selected' : ''}>${st.icon} ${st.label}</option>`).join('')}
          </select>
        </div>` : ''}
      </form>
    `,
    onSubmit: () => saveAppointment(id),
  });

  const phoneInput = document.getElementById('appt-client-phone');
  attachPhoneMask(phoneInput);
  let timer = null;
  const onType = (e) => {
    // Начали менять данные выбранного клиента — значит, это другой клиент
    if (document.getElementById('appt-client-id').value) _apptClearClient(e.target.id === 'appt-client-phone' ? 'phone' : 'name');
    clearTimeout(timer);
    timer = setTimeout(() => _apptSearchClients(e.target.value), 250);
  };
  phoneInput.addEventListener('input', onType);
  document.getElementById('appt-client-name').addEventListener('input', onType);

  if (src?.client_id) {
    await _apptLoadVehicles(src.client_id, src.vehicle_id);
    _apptShowFound(src.client);
  } else {
    await _apptLoadVehicles(null, null);
  }
}

async function _apptSearchClients(text) {
  const box = document.getElementById('appt-client-suggest');
  if (!box) return;
  const q = (text || '').trim();
  const digits = q.replace(/\D/g, '');
  const isPhone = /^[\d+\s()\-]+$/.test(q);
  // По телефону ищем по последним цифрам (без +7), по имени — по тексту
  const term = isPhone ? digits.replace(/^[78]/, '') : q;
  if ((isPhone && term.length < 3) || (!isPhone && term.length < 2)) {
    box.classList.add('hidden');
    return;
  }
  try {
    const clients = (await App.api(`/clients/?search=${encodeURIComponent(term)}`) || []).slice(0, 6);
    Appt.found = clients;
    if (!clients.length) {
      box.innerHTML = `<div class="appt-suggest-empty">Клиент не найден — будет создан новый при сохранении</div>`;
    } else {
      box.innerHTML = clients.map(c => `
        <div class="appt-suggest-item" onclick="_apptPickClient(${c.id})">
          <strong>${App.escHtml(c.full_name)}</strong> <span class="text-muted">${App.escHtml(c.phone)}</span>
          <div class="text-muted" style="font-size:12px">${(c.vehicles || []).map(v => App.escHtml(App.vehicleLabel(v))).join(', ')}</div>
        </div>`).join('');
    }
    box.classList.remove('hidden');
  } catch {
    box.classList.add('hidden');
  }
}

async function _apptPickClient(clientId) {
  const c = (Appt.found || []).find(x => x.id === clientId);
  if (!c) return;
  document.getElementById('appt-client-id').value = c.id;
  document.getElementById('appt-client-name').value = c.full_name;
  const phone = document.getElementById('appt-client-phone');
  phone.value = formatPhoneDigits(extractDigits(c.phone));
  document.getElementById('appt-client-suggest').classList.add('hidden');
  _apptShowFound(c);
  await _apptLoadVehicles(c.id, null);
}

function _apptShowFound(c) {
  const el = document.getElementById('appt-client-found');
  if (el) el.innerHTML = c ? `✓ Клиент из базы: <a href="#/clients/${c.id}" target="_blank">${App.escHtml(c.full_name)}</a>` : '';
}

function _apptClearClient(keep) {
  document.getElementById('appt-client-id').value = '';
  // Другое поле относилось к прежнему клиенту — очищаем его
  if (keep === 'phone') document.getElementById('appt-client-name').value = '';
  else document.getElementById('appt-client-phone').value = '';
  _apptShowFound(null);
  _apptLoadVehicles(null, null);
}

async function _apptLoadVehicles(clientId, selectedId) {
  const sel = document.getElementById('appt-vehicle');
  if (!sel) return;
  let vehicles = [];
  if (clientId) {
    try { vehicles = (await App.api(`/clients/${clientId}`))?.vehicles || []; } catch {}
  }
  sel.innerHTML = vehicles.map(v => `<option value="${v.id}" ${v.id === selectedId ? 'selected' : ''}>${App.escHtml(App.vehicleLabel(v))}</option>`).join('') +
    `<option value="" ${!selectedId ? 'selected' : ''}>${vehicles.length ? 'Другое авто (написать текстом)' : 'Авто нет в базе — написать текстом'}</option>`;
  if (!selectedId && vehicles.length && !document.getElementById('appt-car-text').value) sel.value = vehicles[0].id;
  document.getElementById('appt-vehicle-group').classList.toggle('hidden', !vehicles.length);
  _apptToggleCarText();
}

function _apptToggleCarText() {
  const sel = document.getElementById('appt-vehicle');
  document.getElementById('appt-car-text-group').classList.toggle('hidden', !!sel.value);
}

function _apptToggleMulti() {
  const isMulti = document.getElementById('appt-duration').value === 'multi';
  document.getElementById('appt-multi-row').classList.toggle('hidden', !isMulti);
  const endDate = document.querySelector('#appt-form [name=end_date]');
  if (isMulti && !endDate.value) {
    // По умолчанию — до конца следующего рабочего дня
    let d = document.querySelector('#appt-form [name=date]').value || Appt.date;
    for (let i = 0; i < 7; i++) { d = _apptAddDays(d, 1); if (Appt.schedule.days.includes(_apptWeekday(d))) break; }
    endDate.value = d;
  }
}

async function saveAppointment(id, force = false) {
  const f = App.formData('appt-form');
  if (!f.date || !f.time) return App.toast('Укажите дату и время', 'error');
  const isMulti = f.duration_min === 'multi';
  let endAt = null;
  if (isMulti) {
    if (!f.end_date || !f.end_time) return App.toast('Укажите дату и время окончания', 'error');
    let endDate = f.end_date;
    // Перенесли начало многодневной записи, а окончание не трогали — сдвигаем и его
    const old = id ? Appt.items.find(x => x.id === id) : null;
    if (old && _apptIsMulti(old) && endDate === _apptEnd(old).slice(0, 10) && f.date !== _apptDayOf(old)) {
      endDate = _apptAddDays(endDate, _apptDaysBetween(_apptDayOf(old), f.date));
    }
    endAt = `${endDate}T${f.end_time}:00`;
    if (endAt <= `${f.date}T${f.time}:00`) return App.toast('Окончание должно быть позже начала', 'error');
  }
  const clientId = f.client_id ? Number(f.client_id) : null;
  const body = {
    start_at: `${f.date}T${f.time}:00`,
    duration_min: isMulti ? 60 : Number(f.duration_min),
    end_at: endAt,
    employee_id: f.employee_id ? Number(f.employee_id) : null,
    client_id: clientId,
    client_name: clientId ? null : f.client_name,
    client_phone: clientId ? null : f.client_phone,
    vehicle_id: f.vehicle_id ? Number(f.vehicle_id) : null,
    car_text: f.vehicle_id ? null : f.car_text,
    work: f.work,
    comment: f.comment,
    order_id: f.order_id ? Number(f.order_id) : null,
  };
  if (id) body.status = f.status || 'booked';
  // Машина по наряду уже в сервисе — запись сразу «Приехал»
  else if (body.order_id) body.status = 'arrived';
  const path = (id ? `/appointments/${id}` : '/appointments/') + (force ? '?force=true' : '');
  try {
    const saved = await App.api(path, { method: id ? 'PUT' : 'POST', body });
    App.closeModal();
    App.toast(id ? 'Запись сохранена' : (body.order_id ? 'Заказ-наряд поставлен в календарь' : 'Клиент записан'));
    // Показать день, на который записали
    if (_apptDayOf(saved) !== Appt.date && Appt.view === 'day') Appt.date = _apptDayOf(saved);
    apptReload();
  } catch (err) {
    if (err.message.startsWith('У мастера в это время') && !force) {
      if (await App.confirm(`${err.message}.\n\nВсё равно записать?`)) return saveAppointment(id, true);
      return;
    }
    App.toast(err.message, 'error');
  }
}

// ─── Настройки: часы работы ──────────────────────────────────────────────────

async function renderSettingsSchedule() {
  App.setContent(`<div class="page-body">${App.spinner()}</div>`);
  let s;
  try {
    s = await App.api('/appointments/settings');
  } catch (err) {
    App.setContent(`<div class="page-body"><div class="empty-state">${App.escHtml(err.message)}</div></div>`);
    return;
  }
  App.setContent(`
    <div class="page-header">
      <div>
        <h2 class="page-title" style="font-size:20px">Календарь записей</h2>
        <p class="page-subtitle">Часы работы и шаг сетки в разделе «Записи»</p>
      </div>
    </div>
    <div class="page-body">
      <div class="card" style="max-width:640px">
        <div class="card-body">
          <form id="schedule-form" onsubmit="event.preventDefault(); saveScheduleSettings()">
            <div class="form-row appt-form-row3">
              <div class="form-group">
                <label>Начало дня</label>
                <input type="time" name="start" class="form-control" value="${s.start}" required />
              </div>
              <div class="form-group">
                <label>Конец дня</label>
                <input type="time" name="end" class="form-control" value="${s.end}" required />
              </div>
              <div class="form-group">
                <label>Шаг сетки</label>
                <select name="step" class="form-control">
                  ${[15, 30, 60].map(v => `<option value="${v}" ${v === s.step ? 'selected' : ''}>${v} минут</option>`).join('')}
                </select>
              </div>
            </div>
            <div class="form-group">
              <label>Рабочие дни</label>
              <div class="flex gap-3" style="flex-wrap:wrap">
                ${WEEKDAYS_SHORT.map((d, i) => `
                  <label class="appt-day-check"><input type="checkbox" name="day" value="${i + 1}" ${s.days.includes(i + 1) ? 'checked' : ''} /> ${d}</label>
                `).join('')}
              </div>
            </div>
            <button type="submit" class="btn btn-primary">Сохранить</button>
          </form>
        </div>
      </div>
    </div>
  `);
}

async function saveScheduleSettings() {
  const form = document.getElementById('schedule-form');
  const body = {
    start: form.start.value,
    end: form.end.value,
    step: Number(form.step.value),
    days: [...form.querySelectorAll('input[name=day]:checked')].map(i => Number(i.value)),
  };
  try {
    await App.api('/appointments/settings', { method: 'PUT', body });
    App.toast('Настройки календаря сохранены');
  } catch (err) {
    App.toast(err.message, 'error');
  }
}

// ─── Связь с заказ-нарядами ──────────────────────────────────────────────────

const ORDER_STATUS_SHORT = { new: 'Новый', in_progress: 'В работе' };

/** Панель «Сейчас в сервисе»: открытые заказ-наряды и есть ли у них место в календаре */
async function _apptLoadInService() {
  const box = document.getElementById('appt-inservice');
  if (!box) return;
  let orders;
  try {
    orders = await App.api('/appointments/in-service') || [];
  } catch {
    box.innerHTML = '';
    return;
  }
  Appt.inService = orders;
  if (!orders.length) { box.innerHTML = ''; return; }
  const scoped = Permissions.isOrderScoped();
  const unplanned = orders.filter(o => !o.appointment_id).length;
  let collapsed = false;
  try { collapsed = localStorage.getItem('appt_inservice_collapsed') === '1'; } catch {}
  box.innerHTML = `
    <div class="appt-inservice ${collapsed ? 'collapsed' : ''}">
      <div class="appt-inservice-head" onclick="_apptToggleInService()">
        <span>🚗 Сейчас в сервисе: <strong>${orders.length}</strong>
          ${unplanned && !scoped ? `<span class="appt-inservice-hint">· не в календаре: ${unplanned}</span>` : ''}</span>
        <span class="appt-inservice-arrow">▾</span>
      </div>
      <div class="appt-inservice-list">
        ${orders.map(o => `
          <div class="appt-inservice-card ${o.appointment_id ? '' : 'appt-unplanned'}">
            <div class="appt-inservice-top">
              <a href="#/orders/${o.id}">№${o.id}</a>
              <span class="badge badge-${o.status}">${ORDER_STATUS_SHORT[o.status] || o.status}</span>
            </div>
            <div class="appt-inservice-car">${App.escHtml(o.vehicle ? App.vehicleLabel(o.vehicle) : 'Авто не указано')}</div>
            <div class="appt-inservice-meta">${App.escHtml(o.client?.full_name || 'Клиент не указан')}</div>
            ${o.mechanics.length ? `<div class="appt-inservice-meta">🔧 ${o.mechanics.map(e => App.escHtml(e.full_name)).join(', ')}</div>` : ''}
            ${o.appointment_id
              ? `<button class="btn btn-ghost btn-sm" onclick="apptGoTo('${o.appointment_start.slice(0, 10)}', ${o.appointment_id})">📅 ${_apptDateLabel(o.appointment_start.slice(0, 10), { day: 'numeric', month: 'short' })}, ${o.appointment_start.slice(11, 16)}</button>`
              : (scoped ? '' : `<button class="btn btn-secondary btn-sm" onclick="apptPlanOrder(${o.id})">📅 В календарь</button>`)}
          </div>`).join('')}
      </div>
    </div>`;
}

function _apptToggleInService() {
  const el = document.querySelector('.appt-inservice');
  if (!el) return;
  el.classList.toggle('collapsed');
  try { localStorage.setItem('appt_inservice_collapsed', el.classList.contains('collapsed') ? '1' : '0'); } catch {}
}

/** Перейти к дню записи и открыть её */
async function apptGoTo(day, appointmentId) {
  Appt.view = 'day';
  Appt.date = day;
  document.querySelectorAll('.appt-view-tabs .card-tab').forEach((el, i) => el.classList.toggle('active', i === 0));
  document.getElementById('appt-master')?.classList.add('hidden');
  await apptReload();
  if (appointmentId) openAppointmentCard(appointmentId);
}

/** Поставить открытый заказ-наряд в календарь: форма записи с данными наряда */
async function apptPlanOrder(orderId) {
  let order;
  try {
    order = await App.api(`/orders/${orderId}`);
  } catch (err) {
    return App.toast(err.message, 'error');
  }
  if (!order) return;
  // Мастер — первый исполнитель работ в наряде
  const item = (order.items || []).find(i => i.employee_id && i.approval === 'approved');
  // Время — ближайший шаг сетки от текущего, если смотрим сегодня
  const step = Appt.schedule.step;
  const now = new Date();
  let time = Appt.schedule.start;
  if (Appt.date === _apptIso(now)) {
    const m = Math.ceil((now.getHours() * 60 + now.getMinutes()) / step) * step;
    if (m < 24 * 60) time = _apptHHMM(Math.max(m, _apptMin(Appt.schedule.start)));
  }
  openAppointmentModal(null, {
    date: Appt.date,
    time,
    employee_id: item?.employee_id ?? null,
    source: {
      order_id: order.id,
      client_id: order.client_id,
      client: order.client,
      vehicle_id: order.vehicle_id,
      work: order.complaint || '',
    },
  });
}

/** Страница заказ-наряда: ссылка на его запись в календаре или кнопка «В календарь» */
async function loadOrderAppointmentLink(order) {
  const slot = document.getElementById('order-appt-slot');
  if (!slot) return;
  let list = [];
  try { list = await App.api(`/appointments/by-order/${order.id}`) || []; } catch { return; }
  const active = list.filter(a => a.status !== 'cancelled');
  const last = active[active.length - 1];
  if (last) {
    const day = last.start_at.slice(0, 10);
    slot.innerHTML = `<a class="btn btn-sm btn-secondary" href="#/appointments?date=${day}&open=${last.id}" title="Запись в календаре">
      📅 ${_apptDateLabel(day, { day: 'numeric', month: 'short' })}, ${last.start_at.slice(11, 16)}${last.employee ? ' · ' + App.escHtml(last.employee.full_name) : ''}</a>`;
  } else if (!Permissions.isOrderScoped() && ['new', 'in_progress'].includes(order.status)) {
    slot.innerHTML = `<a class="btn btn-sm btn-secondary" href="#/appointments?date=${_apptIso(new Date())}&order=${order.id}">📅 В календарь</a>`;
  }
}
