const management = document.querySelector('#room-management');
const roomList = document.querySelector('#operator-rooms');
const empty = document.querySelector('#room-empty');
const form = document.querySelector('#room-editor');
const editorTitle = document.querySelector('#room-editor-title');
const nameField = document.querySelector('#room-name');
const locationField = document.querySelector('#room-location');
const capacityField = document.querySelector('#room-capacity');
const save = document.querySelector('#save-room');
const newRoom = document.querySelector('#new-room');
const signIn = document.querySelector('#operator-sign-in');
const reload = document.querySelector('#reload-rooms');
const status = document.querySelector('#operator-status');
const lookupForm = document.querySelector('#booking-lookup');
const referenceField = document.querySelector('#booking-lookup-reference');
const lookupButton = document.querySelector('#lookup-booking');
const lookupStatus = document.querySelector('#booking-lookup-status');
const lookupResult = document.querySelector('#booking-lookup-result');
const resultTitle = document.querySelector('#booking-lookup-room');
const slotTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Colombo', dateStyle: 'medium', timeStyle: 'short', hourCycle: 'h23',
});
const bookingStatuses = {
  upcoming: 'Upcoming',
  in_progress: 'In progress',
  completed: 'Completed',
  cancelled: 'Cancelled',
};

let rooms = [];
let selectedRoom;
let lookupRequest;

form.addEventListener('submit', saveRoom);
lookupForm.addEventListener('submit', lookupBooking);
referenceField.addEventListener('input', clearLookup);
newRoom.addEventListener('click', () => editRoom(undefined, true));
reload.addEventListener('click', loadRooms);
await loadRooms();

async function loadRooms() {
  reload.hidden = true;
  showStatus('Loading rooms…');
  try {
    const result = await fetch('/api/operator/rooms');
    const data = await readResult(result);
    rooms = data.rooms;
    renderRooms();
    if (selectedRoom) editRoom(rooms.find(({ id }) => id === selectedRoom.id), false);
    management.hidden = false;
    showStatus('');
  } catch (error) {
    showStatus(error.message, true);
    reload.hidden = !signIn.hidden || error.status === 403;
  }
}

function renderRooms() {
  const sorted = [...rooms].sort((left, right) => left.name.localeCompare(right.name) || left.location.localeCompare(right.location));
  roomList.replaceChildren(...sorted.map((room) => {
    const row = document.createElement('li');
    const label = document.createElement('strong');
    const details = document.createElement('p');
    const button = document.createElement('button');
    label.textContent = room.name;
    details.textContent = `${room.location} · ${room.capacity} seats`;
    button.className = 'text-button';
    button.type = 'button';
    button.textContent = 'Edit';
    button.setAttribute('aria-label', `Edit ${room.name}, ${room.location}`);
    button.addEventListener('click', () => editRoom(room, true));
    const schedule = document.createElement('a');
    schedule.href = `/operator/schedule?room=${encodeURIComponent(room.id)}`;
    schedule.className = 'text-button';
    schedule.textContent = 'Schedule';
    schedule.setAttribute('aria-label', `Schedule for ${room.name}, ${room.location}`);
    const actions = document.createElement('div');
    actions.className = 'account-actions';
    actions.append(button, schedule);
    row.append(label, details, actions);
    return row;
  }));
  empty.hidden = rooms.length > 0;
}

function editRoom(room, focus) {
  selectedRoom = room;
  editorTitle.textContent = room ? 'Edit room' : 'Add a room';
  nameField.value = room?.name ?? '';
  locationField.value = room?.location ?? '';
  capacityField.value = room?.capacity ?? '';
  if (focus) {
    showStatus('');
    nameField.focus();
  }
}

async function saveRoom(event) {
  event.preventDefault();
  setPending(true);
  reload.hidden = true;
  showStatus('Saving room…');
  try {
    const endpoint = selectedRoom ? `/api/operator/rooms/${selectedRoom.id}` : '/api/operator/rooms';
    const result = await fetch(endpoint, {
      method: selectedRoom ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: nameField.value, location: locationField.value, capacity: capacityField.valueAsNumber }),
      signal: AbortSignal.timeout(15_000),
    });
    const { room } = await readResult(result);
    rooms = [...rooms.filter(({ id }) => id !== room.id), room];
    renderRooms();
    editRoom(room, false);
    showStatus(`${room.name} saved.`);
  } catch (error) {
    if (!error.status || error.status >= 500) {
      showStatus('The room save could not be confirmed. Reload rooms to check the result.', true);
      reload.hidden = false;
    } else {
      showStatus(error.message, true);
    }
  } finally {
    setPending(false);
    if (!management.hidden) save.focus();
  }
}

async function readResult(response) {
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      const focusedInManagement = management.contains(document.activeElement);
      management.hidden = true;
      signIn.hidden = response.status !== 401;
      clearLookup();
      showStatus(data.message, true);
      if (focusedInManagement) (signIn.hidden ? document.querySelector('#operator-title') : signIn).focus();
    }
    throw Object.assign(new Error(data.message), { status: response.status });
  }
  signIn.hidden = true;
  return data;
}

async function lookupBooking(event) {
  event.preventDefault();
  if (lookupRequest) return;
  clearLookup();
  const request = new AbortController();
  lookupRequest = request;
  lookupButton.setAttribute('aria-disabled', 'true');
  lookupStatus.textContent = 'Looking up booking…';

  try {
    const response = await fetch('/api/operator/bookings/lookup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reference: referenceField.value.trim() }),
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]),
    });
    if (request.signal.aborted) return;
    const { booking } = await readResult(response);
    if (request.signal.aborted) return;
    resultTitle.textContent = booking.room;
    document.querySelector('#booking-lookup-location').textContent = booking.location;
    document.querySelector('#booking-lookup-time').textContent =
      slotTime.formatRange(new Date(booking.startsAt), new Date(booking.endsAt)) + ' SLST';
    document.querySelector('#booking-lookup-state').textContent = bookingStatuses[booking.status];
    document.querySelector('#booking-lookup-id').textContent = booking.id;
    lookupResult.hidden = false;
    if (lookupForm.contains(document.activeElement)) resultTitle.focus();
    lookupStatus.textContent = 'Booking found.';
  } catch (error) {
    if (request.signal.aborted) return;
    lookupStatus.textContent = error.status && error.status < 500
      ? error.message : 'Couldn’t look up the booking. Try again.';
  } finally {
    if (lookupRequest === request) {
      lookupRequest = undefined;
      lookupButton.setAttribute('aria-disabled', 'false');
    }
  }
}

function clearLookup() {
  lookupRequest?.abort();
  lookupRequest = undefined;
  lookupButton.setAttribute('aria-disabled', 'false');
  lookupStatus.textContent = '';
  lookupResult.hidden = true;
}

function setPending(pending) {
  for (const control of [...form.elements, newRoom, ...roomList.querySelectorAll('button')]) {
    control.disabled = pending;
  }
}

function showStatus(message, error = false) {
  status.textContent = message;
  status.hidden = !message;
  status.classList.toggle('error', error);
}
