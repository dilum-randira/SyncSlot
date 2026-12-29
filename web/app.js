const dates = document.querySelector('#dates');
const slots = document.querySelector('#slots');
const roomFilter = document.querySelector('#room-filter');
const scheduleTitle = document.querySelector('#schedule-title');
const scheduleStatus = document.querySelector('#schedule-status');
const availabilityAnnouncement = document.querySelector('#availability-announcement');
const availabilityError = document.querySelector('#availability-error');
const reloadButton = document.querySelector('#reload');
const selection = document.querySelector('#selection');
const changeTime = document.querySelector('#change-time');
const bookingForm = document.querySelector('#booking-form');
const submit = document.querySelector('#submit');
const customerName = document.querySelector('#customer-name');
const nameError = document.querySelector('#name-error');
const bookingMessage = document.querySelector('#booking-message');
const bookingAnnouncement = document.querySelector('#booking-announcement');
const retryPanel = document.querySelector('#booking-retry');
const retryBooking = document.querySelector('#retry-booking');
const forgetRetry = document.querySelector('#forget-retry');
const bookingId = document.querySelector('#booking-id');
const receipt = document.querySelector('#receipt');
const attemptStorageKey = 'syncslot.pending-booking';
const availabilityTimeout = 8_000;

let rooms = [];
let inventory = [];
let selectedDate;
let selectedSlot;
let bookingPending = false;
let unconfirmedAttempt = readSavedAttempt();
let calendar;
let availabilityRequest;

roomFilter.addEventListener('change', renderSchedule);
reloadButton.addEventListener('click', () => {
  if (reloadButton.getAttribute('aria-disabled') !== 'true') loadAvailability();
});
bookingForm.addEventListener('submit', reserve);
customerName.addEventListener('input', () => {
  customerName.removeAttribute('aria-invalid');
  nameError.hidden = true;
  nameError.textContent = '';
});
changeTime.addEventListener('click', () => {
  if (!bookingPending && !unconfirmedAttempt) focusSchedule(selectedSlot?.id);
});
retryBooking.addEventListener('click', () => {
  if (unconfirmedAttempt) sendAttempt(unconfirmedAttempt);
});
forgetRetry.addEventListener('click', () => {
  if (bookingPending || !unconfirmedAttempt) return;
  clearAttempt();
  setSelection(undefined);
  showMessage('Saved retry cleared. Check My bookings if you were signed in.');
  bookingMessage.focus();
});
if (unconfirmedAttempt) {
  const { roomName, slotLabel } = unconfirmedAttempt;
  showRetry(unconfirmedAttempt, `You have a saved booking attempt for ${roomName} on ${slotLabel}. Retry to get the result.`);
}
await loadAvailability();

async function loadAvailability() {
  availabilityRequest?.abort();
  const request = new AbortController();
  availabilityRequest = request;
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(availabilityTimeout)]);
  reloadButton.setAttribute('aria-disabled', 'true');
  try {
    const response = await fetch('/api/availability', { signal });
    if (!response.ok) throw new Error('Availability could not be loaded.');

    const data = await response.json();
    if (request.signal.aborted) return;
    const options = { timeZone: data.timeZone };
    calendar = {
      day: new Intl.DateTimeFormat('en-CA', { ...options, dateStyle: 'short' }),
      fullDate: new Intl.DateTimeFormat('en-LK', { ...options, dateStyle: 'full' }),
      weekday: new Intl.DateTimeFormat('en-LK', { ...options, weekday: 'short' }),
      date: new Intl.DateTimeFormat('en-LK', { ...options, day: 'numeric', month: 'short' }),
      time: new Intl.DateTimeFormat('en-GB', { ...options, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }),
    };
    rooms = data.rooms;
    inventory = data.slots.map((slot) => ({
      ...slot,
      localDay: calendar.day.format(new Date(slot.startsAt)),
    }));
    const currentFilter = roomFilter.value;
    roomFilter.replaceChildren(new Option('All rooms', ''));
    for (const room of rooms) roomFilter.add(new Option(room.name, room.id));
    if (rooms.some((room) => room.id === currentFilter)) roomFilter.value = currentFilter;
    roomFilter.disabled = false;

    renderDates();
    renderSchedule();
    availabilityError.hidden = true;
    if (document.activeElement === reloadButton) focusSchedule();
    reloadButton.hidden = true;
  } catch {
    if (request.signal.aborted) return;
    availabilityError.textContent = 'Availability could not be refreshed. Try loading it again.';
    availabilityError.hidden = false;
    availabilityAnnouncement.textContent = availabilityError.textContent;
    reloadButton.hidden = false;
    if (!calendar) scheduleStatus.hidden = true;
  } finally {
    if (availabilityRequest === request) {
      availabilityRequest = undefined;
      reloadButton.setAttribute('aria-disabled', 'false');
    }
  }
}

function renderDates() {
  const firstSlotByDay = new Map();
  for (const slot of inventory) {
    if (!firstSlotByDay.has(slot.localDay)) firstSlotByDay.set(slot.localDay, slot);
  }
  if (!firstSlotByDay.has(selectedDate)) selectedDate = firstSlotByDay.keys().next().value;

  const focusedDay = dates.contains(document.activeElement) ? document.activeElement.dataset.day : undefined;
  dates.replaceChildren();
  for (const [day, slot] of firstSlotByDay) {
    const date = new Date(slot.startsAt);
    const button = element('button', 'date-button');
    button.type = 'button';
    button.dataset.day = day;
    button.setAttribute('aria-pressed', String(day === selectedDate));
    button.append(element('span', 'weekday', calendar.weekday.format(date)), element('strong', '', calendar.date.format(date)));
    button.addEventListener('click', () => {
      selectedDate = day;
      for (const control of dates.children) control.setAttribute('aria-pressed', String(control === button));
      renderSchedule();
    });
    dates.append(button);
    if (focusedDay === day) button.focus();
  }
  if (focusedDay && document.activeElement === document.body) {
    (dates.querySelector('[aria-pressed="true"]') ?? roomFilter).focus();
  }
}

function renderSchedule() {
  const filteredRooms = rooms.filter((room) => !roomFilter.value || room.id === roomFilter.value);
  const visibleSlots = inventory.filter((slot) => slot.localDay === selectedDate);
  const focusedSlot = slots.contains(document.activeElement) ? document.activeElement.dataset.id : undefined;
  slots.replaceChildren();
  let availableCount = 0;

  for (const room of filteredRooms) {
    const roomSlots = visibleSlots.filter((slot) => slot.roomId === room.id);
    if (!roomSlots.length) continue;

    const row = element('section', 'room');
    const heading = element('div', 'room-heading');
    heading.append(element('h3', '', room.name), element('p', '', `${room.location} · ${room.capacity} seats`));
    const group = element('div', 'time-group');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', `Times for ${room.name}`);

    for (const slot of roomSlots) {
      const button = element('button', 'time-button');
      button.type = 'button';
      button.dataset.id = slot.id;
      button.disabled = !slot.available;
      const end = calendar.time.format(new Date(slot.endsAt));
      const time = calendar.time.format(new Date(slot.startsAt));
      const state = slot.available ? '' : ', booked';
      button.setAttribute('aria-label', time + '–' + end + ', ' + room.name + state);
      button.append(element('span', '', time));
      if (slot.available) availableCount++;
      else button.append(element('small', '', 'Booked'));
      button.addEventListener('click', () => {
        if (bookingPending || unconfirmedAttempt) return;
        showMessage('');
        receipt.hidden = true;
        setSelection(slot);
        customerName.focus();
      });
      group.append(button);
    }
    row.append(heading, group);
    slots.append(row);
  }

  scheduleStatus.hidden = slots.childElementCount > 0;
  scheduleStatus.textContent = 'No times are scheduled for this selection.';
  const dateLabel = visibleSlots[0] && calendar.fullDate.format(new Date(visibleSlots[0].startsAt));
  const roomLabel = roomFilter.value ? filteredRooms[0]?.name : 'all rooms';
  const timesLabel = availableCount === 1 ? 'time' : 'times';
  availabilityAnnouncement.textContent = dateLabel
    ? availableCount + ' available ' + timesLabel + ' for ' + roomLabel + ' on ' + dateLabel + '.'
    : scheduleStatus.textContent;
  const current = visibleSlots.find((slot) => slot.id === selectedSlot?.id && slot.available
    && filteredRooms.some((room) => room.id === slot.roomId));
  setSelection(current);
  if (focusedSlot) focusSchedule(focusedSlot);
}

function reflectUnavailableSlot(slotId, reason) {
  const slot = inventory.find((item) => item.id === slotId);
  if (!slot) return;

  if (reason === 'slot_taken') {
    slot.available = false;
  } else if (['slot_withdrawn', 'slot_elapsed', 'slot_not_found'].includes(reason)) {
    inventory = inventory.filter((item) => item.id !== slotId);
    renderDates();
  } else {
    return;
  }
  renderSchedule();
}

function setSelection(slot) {
  selectedSlot = slot;
  changeTime.hidden = !slot;
  for (const button of slots.querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(button.dataset.id === slot?.id));
  }
  const room = rooms.find((item) => item.id === slot?.roomId);
  if (slot && room) {
    selection.replaceChildren(element('strong', '', room.name), element('span', '', formatSlot(slot)));
  } else {
    selection.textContent = unconfirmedAttempt
      ? 'Resolve the saved booking attempt to select another time.'
      : 'Select an available time to continue.';
  }

  updateBookingControls();
}

function focusSchedule(slotId) {
  const available = [...slots.querySelectorAll('button:not(:disabled)')];
  const target = available.find((button) => button.dataset.id === slotId)
    ?? available[0] ?? dates.querySelector('[aria-pressed="true"]') ?? roomFilter;
  target.focus();
}

function reserve(event) {
  event.preventDefault();
  if (!selectedSlot || bookingPending || unconfirmedAttempt) return;
  const name = customerName.value.trim();
  if (!name) {
    const message = 'Enter your name to confirm the booking.';
    customerName.setAttribute('aria-invalid', 'true');
    nameError.hidden = false;
    nameError.textContent = message;
    bookingAnnouncement.textContent = message;
    customerName.focus();
    return;
  }

  const key = Array.from(crypto.getRandomValues(new Uint8Array(24)),
    (byte) => byte.toString(16).padStart(2, '0')).join('');
  const roomName = rooms.find((room) => room.id === selectedSlot.roomId).name;
  sendAttempt({ key, name, slotId: selectedSlot.id, roomName, slotLabel: formatSlot(selectedSlot) });
}

async function sendAttempt(attempt) {
  if (bookingPending) return;
  const { key, name, slotId, roomName, slotLabel } = attempt;
  const initiator = document.activeElement;
  const stillFocused = () => initiator !== document.body && document.activeElement === initiator;
  let returnToSchedule = false;
  let refreshAvailability = false;
  bookingPending = true;
  updateBookingControls();
  showMessage(unconfirmedAttempt ? 'Checking your booking…' : 'Confirming your booking…');
  receipt.hidden = true;

  try {
    if (!Object.hasOwn(attempt, 'owner')) {
      const context = await fetch('/api/bookings/context', { signal: AbortSignal.timeout(10_000) });
      const identity = await context.json();
      if (!context.ok && typeof identity?.message === 'string') {
        showMessage(identity.message, true);
        if (stillFocused()) bookingMessage.focus();
        return;
      }
      if (!context.ok || (identity?.owner !== null && typeof identity?.owner !== 'string')) {
        throw new Error('Booking identity unavailable.');
      }
      attempt = { ...attempt, owner: identity.owner };
    }
    storeAttempt(attempt);
    const response = await fetch('/api/bookings/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify({ slotId, name, bookingOwner: attempt.owner }),
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status >= 500 || response.status === 429) throw new Error('Booking response can be retried.');

    const data = await response.json();
    if (response.ok ? typeof data?.id !== 'string' || data.slotId !== slotId : typeof data?.message !== 'string') {
      throw new Error('Unexpected booking response.');
    }

    if (['booking_owner_changed', 'sign_in_required', 'email_verification_required'].includes(data.error)) {
      const message = data.error === 'booking_owner_changed'
        ? attempt.owner === null ? 'Sign out to retry the original guest booking.' : 'Sign in to the original account to retry this booking.'
        : data.message;
      showRetry(attempt, message);
      if (stillFocused()) retryBooking.focus();
      return;
    }
    if (data.error === 'not_found') throw new Error('The booking submission endpoint is temporarily unavailable.');

    const shouldRestoreFocus = stillFocused();
    clearAttempt();

    if (!response.ok) {
      showMessage(data.message, true);
      if (response.status === 404 || response.status === 409) {
        returnToSchedule = shouldRestoreFocus;
        if (returnToSchedule) scheduleTitle.focus();
        reflectUnavailableSlot(slotId, data.error);
        if (selectedSlot?.id === slotId) setSelection(undefined);
        refreshAvailability = true;
      } else if (shouldRestoreFocus) {
        bookingMessage.focus();
      }
      return;
    }

    if (data.cancelledAt) {
      showMessage(`The original booking for ${roomName} on ${slotLabel} was cancelled.`);
    } else {
      showMessage(`Booked ${roomName} for ${slotLabel}.`);
    }
    bookingId.textContent = data.id;
    receipt.hidden = false;
    if (shouldRestoreFocus) receipt.focus();
    if (!data.cancelledAt) reflectUnavailableSlot(slotId, 'slot_taken');
    if (selectedSlot?.id === slotId) setSelection(undefined);
    refreshAvailability = true;
  } catch {
    if (Object.hasOwn(attempt, 'owner')) {
      showRetry(attempt, `We couldn't confirm your booking for ${roomName} on ${slotLabel}. Retry to get the result.`);
      if (stillFocused()) retryBooking.focus();
    } else {
      showMessage('We could not check your account for this booking. Try again.', true);
      if (stillFocused()) bookingMessage.focus();
    }
  } finally {
    bookingPending = false;
    updateBookingControls();
    if (returnToSchedule && document.activeElement === scheduleTitle) focusSchedule();
    if (refreshAvailability) void loadAvailability();
  }
}

function showRetry(attempt, message) {
  unconfirmedAttempt = attempt;
  retryPanel.hidden = false;
  showMessage(message, true);
}

function readSavedAttempt() {
  try {
    const attempt = JSON.parse(sessionStorage.getItem(attemptStorageKey));
    if (attempt && typeof attempt.key === 'string' && /^[a-f0-9]{48}$/.test(attempt.key)
      && [attempt.name, attempt.slotId, attempt.roomName, attempt.slotLabel].every((value) =>
        typeof value === 'string' && value.length > 0 && value.length <= 160)
      && (attempt.owner === null || (typeof attempt.owner === 'string' && /^[a-f0-9-]{36}$/.test(attempt.owner)))) {
      return attempt;
    }
  } catch {
    // Storage can be unavailable. Same-page retries still work.
  }
}

function storeAttempt(attempt) {
  try {
    if (attempt) sessionStorage.setItem(attemptStorageKey, JSON.stringify(attempt));
    else sessionStorage.removeItem(attemptStorageKey);
  } catch {
    // The current page can continue when storage is unavailable.
  }
}

function clearAttempt() {
  storeAttempt();
  unconfirmedAttempt = undefined;
  retryPanel.hidden = true;
  setSelection(selectedSlot);
}

function updateBookingControls() {
  const locked = bookingPending || Boolean(unconfirmedAttempt);
  submit.disabled = !selectedSlot;
  submit.setAttribute('aria-disabled', String(locked));
  changeTime.setAttribute('aria-disabled', String(locked));
  for (const button of slots.querySelectorAll('button:not(:disabled)')) {
    button.setAttribute('aria-disabled', String(locked));
  }
  submit.textContent = bookingPending && !unconfirmedAttempt ? 'Confirming…' : 'Confirm booking';
  retryBooking.setAttribute('aria-disabled', String(bookingPending));
  forgetRetry.setAttribute('aria-disabled', String(bookingPending));
  retryBooking.textContent = bookingPending ? 'Retrying…' : 'Retry booking';
}

function formatSlot(slot) {
  const start = new Date(slot.startsAt);
  const end = new Date(slot.endsAt);
  return `${calendar.weekday.format(start)}, ${calendar.date.format(start)} · ${calendar.time.format(start)}–${calendar.time.format(end)}`;
}

function showMessage(message, error = false) {
  bookingMessage.textContent = message;
  bookingAnnouncement.textContent = message;
  bookingMessage.hidden = !message;
  bookingMessage.classList.toggle('error', error);
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
