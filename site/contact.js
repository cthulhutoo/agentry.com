// Netlify inserts form-name at deploy time only when it processes a static form.
// On other hosts, offer a draft instead of posting to a static page.
(function () {
  'use strict';
  const form = document.querySelector('form[data-contact]');
  const button = form.querySelector('button[type=submit]');
  const status = document.getElementById('request-status');
  const email = document.getElementById('request-email');
  const mailto = email.getAttribute('href');
  const processed = form.querySelector('input[type=hidden][name=form-name]');
  const hosted = processed && processed.value === form.name;
  const original = button.textContent;
  const draftNote = 'Review and send the draft in your email app. If it does not open, use the address below.';

  function draft(data) {
    const lines = [];
    for (const [key, value] of data) {
      if (key !== 'form-name' && key !== 'bot-field' && value) {
        lines.push(key + ': ' + value);
      }
    }
    return mailto + '&body=' + encodeURIComponent(lines.join('\r\n'));
  }

  if (!hosted) {
    button.textContent = 'Open email draft';
    status.textContent = draftNote;
  }

  form.addEventListener('submit', async function (event) {
    event.preventDefault();
    if (button.disabled) return;
    const fields = new FormData(form);
    if (fields.get('bot-field')) {
      status.textContent = 'Unable to submit. Please use the email address below.';
      return;
    }
    if (!hosted) {
      status.textContent = draftNote;
      window.location.href = draft(fields);
      return;
    }

    button.disabled = true;
    button.textContent = 'Sending…';
    status.textContent = '';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch('/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(fields).toString(),
        signal: controller.signal,
        mode: 'same-origin'
      });
      if (!response.ok) throw new Error('Request failed');
      // Our catch-all rewrite can serve the homepage with HTTP 200.
      const receipt = (await response.text()).trim();
      if (response.status !== 204 && !/^(ok|success)$/i.test(receipt) &&
          !/your form submission has been received/i.test(receipt)) {
        throw new Error('Missing form receipt');
      }
      form.hidden = true;
      status.textContent = form.dataset.contact;
      status.focus();
    } catch {
      status.textContent = 'We could not confirm receipt. Your entries are still here. Retry or email us below.';
      button.textContent = original;
      button.disabled = false;
    } finally {
      clearTimeout(timer);
    }
  });
  form.dataset.ready = 'true';
})();
