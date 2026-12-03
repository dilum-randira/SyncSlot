const authPanel = document.querySelector('#auth-panel');
const historyPanel = document.querySelector('#history-panel');
const authTitle = document.querySelector('#auth-title');
const form = document.querySelector('#credentials');
const submit = document.querySelector('#submit-credentials');
const toggle = document.querySelector('#toggle-auth');
const nameField = document.querySelector('#display-name');
const emailField = document.querySelector('#account-email');
const passwordField = document.querySelector('#password');
const passwordHint = document.querySelector('#password-hint');
const identity = document.querySelector('#account-identity');
const history = document.querySelector('#booking-history');
const emptyHistory = document.querySelector('#history-empty');
const status = document.querySelector('#account-status');
const reload = document.querySelector('#reload-account');
const signOut = document.querySelector('#sign-out');

const date = new Intl.DateTimeFormat('en-LK', { timeZone: 'Asia/Colombo', dateStyle: 'medium' });
const time = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Colombo', timeStyle: 'short', hourCycle: 'h23' });
let registering = false;

reload.addEventListener('click', loadAccount);
toggle.addEventListener('click', () => setMode(!registering));
form.addEventListener('submit', submitCredentials);
signOut.addEventListener('click', endSession);
await loadAccount();

async function loadAccount() {
  reload.hidden = true;
  showStatus('Loading account…');
  try {
    const response = await fetch('/api/account');
    const { customer } = await readResponse(response);
    if (customer) {
      await showHistory(customer);
    } else {
      showSignedOut();
    }
    showStatus('');
  } catch (error) {
    showStatus(error.message, true);
    reload.hidden = false;
  }
}

function setMode(createAccount) {
  registering = createAccount;
  const label = registering ? 'Create account' : 'Sign in';
  authTitle.textContent = label;
  submit.textContent = label;
  toggle.textContent = registering ? 'Back to sign in' : 'Create an account';
  document.querySelector('#register-name').hidden = !registering;
  nameField.required = registering;
  passwordHint.hidden = !registering;
  passwordField.autocomplete = registering ? 'new-password' : 'current-password';
  if (registering) {
    passwordField.minLength = 15;
    passwordField.setAttribute('aria-describedby', 'password-hint');
  } else {
    passwordField.removeAttribute('minlength');
    passwordField.removeAttribute('aria-describedby');
  }
  passwordField.value = '';
  showStatus('');
}

async function submitCredentials(event) {
  event.preventDefault();
  submit.disabled = true;
  toggle.disabled = true;
  showStatus('Checking account…');
  try {
    const response = await fetch(registering ? '/api/account' : '/api/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: nameField.value, email: emailField.value, password: passwordField.value }),
    });
    const { customer } = await readResponse(response);
    form.reset();
    authPanel.hidden = true;
    reload.hidden = false;
    await showHistory(customer);
    reload.hidden = true;
    showStatus('');
  } catch (error) {
    showStatus(error.message, true);
  } finally {
    submit.disabled = false;
    toggle.disabled = false;
  }
}

async function showHistory(customer) {
  const response = await fetch('/api/bookings');
  if (response.status === 401) {
    showSignedOut();
    throw new Error('Sign in again to see your bookings.');
  }

  const { bookings } = await readResponse(response);
  history.replaceChildren(...bookings.map(bookingRow));
  emptyHistory.hidden = bookings.length > 0;
  identity.textContent = customer.email;
  authPanel.hidden = true;
  historyPanel.hidden = false;
}

async function endSession() {
  signOut.disabled = true;
  showStatus('Signing out…');
  try {
    const response = await fetch('/api/session', { method: 'DELETE' });
    if (response.status !== 204) await readResponse(response);
    showSignedOut();
    showStatus('Signed out.');
  } catch (error) {
    showStatus(error.message, true);
  } finally {
    signOut.disabled = false;
  }
}

function showSignedOut() {
  history.replaceChildren();
  identity.textContent = '';
  historyPanel.hidden = true;
  authPanel.hidden = false;
  setMode(false);
}

function bookingRow(booking) {
  const row = document.createElement('li');
  const title = document.createElement('strong');
  const schedule = document.createElement('p');
  const reference = document.createElement('p');
  const start = new Date(booking.startsAt);
  const end = new Date(booking.endsAt);
  title.textContent = booking.room;
  schedule.textContent = `${date.format(start)} · ${time.format(start)}–${time.format(end)} SLST`;
  reference.textContent = `Reference ${booking.id}`;
  row.append(title, schedule, reference);
  return row;
}

async function readResponse(response) {
  const data = await response.json();
  if (!response.ok) throw new Error(data.message ?? 'The request failed. Try again.');
  return data;
}

function showStatus(message, error = false) {
  status.textContent = message;
  status.hidden = !message;
  status.classList.toggle('error', error);
}
