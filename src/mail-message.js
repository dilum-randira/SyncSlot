const accountMessages = new Map([
  ['verify', { path: '/account', subject: 'Verify your SyncSlot email' }],
  ['reset', { path: '/reset', subject: 'Reset your SyncSlot password' }],
]);

const dotAtom = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/i;
const mailDomain = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

export function isMailAddress(address) {
  if (typeof address !== 'string' || address.length > 254 || address !== address.trim()) return false;
  const [local, domain, extra] = address.split('@');
  return Boolean(domain && extra === undefined && local.length <= 64 && dotAtom.test(local) && mailDomain.test(domain));
}

export function renderAccountMessage(publicUrl, { purpose, email, token, expiresAt }) {
  const { path, subject } = accountMessages.get(purpose);
  const link = new URL(path, publicUrl);
  link.hash = new URLSearchParams({ [purpose]: token }).toString();
  return { to: email, subject, link: link.href, expiresAt: new Date(expiresAt).toISOString() };
}
