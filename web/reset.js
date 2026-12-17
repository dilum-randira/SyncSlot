const requestForm = document.querySelector('#request-reset');
const passwordForm = document.querySelector('#change-password');
const email = document.querySelector('#recovery-email');
const password = document.querySelector('#new-password');
const confirmation = document.querySelector('#confirm-password');
const title = document.querySelector('#recovery-title');
const status = document.querySelector('#reset-status');
const announcement = document.querySelector('#reset-announcement');
const signIn = document.querySelector('#recovery-sign-in');
const restart = document.querySelector('#restart-recovery');

let resetToken;
let pending = false;
readLink();
window.addEventListener('hashchange', readLink);
restart.addEventListener('click', () => {
  if (pending) return;
  showForm(null);
  email.focus();
});

requestForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  await submit(requestForm, 'POST', { email: email.value }, () => {
    showStatus('If the address belongs to a verified account, a reset link will be sent.');
  });
});

passwordForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (pending) return;
  if ([...password.value].length < 15 || new TextEncoder().encode(password.value).length > 256) {
    showStatus('Use at least 15 characters and up to 256 UTF-8 bytes.', true);
    password.focus();
    return;
  }
  if (confirmation.value !== password.value) {
    showStatus('The passwords do not match.', true);
    confirmation.focus();
    return;
  }
  await submit(passwordForm, 'PUT', { token: resetToken, password: password.value }, () => {
    const focused = document.activeElement;
    const returnToSignIn = passwordForm.contains(focused) || focused === restart;
    resetToken = null;
    passwordForm.reset();
    passwordForm.hidden = true;
    restart.hidden = true;
    title.textContent = 'Password changed';
    showStatus('Sign in with your new password. Your previous sessions have ended.');
    if (returnToSignIn) signIn.focus();
  });
});

function readLink() {
  const token = new URLSearchParams(window.location.hash.slice(1)).get('reset');
  if (token === null) {
    if (resetToken === undefined) showForm(null);
    return;
  }

  window.history.replaceState(null, '', window.location.pathname + window.location.search);
  const validLink = token && /^[0-9a-f]{64}$/.test(token);
  showForm(validLink ? token : null);
  if (!validLink) showStatus('This password reset link is invalid. Request a new one.', true);
}

function showForm(token) {
  const previousForm = resetToken ? passwordForm : requestForm;
  const focused = previousForm.contains(document.activeElement);
  resetToken = token;
  passwordForm.reset();
  requestForm.hidden = Boolean(token);
  passwordForm.hidden = !token;
  restart.hidden = !token;
  title.textContent = token ? 'Choose a new password' : 'Request a reset link';
  showStatus('');
  if (focused) (token ? password : email).focus();
}

async function submit(form, method, body, onSuccess) {
  if (pending) return;
  pending = true;
  const button = form.querySelector('button[type="submit"]');
  const tokenAtSubmit = resetToken;
  button.setAttribute('aria-disabled', 'true');
  restart.setAttribute('aria-disabled', 'true');
  form.setAttribute('aria-busy', 'true');
  showStatus(method === 'POST' ? 'Requesting a reset link…' : 'Changing your password…');
  try {
    const response = await fetch('/api/account/password-reset', {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.message ?? 'The request failed. Try again.');
    if (resetToken === tokenAtSubmit) onSuccess();
  } catch (error) {
    if (resetToken === tokenAtSubmit) showStatus(error.message, true);
  } finally {
    pending = false;
    button.setAttribute('aria-disabled', 'false');
    restart.setAttribute('aria-disabled', 'false');
    form.setAttribute('aria-busy', 'false');
  }
}

function showStatus(message, error = false) {
  status.textContent = message;
  announcement.textContent = message;
  status.hidden = !message;
  status.classList.toggle('error', error);
}
