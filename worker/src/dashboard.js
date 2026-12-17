export const ROUTING_DASHBOARD = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>BJBETA Render Pool</title>
  <style>
    :root { color-scheme: dark; font: 16px system-ui, sans-serif; background: #10131a; color: #eef2f8; }
    body { max-width: 920px; margin: 32px auto; padding: 0 16px; }
    h1 { margin-bottom: 4px; } p, small { color: #aab4c3; }
    form, .panel, article { background: #1b202b; border: 1px solid #343c4b; border-radius: 10px; padding: 16px; margin: 16px 0; }
    label { display: block; margin: 10px 0 4px; }
    input { box-sizing: border-box; width: 100%; padding: 10px; border-radius: 6px; border: 1px solid #465164; background: #10131a; color: inherit; }
    input[type="checkbox"] { width: auto; }
    button { margin: 12px 8px 0 0; padding: 9px 14px; border: 0; border-radius: 6px; cursor: pointer; background: #ed0714; color: white; }
    button.secondary { background: #394354; }
    [hidden] { display: none !important; }
    .row { display: flex; justify-content: space-between; gap: 12px; align-items: center; }
    progress { width: 100%; height: 14px; accent-color: #ed0714; }
    .muted { color: #aab4c3; } .error { color: #ff8585; } #services { margin-top: 20px; }
    @media (min-width: 640px) { .fields { display: grid; grid-template-columns: 1fr 2fr; gap: 0 12px; } }
  </style>
</head>
<body>
  <h1>BJBETA Render Pool</h1>
  <p>Usage is estimated from relay bytes. Set each service's baseline and cutoff from Render Metrics before enabling routing.</p>
  <form id="login-form" autocomplete="on">
    <h2>Admin login</h2>
    <label for="username">Username</label>
    <input id="username" name="username" autocomplete="username" required maxlength="128">
    <label for="password">Password</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required maxlength="1024">
    <button type="submit">Log in</button>
    <span id="login-status" role="status" class="muted"></span>
  </form>
  <main id="dashboard" hidden>
    <section class="panel">
      <div class="row">
        <span id="session-user"></span>
        <button id="logout" class="secondary" type="button">Log out</button>
      </div>
      <button id="load" type="button">Refresh services</button>
      <span id="status" role="status" class="muted"></span>
    </section>
    <form id="service-form">
      <h2>Add or update a Render service</h2>
      <div class="fields">
        <div><label for="service-id">Service ID</label><input id="service-id" required pattern="[a-zA-Z0-9_-]{2,40}" placeholder="render-main"></div>
        <div><label for="service-name">Display name</label><input id="service-name" required maxlength="80" placeholder="Main Render service"></div>
        <div style="grid-column:1/-1"><label for="service-url">HTTPS Render service URL</label><input id="service-url" type="url" required placeholder="https://service-name.onrender.com"></div>
        <div style="grid-column:1/-1"><label for="service-usage">Current month's Render usage (GB)</label><input id="service-usage" type="number" min="0" max="20" step="0.01" value="0" required></div>
        <div style="grid-column:1/-1"><label for="service-cutoff">Monthly routing cutoff (GB)</label><input id="service-cutoff" type="number" min="0.01" max="1000" step="0.01" value="4.5" required></div>
        <div style="grid-column:1/-1"><label><input id="service-failover-priority" type="checkbox" checked> Fresh account: prioritize only during playback failover</label></div>
      </div>
      <button type="submit">Save service</button>
    </form>
    <section id="services" aria-live="polite"></section>
  </main>
  <script>
    const status = document.querySelector('#status');
    const loginStatus = document.querySelector('#login-status');
    const loginForm = document.querySelector('#login-form');
    const dashboard = document.querySelector('#dashboard');
    const services = document.querySelector('#services');
    const message = (text, error = false) => {
      status.textContent = text;
      status.className = error ? 'error' : 'muted';
    };
    async function api(path, options = {}) {
      const response = await fetch('/admin/api' + path, {
        ...options,
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'Request failed (' + response.status + ')');
      return data;
    }
    function showDashboard(username) {
      loginForm.hidden = true;
      dashboard.hidden = false;
      document.querySelector('#session-user').textContent = 'Logged in as ' + username;
    }
    function render(items) {
      services.replaceChildren();
      if (!items.length) {
        services.textContent = 'No services configured yet.';
        return;
      }
      for (const service of items) {
        const card = document.createElement('article');
        const row = document.createElement('div');
        row.className = 'row';
        const title = document.createElement('strong');
        title.textContent = service.name + ' (' + service.id + ')';
        const used = document.createElement('span');
        used.textContent = service.usedGb.toFixed(2) + ' / ' + service.cutoffGb.toFixed(2) + ' GB';
        row.append(title, used);
        const progress = document.createElement('progress');
        progress.max = service.cutoffGb;
        progress.value = Math.min(service.usedGb, service.cutoffGb);
        const detail = document.createElement('p');
        detail.className = 'muted';
        detail.textContent = (service.enabled ? service.baseUrl : 'Disabled')
          + (service.failoverPriority ? ' · Fresh failover priority' : '');
        const baseline = document.createElement('div');
        baseline.className = 'row';
        const usageInput = document.createElement('input');
        usageInput.type = 'number';
        usageInput.min = '0';
        usageInput.max = '20';
        usageInput.step = '0.01';
        usageInput.value = service.usedGb.toFixed(2);
        usageInput.setAttribute('aria-label', 'Current monthly usage in GB');
        const setUsage = document.createElement('button');
        setUsage.className = 'secondary';
        setUsage.textContent = 'Set current usage';
        setUsage.addEventListener('click', async () => {
          try {
            await api('/services/' + encodeURIComponent(service.id) + '/usage', {
              method: 'PUT',
              body: JSON.stringify({ usedGb: Number(usageInput.value) }),
            });
            await loadServices();
          } catch (error) { message(error.message, true); }
        });
        baseline.append(usageInput, setUsage);
        const cutoffControl = document.createElement('div');
        cutoffControl.className = 'row';
        const cutoffInput = document.createElement('input');
        cutoffInput.type = 'number';
        cutoffInput.min = '0.01';
        cutoffInput.max = '1000';
        cutoffInput.step = '0.01';
        cutoffInput.value = service.cutoffGb.toFixed(2);
        cutoffInput.setAttribute('aria-label', 'Monthly routing cutoff in GB');
        const setCutoff = document.createElement('button');
        setCutoff.className = 'secondary';
        setCutoff.textContent = 'Set limit';
        setCutoff.addEventListener('click', async () => {
          try {
            await api('/services/' + encodeURIComponent(service.id) + '/cutoff', {
              method: 'PUT',
              body: JSON.stringify({ cutoffGb: Number(cutoffInput.value) }),
            });
            await loadServices();
          } catch (error) { message(error.message, true); }
        });
        cutoffControl.append(cutoffInput, setCutoff);
        const priorityLabel = document.createElement('label');
        const priorityInput = document.createElement('input');
        priorityInput.type = 'checkbox';
        priorityInput.checked = service.failoverPriority;
        priorityInput.addEventListener('change', async () => {
          try {
            await api('/services/' + encodeURIComponent(service.id), {
              method: 'PUT',
              body: JSON.stringify({ ...service, failoverPriority: priorityInput.checked }),
            });
            await loadServices();
          } catch (error) {
            priorityInput.checked = service.failoverPriority;
            message(error.message, true);
          }
        });
        priorityLabel.append(priorityInput, document.createTextNode(' Fresh account: prioritize only during playback failover'));
        const toggle = document.createElement('button');
        toggle.className = 'secondary';
        toggle.textContent = service.enabled ? 'Disable' : 'Enable';
        toggle.addEventListener('click', async () => {
          try {
            await api('/services/' + encodeURIComponent(service.id), {
              method: 'PUT',
              body: JSON.stringify({ ...service, enabled: !service.enabled }),
            });
            await loadServices();
          } catch (error) { message(error.message, true); }
        });
        const remove = document.createElement('button');
        remove.className = 'secondary';
        remove.textContent = 'Remove';
        remove.addEventListener('click', async () => {
          if (!confirm('Remove ' + service.name + ' from the pool?')) return;
          try {
            await api('/services/' + encodeURIComponent(service.id), { method: 'DELETE' });
            await loadServices();
          } catch (error) { message(error.message, true); }
        });
        card.append(row, progress, detail, baseline, cutoffControl, priorityLabel, toggle, remove);
        services.append(card);
      }
    }
    async function loadServices() {
      try {
        const data = await api('/services');
        render(data.services);
        message('Usage month: ' + data.month + ' (UTC)');
      } catch (error) { message(error.message, true); }
    }
    loginForm.addEventListener('submit', async event => {
      event.preventDefault();
      loginStatus.textContent = 'Signing in...';
      loginStatus.className = 'muted';
      try {
        const result = await api('/login', {
          method: 'POST',
          body: JSON.stringify({
            username: document.querySelector('#username').value,
            password: document.querySelector('#password').value,
          }),
        });
        document.querySelector('#password').value = '';
        showDashboard(result.username);
        await loadServices();
      } catch (error) {
        loginStatus.textContent = error.message;
        loginStatus.className = 'error';
      }
    });
    document.querySelector('#logout').addEventListener('click', async () => {
      try {
        await api('/logout', { method: 'POST' });
        dashboard.hidden = true;
        loginForm.hidden = false;
        document.querySelector('#password').value = '';
        services.replaceChildren();
        loginStatus.textContent = 'You have been logged out.';
        loginStatus.className = 'muted';
      } catch (error) { message(error.message, true); }
    });
    api('/session')
      .then(result => {
        showDashboard(result.username);
        return loadServices();
      })
      .catch(error => {
        if (error.message !== 'unauthorized') {
          loginStatus.textContent = error.message;
          loginStatus.className = 'error';
        }
      });
    document.querySelector('#load').addEventListener('click', loadServices);
    document.querySelector('#service-form').addEventListener('submit', async event => {
      event.preventDefault();
      const id = document.querySelector('#service-id').value.trim();
      const payload = {
        id,
        name: document.querySelector('#service-name').value.trim(),
        baseUrl: document.querySelector('#service-url').value.trim(),
        usedGb: Number(document.querySelector('#service-usage').value),
        cutoffGb: Number(document.querySelector('#service-cutoff').value),
        failoverPriority: document.querySelector('#service-failover-priority').checked,
        enabled: true,
      };
      try {
        await api('/services/' + encodeURIComponent(id), {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        event.target.reset();
        await loadServices();
      } catch (error) { message(error.message, true); }
    });
  </script>
</body>
</html>`;

export const ADMIN_LOGIN_PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Admin login | BJBETA</title>
  <style>
    :root { color-scheme: dark; font: 16px system-ui, sans-serif; background: #10131a; color: #eef2f8; }
    body { min-height: 100vh; margin: 0; display: grid; place-items: center; padding: 20px; box-sizing: border-box; }
    form { width: min(100%, 390px); background: #1b202b; border: 1px solid #343c4b; border-radius: 10px; padding: 24px; }
    input { box-sizing: border-box; width: 100%; padding: 11px; border-radius: 6px; border: 1px solid #465164; background: #10131a; color: inherit; }
    input + input { margin-top: 12px; }
    button { width: 100%; margin-top: 18px; padding: 10px 14px; border: 0; border-radius: 6px; cursor: pointer; background: #ed0714; color: white; font-weight: 600; }
    button:disabled { cursor: wait; opacity: .7; }
    #status { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); clip-path: inset(50%); white-space: nowrap; }
  </style>
</head>
<body>
  <form id="login-form" autocomplete="on">
    <input id="username" name="username" aria-label="Username" autocomplete="username" required maxlength="128" autofocus>
    <input id="password" name="password" aria-label="Password" type="password" autocomplete="current-password" required maxlength="1024">
    <button type="submit">Login</button>
    <span id="status" role="status"></span>
  </form>
  <script>
    const form = document.querySelector('#login-form');
    const status = document.querySelector('#status');
    const button = form.querySelector('button');
    form.addEventListener('submit', async event => {
      event.preventDefault();
      button.disabled = true;
      status.textContent = 'Logging in';
      try {
        const response = await fetch('/admin/api/login', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: document.querySelector('#username').value,
            password: document.querySelector('#password').value,
          }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || 'Login failed');
        window.location.replace('/');
      } catch (error) {
        status.textContent = error.message;
        button.disabled = false;
      }
    });
  </script>
</body>
</html>`;
