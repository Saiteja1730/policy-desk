const form = document.getElementById('login-form');
const status = document.getElementById('status');
form.addEventListener('submit', async event => {
  event.preventDefault();
  const button = document.getElementById('signin');
  button.disabled = true;
  status.textContent = 'Signing in…';
  try {
    const response = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: form.username.value.trim(), password: form.password.value }),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) { status.textContent = result.error || 'Sign-in failed.'; return; }
    window.location.assign('/');
  } catch {
    status.textContent = 'Could not reach the server. Check that it is running.';
  } finally { button.disabled = false; }
});
