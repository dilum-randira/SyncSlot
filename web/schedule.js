const roomId = new URLSearchParams(window.location.search).get('room');
const endpoint = `/api/operator/rooms/${encodeURIComponent(roomId ?? '')}/slots`;
const title = document.querySelector('#room-title');
const status = document.querySelector('#slot-status');
const signIn = document.querySelector('#slot-sign-in');
const reload = document.querySelector('#reload-schedule');
const management = document.querySelector('#slot-management');
const form = document.querySelector('#slot-form');
const dateField = document.querySelector('#slot-date');
const timeField = document.querySelector('#slot-time');
const batchForm = document.querySelector('#batch-form');
const batchStart = document.querySelector('#batch-first-date');
const batchEnd = document.querySelector('#batch-last-date');
const batchTime = document.querySelector('#batch-time');
const batchWeekdays = document.querySelector('#batch-weekdays');
const slotList = document.querySelector('#slot-list');
const empty = document.querySelector('#empty-schedule');
const dateFormat = new Intl.DateTimeFormat('en-LK', { timeZone: 'Asia/Colombo', dateStyle: 'medium' });
const timeFormat = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Colombo', timeStyle: 'short', hourCycle: 'h23' });
let slots = [];

reload.addEventListener('click', loadSchedule);
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const start = new Date(`${dateField.value}T${timeField.value}:00+05:30`);
  if (!Number.isFinite(start.getTime())) {
    showStatus('Enter a valid date and start time.', true);
    return;
  }
  await saveSlot('POST', { startsAt: start.toISOString() });
});

batchStart.addEventListener('change', () => { batchEnd.min = batchStart.value; });
batchForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  await saveSlot('POST', {
    startDate: batchStart.value,
    endDate: batchEnd.value,
    startTime: batchTime.value,
    weekdaysOnly: batchWeekdays.checked,
  }, `${endpoint}/batch`);
});

if (roomId) await loadSchedule();
else showStatus('Choose a room from Manage rooms to open its schedule.', true);

async function loadSchedule() {
  setPending(true);
  showStatus('Loading schedule…');
  try {
    const data = await requestSchedule();
    title.textContent = `${data.room.name} schedule`;
    slots = data.slots;
    renderSlots();
    management.hidden = false;
    showStatus('');
  } catch (error) {
    showStatus(error.message, true);
  } finally {
    reload.hidden = !signIn.hidden;
    setPending(false);
  }
}

function renderSlots() {
  const ordered = [...slots].sort((left, right) => left.startsAt.localeCompare(right.startsAt));
  slotList.replaceChildren(...ordered.map((slot) => {
    const row = document.createElement('li');
    const heading = document.createElement('div');
    heading.className = 'booking-heading';
    const label = document.createElement('strong');
    const badge = document.createElement('span');
    badge.className = 'booking-status';
    const start = new Date(slot.startsAt);
    label.textContent = `${dateFormat.format(start)} · ${timeFormat.format(start)}–${timeFormat.format(new Date(slot.endsAt))}`;
    badge.textContent = slot.booked ? 'Booked' : slot.withdrawnAt ? 'Withdrawn' : 'Published';
    heading.append(label, badge);
    row.append(heading);
    if (!slot.booked) {
      const action = document.createElement('button');
      action.type = 'button';
      action.className = 'text-button';
      action.textContent = slot.withdrawnAt ? 'Reopen' : 'Withdraw';
      action.setAttribute('aria-label', `${action.textContent} slot for ${label.textContent}`);
      action.addEventListener('click', () => saveSlot('PUT', { slotId: slot.id, published: Boolean(slot.withdrawnAt) }));
      row.append(action);
    }
    return row;
  }));
  empty.hidden = slots.length > 0;
}

async function saveSlot(method, payload, path = endpoint) {
  setPending(true);
  showStatus('Saving schedule…');
  try {
    const result = await requestSchedule(method, payload, path);
    const saved = result.slots ?? [result.slot];
    const ids = new Set(saved.map(({ id }) => id));
    slots = [...slots.filter(({ id }) => !ids.has(id)), ...saved];
    renderSlots();
    if (result.slots) {
      const unit = result.created === 1 ? 'slot' : 'slots';
      showStatus(`${result.created} new ${unit} published. ${result.existing} already published.`);
    } else {
      if (method === 'POST') form.reset();
      showStatus(result.slot.withdrawnAt ? 'Slot withdrawn.' : 'Slot published.');
    }
  } catch (error) {
    if (!error.status || error.status >= 500) {
      showStatus('The change could not be confirmed. Reload the schedule to check the result.', true);
    } else if (error.startsAt) {
      const start = new Date(error.startsAt);
      showStatus(`No slots were published. Check ${dateFormat.format(start)} at ${timeFormat.format(start)}. ${error.message}`, true);
    } else {
      showStatus(error.message, true);
    }
  } finally {
    setPending(false);
    status.focus();
  }
}

async function requestSchedule(method = 'GET', payload, path = endpoint) {
  const response = await fetch(path, {
    method,
    headers: payload ? { 'Content-Type': 'application/json' } : undefined,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000),
  });
  const data = await response.json();
  if (!response.ok) {
    const accessDenied = response.status === 401 || response.status === 403;
    if (accessDenied || (method === 'GET' && response.status === 404)) {
      management.hidden = true;
      signIn.hidden = response.status !== 401;
      reload.hidden = !signIn.hidden;
    }
    throw Object.assign(new Error(data.message ?? 'The schedule could not be loaded.'), { status: response.status, startsAt: data.startsAt });
  }
  signIn.hidden = true;
  return data;
}

function setPending(pending) {
  for (const control of [reload, ...form.elements, ...batchForm.elements, ...slotList.querySelectorAll('button')]) {
    control.disabled = pending;
  }
}

function showStatus(message, error = false) {
  status.textContent = message;
  status.hidden = !message;
  status.classList.toggle('error', error);
}
