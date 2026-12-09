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
    button { margin: 12px 8px 0 0; padding: 9px 14px; border: 0; border-radius: 6px; cursor: pointer; background: #ed0714; color: white; }
    button.secondary { background: #394354; }
    .row { display: flex; justify-content: space-between; gap: 12px; align-items: center; }
    progress { width: 100%; height: 14px; accent-color: #ed0714; }
    .muted { color: #aab4c3; } .error { color: #ff8585; } #services { margin-top: 20px; }
    @media (min-width: 640px) { .fields { display: grid; grid-template-columns: 1fr 2fr; gap: 0 12px; } }
  </style>
</head>
<body>
  <h1>BJBETA Render Pool</h1>
  <p>Usage is estimated from relay bytes. Set each service's baseline to its current Render Metrics usage before enabling routing.</p>
  <section class="panel">
    <label for="admin-token">Dashboard access token</label>
    <input id="admin-token" type="password" autocomplete="off">
    <button id="load">Load services</button>
    <span id="status" role="status" class="muted"></span>
  </section>
  <form id="service-form">
    <h2>Add or update a Render service</h2>
    <div class="fields">
      <div><label for="service-id">Service ID</label><input id="service-id" required pattern="[a-zA-Z0-9_-]{2,40}" placeholder="render-main"></div>
      <div><label for="service-name">Display name</label><input id="service-name" required maxlength="80" placeholder="Main Render service"></div>
      <div style="grid-column:1/-1"><label for="service-url">HTTPS Render service URL</label><input id="service-url" type="url" required placeholder="https://service-name.onrender.com"></div>
      <div style="grid-column:1/-1"><label for="service-usage">Current month's Render usage (GB)</label><input id="service-usage" type="number" min="0" max="20" step="0.01" value="0" required></div>
    </div>
    <button type="submit">Save service</button>
  </form>
  <section id="services" aria-live="polite"></section>
  <script>
    const tokenInput = document.querySelector('#admin-token');
    const status = document.querySelector('#status');
    const services = document.querySelector('#services');
    const auth = () => ({ Authorization: 'Bearer ' + tokenInput.value });
    const message = (text, error = false) => {
      status.textContent = text;
      status.className = error ? 'error' : 'muted';
    };
    async function api(path, options = {}) {
      const response = await fetch('/admin/api' + path, {
        ...options,
        headers: { ...auth(), 'Content-Type': 'application/json', ...(options.headers || {}) },
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'Request failed (' + response.status + ')');
      return data;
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
        used.textContent = service.usedGb.toFixed(2) + ' / 4.50 GB';
        row.append(title, used);
        const progress = document.createElement('progress');
        progress.max = 4.5;
        progress.value = Math.min(service.usedGb, 4.5);
        const detail = document.createElement('p');
        detail.className = 'muted';
        detail.textContent = service.enabled ? service.baseUrl : 'Disabled';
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
        card.append(row, progress, detail, baseline, toggle, remove);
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
    document.querySelector('#load').addEventListener('click', loadServices);
    document.querySelector('#service-form').addEventListener('submit', async event => {
      event.preventDefault();
      const id = document.querySelector('#service-id').value.trim();
      const payload = {
        id,
        name: document.querySelector('#service-name').value.trim(),
        baseUrl: document.querySelector('#service-url').value.trim(),
        usedGb: Number(document.querySelector('#service-usage').value),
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
