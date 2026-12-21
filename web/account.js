const authPanel = document.querySelector('#auth-panel');
const historyPanel = document.querySelector('#history-panel');
const authTitle = document.querySelector('#auth-title');
const form = document.querySelector('#credentials');
const submit = document.querySelector('#submit-credentials');
const toggle = document.querySelector('#toggle-auth');
const forgotPassword = document.querySelector('#forgot-password');
const nameField = document.querySelector('#display-name');
const emailField = document.querySelector('#account-email');
const passwordField = document.querySelector('#password');
const passwordHint = document.querySelector('#password-hint');
const identity = document.querySelector('#account-identity');
const history = document.querySelector('#booking-history');
const emptyHistory = document.querySelector('#history-empty');
const historyFilter = document.querySelector('#history-filter');
const historyView = document.querySelector('#history-view');
const loadMoreBookings = document.querySelector('#load-more-bookings');
const status = document.querySelector('#account-status');
const announcement = document.querySelector('#account-announcement');
const reload = document.querySelector('#reload-account');
const signOut = document.querySelector('#sign-out');
const operatorLink = document.querySelector('#operator-link');
const cancelDialog = document.querySelector('#cancel-dialog');
const cancelDescription = document.querySelector('#cancel-description');
const historyTitle = document.querySelector('#history-title');
const verification = document.querySelector('#email-verification');
const verificationNote = document.querySelector('#verification-note');
const verificationSignIn = document.querySelector('#verification-sign-in');
const sendVerification = document.querySelector('#send-verification');
const confirmVerification = document.querySelector('#confirm-verification');

const date = new Intl.DateTimeFormat('en-LK', { timeZone: 'Asia/Colombo', dateStyle: 'medium' });
const time = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Colombo', timeStyle: 'short', hourCycle: 'h23' });
const bookingStatuses = {
  upcoming: 'Upcoming',
  in_progress: 'In progress',
  completed: 'Completed',
  cancelled: 'Cancelled',
};
const emptyMessages = {
  all: 'You don’t have any bookings yet.',
  active: 'You don’t have any current or upcoming bookings.',
  past: 'You don’t have any past bookings.',
  cancelled: 'You don’t have any cancelled bookings.',
};

let registering = false;
let recoveryAvailable = false;
let selectedCancellation;
let cancellationPending = false;
let displayedView = 'all';
let nextBefore = null;
let historyRequest;
let verificationToken = takeTokenFromLink();

reload.addEventListener('click', loadAccount);
toggle.addEventListener('click', () => setMode(!registering));
form.addEventListener('submit', submitCredentials);
signOut.addEventListener('click', endSession);
historyView.addEventListener('change', () => changeHistory());
loadMoreBookings.addEventListener('click', () => changeHistory(true));
sendVerification.addEventListener('click', () => verifyAddress('POST', {}));
confirmVerification.addEventListener('click', () => verifyAddress('PUT', { token: verificationToken }));
window.addEventListener('hashchange', () => {
  const token = takeTokenFromLink();
  if (token) {
    verificationToken = token;
    loadAccount();
  }
});
cancelDialog.addEventListener('cancel', (event) => {
  event.preventDefault();
  closeCancellation(false);
});
cancelDialog.querySelector('form').addEventListener('submit', (event) => {
  event.preventDefault();
  closeCancellation(event.submitter?.value === 'confirm');
});
await loadAccount();

async function loadAccount() {
  if (reload.getAttribute('aria-disabled') === 'true' || cancellationPending) return;
  reload.setAttribute('aria-disabled', 'true');
  showStatus('Loading account…');
  try {
    const response = await fetch('/api/account');
    const { customer, passwordResetAvailable } = await readResponse(response);
    recoveryAvailable = Boolean(passwordResetAvailable);
    if (customer) {
      await showAccount(customer);
    } else {
      showSignedOut();
    }
    if (document.activeElement === reload) (customer ? historyTitle : emailField).focus();
    reload.hidden = true;
    showStatus('');
  } catch (error) {
    showStatus(error.message, true);
    reload.hidden = false;
  } finally {
    reload.setAttribute('aria-disabled', 'false');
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
  forgotPassword.hidden = registering || !recoveryAvailable;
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
  if (submit.getAttribute('aria-disabled') === 'true') return;
  submit.setAttribute('aria-disabled', 'true');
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
    reload.hidden = false;
    await showAccount(customer);
    reload.hidden = true;
    showStatus('');
  } catch (error) {
    showStatus(error.message, true);
  } finally {
    submit.setAttribute('aria-disabled', 'false');
    toggle.disabled = false;
  }
}

async function showAccount(customer) {
  const verified = Boolean(customer.emailVerifiedAt);
  const blocked = customer.emailVerificationRequired && !verified;
  historyTitle.textContent = blocked ? 'Your account' : 'Booking history';
  identity.textContent = customer.email;
  operatorLink.hidden = customer.role !== 'operator' || blocked;
  historyPanel.hidden = false;
  if (authPanel.contains(document.activeElement)) historyTitle.focus();
  authPanel.hidden = true;
  renderVerification(customer, verified, blocked);

  if (blocked) {
    clearHistory();
    return;
  }

  await loadHistory(displayedView);
}

async function changeHistory(append = false) {
  if (cancellationPending || selectedCancellation || signOut.getAttribute('aria-disabled') === 'true') {
    historyView.value = displayedView;
    return;
  }
  if (append && (historyRequest || nextBefore === null)) return;
  try {
    if (await loadHistory(historyView.value, append)) {
      showStatus(history.childElementCount ? (append ? 'More bookings loaded.' : 'Booking history updated.') : emptyMessages[displayedView]);
    }
  } catch (error) {
    historyView.value = displayedView;
    showStatus(error.message, true);
  }
}

async function loadHistory(view, append = false) {
  historyRequest?.abort();
  const request = new AbortController();
  historyRequest = request;
  history.setAttribute('aria-busy', 'true');
  loadMoreBookings.setAttribute('aria-disabled', 'true');
  const query = new URLSearchParams({ view });
  if (append) query.set('before', nextBefore);
  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]);
    const response = await fetch('/api/bookings?' + query, { signal });
    const { bookings, nextBefore: next } = await readResponse(response);
    if (request.signal.aborted) return false;
    const rows = bookings.map(bookingRow);
    if (append) {
      history.append(...rows);
      if (document.activeElement === loadMoreBookings) (rows[0]?.querySelector('h3') ?? historyTitle).focus();
    } else {
      history.replaceChildren(...rows);
    }
    displayedView = view;
    historyView.value = view;
    nextBefore = next;
    historyFilter.hidden = false;
    loadMoreBookings.hidden = nextBefore === null;
    renderEmptyHistory();
    return true;
  } catch (error) {
    if (request.signal.aborted) return false;
    if (error.code === 'sign_in_required') {
      showSignedOut();
      throw new Error('Sign in again to see your bookings.');
    }
    if (error instanceof TypeError || error.name === 'TimeoutError') {
      throw new Error(append ? 'Couldn’t load more bookings. Try again.' : 'Couldn’t load booking history. Try again.');
    }
    throw error;
  } finally {
    if (historyRequest === request) {
      historyRequest = undefined;
      loadMoreBookings.setAttribute('aria-disabled', 'false');
      history.setAttribute('aria-busy', 'false');
    }
  }
}

function renderEmptyHistory() {
  emptyHistory.textContent = emptyMessages[displayedView];
  emptyHistory.hidden = history.childElementCount > 0;
}

function clearHistory() {
  historyRequest?.abort();
  historyRequest = undefined;
  displayedView = 'all';
  historyView.value = displayedView;
  nextBefore = null;
  historyFilter.hidden = true;
  loadMoreBookings.hidden = true;
  loadMoreBookings.setAttribute('aria-disabled', 'false');
  history.setAttribute('aria-busy', 'false');
  history.replaceChildren();
  emptyHistory.hidden = true;
}

function renderVerification(customer, verified, blocked) {
  verification.hidden = !customer.emailVerificationAvailable && !blocked && !verificationToken;
  sendVerification.hidden = verified || !customer.emailVerificationAvailable;
  confirmVerification.hidden = verified || !verificationToken;
  if (verified) {
    verificationNote.textContent = 'Email verified.';
  } else if (verificationToken) {
    verificationNote.textContent = 'Confirm that this is the account that requested the link.';
  } else if (blocked && !customer.emailVerificationAvailable) {
    verificationNote.textContent = 'Email verification is currently unavailable. Try again later.';
  } else {
    verificationNote.textContent = blocked
      ? 'Verify your email before booking with this account.'
      : 'Verify the email address associated with this account.';
  }
}

function takeTokenFromLink() {
  const token = new URLSearchParams(window.location.hash.slice(1)).get('verify');
  if (token !== null) window.history.replaceState(null, '', window.location.pathname + window.location.search);
  return token;
}

async function verifyAddress(method, body) {
  sendVerification.disabled = true;
  confirmVerification.disabled = true;
  signOut.disabled = true;
  showStatus(method === 'POST' ? 'Requesting verification link…' : 'Verifying email…');
  try {
    const response = await fetch('/api/account/email-verification', {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (response.status === 401) showSignedOut();
    const data = await readResponse(response);
    if (data.customer) {
      verificationToken = null;
      await showAccount(data.customer);
      showStatus('Email verified. You can now use this account to book.');
    } else if (data.status === 'already_verified') {
      await loadAccount();
      showStatus('This email is already verified.');
    } else {
      showStatus('Verification link requested. Open the link to continue.');
    }
  } catch (error) {
    showStatus(error.message, true);
  } finally {
    sendVerification.disabled = false;
    confirmVerification.disabled = false;
    signOut.disabled = false;
  }
}

async function endSession() {
  if (signOut.getAttribute('aria-disabled') === 'true') return;
  signOut.setAttribute('aria-disabled', 'true');
  showStatus('Signing out…');
  try {
    const response = await fetch('/api/session', { method: 'DELETE' });
    if (response.status !== 204) await readResponse(response);
    showSignedOut();
    showStatus('Signed out.');
  } catch (error) {
    showStatus(error.message, true);
  } finally {
    signOut.setAttribute('aria-disabled', 'false');
  }
}

function showSignedOut() {
  const focusWasInHistory = historyPanel.contains(document.activeElement);
  clearHistory();
  identity.textContent = '';
  operatorLink.hidden = true;
  historyPanel.hidden = true;
  authPanel.hidden = false;
  verificationSignIn.hidden = !verificationToken;
  setMode(false);
  if (focusWasInHistory) emailField.focus();
}

function bookingRow(booking) {
  const row = document.createElement('li');
  row.dataset.bookingId = booking.id;
  const heading = document.createElement('div');
  heading.className = 'booking-heading';
  const title = document.createElement('h3');
  title.tabIndex = -1;
  const badge = document.createElement('span');
  badge.className = 'booking-status';
  const schedule = document.createElement('p');
  const reference = document.createElement('p');
  badge.id = 'booking-status-' + booking.id;
  schedule.id = 'booking-time-' + booking.id;
  reference.id = 'booking-reference-' + booking.id;
  title.setAttribute('aria-describedby', [badge.id, schedule.id, reference.id].join(' '));
  const start = new Date(booking.startsAt);
  const end = new Date(booking.endsAt);
  title.textContent = booking.room;
  schedule.textContent = `${date.format(start)} · ${time.format(start)}–${time.format(end)} SLST`;
  reference.textContent = `Reference ${booking.id}`;
  badge.textContent = bookingStatuses[booking.status];
  heading.append(title, badge);
  row.append(heading, schedule, reference);
  if (booking.status === 'upcoming') {
    const action = document.createElement('button');
    action.type = 'button';
    action.className = 'text-button cancel-booking';
    action.textContent = 'Cancel booking';
    action.setAttribute('aria-label', `Cancel booking for ${booking.room}, ${schedule.textContent}`);
    action.addEventListener('click', () => {
      if (selectedCancellation || cancellationPending || historyRequest || signOut.getAttribute('aria-disabled') === 'true') return;
      selectedCancellation = { booking, action, badge, title };
      cancelDescription.textContent = booking.room + ' · ' + schedule.textContent + '. '
        + reference.textContent + '. Cancelling frees this time for someone else.';
      action.focus();
      cancelDialog.showModal();
    });
    row.append(action);
  }
  return row;
}

function closeCancellation(confirmed) {
  const selection = selectedCancellation;
  selectedCancellation = undefined;
  cancelDialog.close();
  if (!selection) return;
  selection.action.focus();
  if (confirmed) cancelBooking(selection);
}

async function cancelBooking({ booking, action, badge, title }) {
  setCancellationPending(true);
  showStatus('Cancelling booking…');
  const retryMessage = 'We couldn’t confirm your cancellation. Choose Cancel booking again to check the result.';
  try {
    const response = await fetch(`/api/bookings/${encodeURIComponent(booking.id)}/cancellation`, {
      method: 'PUT',
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 401) {
      showSignedOut();
      showStatus('Your session ended. Sign in again to manage your bookings.', true);
      return;
    }
    if (response.status === 429 || response.status >= 500) {
      showStatus(retryMessage, true);
      return;
    }

    await readResponse(response);
    if (displayedView === 'active') {
      if (document.activeElement === action) historyTitle.focus();
      action.closest('li').remove();
      renderEmptyHistory();
      showStatus('Booking cancelled. Find it under Cancelled.');
    } else {
      markCancellationResult(action, badge, title, 'Cancelled');
      showStatus('Booking cancelled.');
    }
  } catch (error) {
    if (error.code === 'booking_started') markCancellationResult(action, badge, title, 'Started');
    if (error.name === 'TimeoutError' || error instanceof TypeError || error instanceof SyntaxError) {
      showStatus(retryMessage, true);
    } else {
      showStatus(error.message, true);
    }
  } finally {
    setCancellationPending(false);
  }
}

function markCancellationResult(action, badge, title, label) {
  badge.textContent = label;
  if (document.activeElement === action) title.focus();
  action.remove();
}

function setCancellationPending(pending) {
  cancellationPending = pending;
  signOut.setAttribute('aria-disabled', String(pending));
  history.setAttribute('aria-busy', String(pending));
  historyView.setAttribute('aria-disabled', String(pending));
  loadMoreBookings.setAttribute('aria-disabled', String(pending));
  for (const button of history.querySelectorAll('.cancel-booking')) {
    button.setAttribute('aria-disabled', String(pending));
  }
}

async function readResponse(response) {
  const data = await response.json();
  if (response.status === 429 && data.error === 'sign_in_throttled') {
    const seconds = Number(response.headers.get('Retry-After'));
    if (Number.isFinite(seconds) && seconds > 0) {
      const minutes = Math.ceil(seconds / 60);
      const unit = minutes === 1 ? 'minute' : 'minutes';
      throw new Error(`Too many sign-in attempts. Try again in about ${minutes} ${unit}.`);
    }
  }
  if (!response.ok) {
    const error = new Error(data.message ?? 'The request failed. Try again.');
    error.code = data.error;
    throw error;
  }
  return data;
}

function showStatus(message, error = false) {
  status.textContent = message;
  announcement.textContent = message;
  status.hidden = !message;
  status.classList.toggle('error', error);
}
