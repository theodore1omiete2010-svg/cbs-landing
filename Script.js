// ============================================================
//  CLOUDBOTSERVICES — LANDING SCRIPT (Part 1 of 2)
// ============================================================

// ---- 1. API CLIENT ----
class ApiClient {
  constructor(baseURL = '/api') {
    this.baseURL = baseURL;
    this.timeout = 10000;
    this.csrfToken = this._getCsrfToken();
  }
  _getCsrfToken() {
    const meta = document.querySelector('meta[name="csrf-token"]');
    if (meta && meta.getAttribute('content')) return meta.getAttribute('content');
    const match = document.cookie.match(/XSRF-TOKEN=([^;]+)/);
    return match ? decodeURIComponent(match[1]) : '';
  }
  _buildHeaders() {
    const headers = { 'Accept': 'application/json', 'Content-Type': 'application/json' };
    if (this.csrfToken) headers['X-CSRF-Token'] = this.csrfToken;
    return headers;
  }
  async _request(method, path, data = null, options = {}) {
    const controller = new AbortController();
    const requestTimeout = Number.isFinite(options.timeout) ? options.timeout : this.timeout;
    const timeoutId = setTimeout(() => controller.abort(), requestTimeout);
    const url = `${this.baseURL}${path}`;
    const init = {
      method,
      headers: this._buildHeaders(),
      credentials: 'include',
      signal: controller.signal,
      cache: options.cache || 'no-store',
    };
    if (data && (method === 'POST' || method === 'PUT' || method === 'PATCH')) {
      init.body = JSON.stringify(data);
    }
    try {
      const response = await fetch(url, init);
      const contentType = response.headers.get('content-type') || '';
      const payload = contentType.includes('application/json')
        ? await response.json()
        : await response.text();
      if (!response.ok) {
        const error = new Error(payload?.message || payload?.error || `HTTP ${response.status}`);
        error.status = response.status;
        error.payload = payload;
        throw error;
      }
      return payload;
    } finally {
      clearTimeout(timeoutId);
    }
  }
  async getSession() { return this._request('GET', '/session', null, { timeout: 3500 }); }
  async logout() { return this._request('POST', '/logout'); }
  async getPlans() { return this._request('GET', '/plans', null, { timeout: 4000 }); }
  async submitFeedback(data) { return this._request('POST', '/feedback', data); }
  async submitSales(data) { return this._request('POST', '/sales', data); }
  async getCsrfToken() {
    const payload = await this._request('GET', '/auth/csrf', null, { timeout: 3500 });
    const token = payload && (payload.csrfToken || payload.token);
    if (token) this.csrfToken = token;
    return this.csrfToken;
  }
}
const api = new ApiClient();

// ---- 2. ANALYTICS ----
const Analytics = {
  pageView: (path = window.location.pathname) => {
    if (window.gtag) window.gtag('event', 'page_view', { page_path: path });
  },
  track: (eventName, params = {}) => {
    if (window.gtag) window.gtag('event', eventName, params);
  },
  ctaClick: (location, plan = null) => {
    Analytics.track('cta_click', { location, plan });
  },
  pricingInteraction: (planId, period, action = 'view') => {
    Analytics.track('pricing_interaction', { plan_id: planId, period, action });
  },
  feedbackSubmit: (type) => {
    Analytics.track('feedback_submit', { type });
  },
  carouselInteract: (carouselName, slideIndex, action) => {
    Analytics.track('carousel_interact', { carousel: carouselName, slide: slideIndex, action });
  },
  platformPopup: (platform, action) => {
    Analytics.track('platform_popup', { platform, action });
  },
  trialStart: (source) => {
    Analytics.track('trial_start', { source });
  }
};

// ---- 2b. ACTIVITY TELEMETRY (server-side) ----
// Batches UI events and POSTs them to /api/activity.
// Uses fetch({keepalive}) normally, and navigator.sendBeacon on unload.
const Activity = (function () {
  const ENDPOINT = '/api/activity';
  const FLUSH_INTERVAL_MS = 8000;
  const MAX_BATCH = 25;      // flush immediately at this size
  const MAX_QUEUE = 300;     // hard cap — drop oldest beyond this
  const MIN_DWELL_MS = 800;  // ignore drive-by section passes
  const SCROLL_THRESHOLDS = [25, 50, 75, 100];

  let enabled = true;
  let queue = [];
  let flushTimer = null;
  let pageStart = Date.now();
  let sectionEnteredAt = Object.create(null);
  let scrollFired = Object.create(null);
  let sessionId;

  try {
    sessionId = sessionStorage.getItem('cbs-activity-sid');
    if (!sessionId) {
      sessionId = 's_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
      sessionStorage.setItem('cbs-activity-sid', sessionId);
    }
    if (localStorage.getItem('cbs-activity-optout') === '1') enabled = false;
  } catch (e) {
    sessionId = 's_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  }

  function env() {
    return {
      sid: sessionId,
      path: location.pathname + location.search,
      ref: document.referrer || null,
      lang: navigator.language || null,
      tz: (function () {
        try { return Intl.DateTimeFormat().resolvedOptions().timeZone || null; } catch (e) { return null; }
      })(),
      vw: window.innerWidth,
      vh: window.innerHeight,
      dpr: Math.round((window.devicePixelRatio || 1) * 100) / 100,
      mobile: window.matchMedia('(max-width: 767px)').matches,
      touch: window.matchMedia('(pointer: coarse)').matches,
      theme: document.documentElement.getAttribute('data-theme') || 'light'
    };
  }

  function closestSection(el) {
    const sec = el.closest('section[id], header[id]');
    return sec ? sec.id : null;
  }

  function track(name, data) {
    if (!enabled || !name) return;
    queue.push({ event: name, ts: Date.now(), data: data || null });
    if (queue.length > MAX_QUEUE) queue.splice(0, queue.length - MAX_QUEUE);
    if (queue.length >= MAX_BATCH) flush(false);
  }

  function flush(useBeacon) {
    if (!enabled || !queue.length) return;
    const events = queue.splice(0, queue.length);
    const body = JSON.stringify({
      csrf: api.csrfToken || undefined,
      env: env(),
      events: events
    });

    if (useBeacon && navigator.sendBeacon) {
      try {
        const blob = new Blob([body], { type: 'application/json' });
        if (navigator.sendBeacon(ENDPOINT, blob)) return;
      } catch (e) { /* fall through to fetch */ }
    }

    try {
      fetch(ENDPOINT, {
        method: 'POST',
        headers: Object.assign(
          { 'Content-Type': 'application/json', 'Accept': 'application/json' },
          api.csrfToken ? { 'X-CSRF-Token': api.csrfToken } : {}
        ),
        body: body,
        credentials: 'include',
        keepalive: true,
        cache: 'no-store'
      }).catch(function () { /* offline / blocked — drop silently */ });
    } catch (e) { /* ignore */ }
  }

  function flushPendingSections() {
    const now = Date.now();
    Object.keys(sectionEnteredAt).forEach(function (id) {
      const dwell = now - sectionEnteredAt[id];
      if (dwell >= 300) track('section_view', { id: id, dwell: dwell, partial: true });
    });
    sectionEnteredAt = Object.create(null);
  }

  function trackSections() {
    const targets = document.querySelectorAll('section[id], header[id]');
    if (!targets.length || !('IntersectionObserver' in window)) return;
    const observer = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        const id = entry.target.id;
        if (!id) return;
        if (entry.isIntersecting) {
          if (!sectionEnteredAt[id]) sectionEnteredAt[id] = Date.now();
        } else if (sectionEnteredAt[id]) {
          const dwell = Date.now() - sectionEnteredAt[id];
          delete sectionEnteredAt[id];
          if (dwell >= MIN_DWELL_MS) track('section_view', { id: id, dwell: dwell });
        }
      });
    }, { threshold: 0, rootMargin: '-20% 0px -20% 0px' });
    targets.forEach(function (t) { observer.observe(t); });
  }

  function trackScroll() {
    window.addEventListener('scroll', function () {
      const doc = document.documentElement;
      const max = Math.max(1, doc.scrollHeight - window.innerHeight);
      const pct = Math.min(100, Math.round((window.scrollY / max) * 100));
      SCROLL_THRESHOLDS.forEach(function (t) {
        if (pct >= t && !scrollFired[t]) {
          scrollFired[t] = true;
          track('scroll_depth', { depth: t });
        }
      });
    }, { passive: true });
  }

  function trackClicks() {
    document.addEventListener('click', function (e) {
      const el = e.target.closest('a, button, summary');
      if (!el) return;
      const href = el.getAttribute('href') || null;
      const isExternal = el.tagName === 'A' && href &&
        /^https?:\/\//i.test(href) && href.indexOf(location.hostname) === -1;
      track(isExternal ? 'outbound_click' : 'ui_click', {
        tag: el.tagName.toLowerCase(),
        label: (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 80),
        id: el.id || null,
        href: href,
        section: closestSection(el)
      });
    }, true);
  }

  function trackForms() {
    document.addEventListener('submit', function (e) {
      const form = e.target;
      if (!form || form.tagName !== 'FORM') return;
      track('form_submit', { id: form.id || null, section: closestSection(form) });
    }, true);
  }

  // Log modal / panel open + close without touching their existing code.
  function observeModal(selector, name) {
    const el = document.querySelector(selector);
    if (!el || !window.MutationObserver) return;
    let wasOpen = false;
    const check = function () {
      const isOpen = el.classList.contains('is-open') || el.classList.contains('is-visible');
      if (isOpen !== wasOpen) {
        wasOpen = isOpen;
        track(isOpen ? name + '_open' : name + '_close', { id: el.id });
      }
    };
    new MutationObserver(check).observe(el, {
      attributes: true,
      attributeFilter: ['class', 'aria-hidden', 'hidden']
    });
  }

  function init() {
    if (!enabled) return;

    let isNewSession = false;
    try {
      isNewSession = !sessionStorage.getItem('cbs-activity-seen');
      sessionStorage.setItem('cbs-activity-seen', '1');
    } catch (e) {}

    track('session_start', { new: isNewSession });
    track('page_view', { title: document.title });

    scheduleFlush();
    trackSections();
    trackScroll();
    trackClicks();
    trackForms();

    observeModal('#salesOverlay', 'sales_modal');
    observeModal('#contact-modal', 'contact_modal');
    observeModal('#category-interest-modal', 'category_modal');
    observeModal('#feedbackPanel', 'feedback_panel');

    document.addEventListener('visibilitychange', function () {
      if (document.hidden) {
        flushPendingSections();
        flush(true);
      } else {
        pageStart = Date.now();
      }
    });

    window.addEventListener('pagehide', function () {
      flushPendingSections();
      track('page_exit', { dwell: Date.now() - pageStart });
      flush(true);
    });
  }

  function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = window.setInterval(function () {
      if (queue.length) flush(false);
    }, FLUSH_INTERVAL_MS);
  }

  return {
    init: init,
    track: track,
    flush: flush,
    setEnabled: function (on) {
      enabled = !!on;
      try { localStorage.setItem('cbs-activity-optout', enabled ? '0' : '1'); } catch (e) {}
    }
  };
})();

// Mirror everything already sent to gtag into the server-side log too.
const _analyticsTrack = Analytics.track.bind(Analytics);
Analytics.track = function (eventName, params) {
  _analyticsTrack(eventName, params);
  Activity.track(eventName, params || null);
};

// ---- 3. MAIN WRAPPER (closes at the end of Part 2) ----
(function initializeCloudBotServices() {
  const initialize = async function() {
    await (async function() {
      "use strict";

      // =========================================================
      // TOAST SYSTEM
      // =========================================================
      function createToastContainer() {
        let container = document.getElementById('toastContainer');
        if (!container) {
          container = document.createElement('div');
          container.id = 'toastContainer';
          container.setAttribute('aria-live', 'polite');
          container.setAttribute('aria-atomic', 'true');
          container.style.cssText = `
            position: fixed; bottom: 90px; right: 24px; z-index: 9999;
            display: flex; flex-direction: column; gap: 10px;
            max-width: 380px; width: 100%;
            pointer-events: none;
          `;
          document.body.appendChild(container);
        }
        return container;
      }
      function showToast(message, type = 'info', duration = 4500) {
        const container = createToastContainer();
        const toast = document.createElement('div');
        toast.className = 'toast';
        toast.setAttribute('role', 'alert');
        toast.style.cssText = `
          pointer-events: auto;
          background: var(--surface, #fff);
          color: var(--ink, #0E1B2C);
          border: 1px solid var(--line, rgba(14,27,44,.10));
          border-radius: 12px;
          padding: 14px 18px;
          font-size: 0.9rem;
          font-weight: 500;
          box-shadow: 0 12px 30px rgba(14,27,44,.15);
          transform: translateX(120%);
          transition: transform .35s cubic-bezier(0.22, 1, 0.36, 1), opacity .3s ease;
          opacity: 0;
          border-left: 4px solid ${type === 'error' ? '#e74c3c' : type === 'success' ? '#2ecc71' : '#2E64F0'};
        `;
        toast.textContent = message;
        container.appendChild(toast);
        requestAnimationFrame(() => {
          toast.style.transform = 'translateX(0)';
          toast.style.opacity = '1';
        });
        const timer = setTimeout(() => {
          toast.style.opacity = '0';
          toast.style.transform = 'translateX(120%)';
          setTimeout(() => { if (toast.parentNode) toast.remove(); }, 400);
        }, duration);
        toast.addEventListener('click', () => {
          clearTimeout(timer);
          toast.style.opacity = '0';
          toast.style.transform = 'translateX(120%)';
          setTimeout(() => { if (toast.parentNode) toast.remove(); }, 400);
        });
        return toast;
      }

      // =========================================================
      // THEME
      // =========================================================
      const html = document.documentElement;
      const themeBtn = document.getElementById('themeToggleFloating');
      const themeLabel = document.getElementById('themeLabel');
      const sun = themeBtn ? themeBtn.querySelector('.ftt-sun') : null;
      const moon = themeBtn ? themeBtn.querySelector('.ftt-moon') : null;

      function setTheme(theme) {
        html.setAttribute('data-theme', theme);
        try { localStorage.setItem('cbs-theme', theme); } catch (e) {}
        const dark = theme === 'dark';
        if (themeLabel) themeLabel.textContent = dark ? 'Dark' : 'Light';
        if (sun) sun.style.opacity = dark ? '0' : '1';
        if (moon) moon.style.opacity = dark ? '1' : '0';
        if (themeBtn) {
          themeBtn.setAttribute('aria-pressed', dark ? 'true' : 'false');
          themeBtn.setAttribute('aria-label', 'Toggle theme, currently ' + (dark ? 'dark' : 'light'));
        }
      }
      let themeManuallySet = false;
      let storedTheme = null;
      try { storedTheme = localStorage.getItem('cbs-theme'); } catch (e) { storedTheme = null; }
      const systemThemeMedia = window.matchMedia('(prefers-color-scheme: dark)');
      if (storedTheme === 'light' || storedTheme === 'dark') {
        themeManuallySet = true;
        setTheme(storedTheme);
      } else {
        setTheme(systemThemeMedia.matches ? 'dark' : 'light');
      }
      if (systemThemeMedia.addEventListener) {
        systemThemeMedia.addEventListener('change', function(event) {
          if (!themeManuallySet) setTheme(event.matches ? 'dark' : 'light');
        });
      }
      if (themeBtn) {
        themeBtn.addEventListener('click', function() {
          themeManuallySet = true;
          const next = html.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
          setTheme(next);
        });
        themeBtn.addEventListener('keydown', function(e) {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); themeBtn.click(); }
        });
      }

      // =========================================================
      // FEEDBACK PANEL
      // =========================================================
      function initFeedbackPanel() {
        const toggleBtn = document.getElementById('feedbackToggleBtn');
        const panel = document.getElementById('feedbackPanel');
        const closeBtn = document.getElementById('feedbackPanelClose');
        const form = document.getElementById('feedbackForm');
        const messageEl = document.getElementById('feedbackMessage');
        const emailEl = document.getElementById('feedbackEmail');
        const statusEl = document.getElementById('feedbackStatus');
        const submitBtn = document.getElementById('feedbackSubmitBtn');
        const typeButtons = Array.from(document.querySelectorAll('.feedback-type-btn'));
        if (!toggleBtn || !panel || !form) return;

        let selectedType = 'issue';
        let isOpen = false;

        function openPanel() {
          isOpen = true;
          panel.hidden = false;
          requestAnimationFrame(() => panel.classList.add('is-open'));
          toggleBtn.setAttribute('aria-expanded', 'true');
          messageEl.focus();
          document.addEventListener('click', handleOutsideClick);
          document.addEventListener('keydown', handleEscape);
        }
        function closePanel() {
          isOpen = false;
          panel.classList.remove('is-open');
          toggleBtn.setAttribute('aria-expanded', 'false');
          document.removeEventListener('click', handleOutsideClick);
          document.removeEventListener('keydown', handleEscape);
          window.setTimeout(() => { if (!isOpen) panel.hidden = true; }, 220);
        }
        function handleOutsideClick(e) {
          if (!panel.contains(e.target) && !toggleBtn.contains(e.target)) closePanel();
        }
        function handleEscape(e) {
          if (e.key === 'Escape') { closePanel(); toggleBtn.focus(); }
        }

        toggleBtn.addEventListener('click', function() {
          if (isOpen) closePanel(); else openPanel();
        });
        if (closeBtn) closeBtn.addEventListener('click', closePanel);

        typeButtons.forEach(function(btn) {
          btn.addEventListener('click', function() {
            selectedType = btn.getAttribute('data-feedback-type');
            typeButtons.forEach(function(b) {
              const active = b === btn;
              b.classList.toggle('is-active', active);
              b.setAttribute('aria-pressed', String(active));
            });
            messageEl.placeholder = selectedType === 'issue'
              ? "Tell us what happened, and what you expected instead…"
              : "Tell us what you'd like to see…";
          });
        });

        form.addEventListener('submit', async function(e) {
          e.preventDefault();
          const message = messageEl.value.trim();
          if (!message) {
            statusEl.textContent = 'Please add a short description first.';
            statusEl.className = 'feedback-status is-error';
            messageEl.focus();
            return;
          }
          submitBtn.disabled = true;
          submitBtn.textContent = 'Sending…';
          statusEl.textContent = '';
          statusEl.className = 'feedback-status';

          try {
            await api.submitFeedback({
              type: selectedType,
              message: message,
              email: emailEl.value.trim() || undefined,
              page: window.location.pathname
            });
            statusEl.textContent = "Thanks — we've got it.";
            statusEl.className = 'feedback-status is-success';
            showToast(selectedType === 'issue' ? 'Issue reported — thank you.' : 'Feedback sent — thank you.', 'success');
            Analytics.feedbackSubmit(selectedType);
            form.reset();
            if (typeButtons[0]) typeButtons[0].click();
            window.setTimeout(closePanel, 1200);
          } catch (error) {
            console.error('Feedback submission failed:', error);
            statusEl.textContent = 'Something went wrong. Please try again.';
            statusEl.className = 'feedback-status is-error';
          } finally {
            submitBtn.disabled = false;
            submitBtn.textContent = 'Send feedback';
          }
        });
      }
      initFeedbackPanel();

      // =========================================================
      // SALES MODAL
      // =========================================================
      function initSalesModal() {
        const talkBtn = document.getElementById('talkToSalesBtn');
        const form = document.getElementById('salesForm');
        const overlay = document.getElementById('salesOverlay');
        if (!talkBtn || !form || !overlay) return;

        let salesOpen = false;
        let lastFocus = null;

        function clearSalesErrors() {
          ['salesNameError', 'salesEmailError', 'salesMessageError'].forEach(function(id) {
            const node = document.getElementById(id);
            if (node) { node.textContent = ''; node.classList.remove('is-visible'); }
          });
          const status = document.getElementById('salesFormStatus');
          if (status) { status.textContent = ''; status.className = 'feedback-form-status'; }
        }
        function openSales() {
          lastFocus = document.activeElement;
          salesOpen = true;
          overlay.classList.add('is-visible');
          overlay.setAttribute('aria-hidden', 'false');
          document.body.style.overflow = 'hidden';
          window.requestAnimationFrame(function() {
            const name = document.getElementById('salesName');
            if (name) name.focus();
          });
        }
        function closeSales() {
          salesOpen = false;
          overlay.classList.remove('is-visible');
          overlay.setAttribute('aria-hidden', 'true');
          document.body.style.overflow = '';
          clearSalesErrors();
          if (lastFocus && lastFocus.focus) lastFocus.focus();
          lastFocus = null;
        }
        function validateSales() {
          clearSalesErrors();
          let valid = true;
          const name = (document.getElementById('salesName') || {}).value || '';
          const email = (document.getElementById('salesEmail') || {}).value || '';
          const message = (document.getElementById('salesMessageField') || {}).value || '';
          if (name.trim().length < 2) {
            const error = document.getElementById('salesNameError');
            if (error) { error.textContent = 'Please enter your name.'; error.classList.add('is-visible'); }
            valid = false;
          }
          if (!email.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
            const error = document.getElementById('salesEmailError');
            if (error) { error.textContent = 'Please enter a valid work email.'; error.classList.add('is-visible'); }
            valid = false;
          }
          if (message.trim().length < 10) {
            const error = document.getElementById('salesMessageError');
            if (error) { error.textContent = 'Please tell us a bit more about your requirements.'; error.classList.add('is-visible'); }
            valid = false;
          }
          return valid;
        }

        talkBtn.addEventListener('click', openSales);
        overlay.querySelectorAll('[data-sales-close]').forEach(function(control) {
          control.addEventListener('click', closeSales);
        });
        overlay.addEventListener('click', function(event) {
          if (event.target === overlay) closeSales();
        });
        document.addEventListener('keydown', function(event) {
          if (event.key === 'Escape' && salesOpen) closeSales();
        });

        form.addEventListener('submit', async function(event) {
          event.preventDefault();
          if (!validateSales()) return;
          const submit = document.getElementById('salesSubmit');
          const status = document.getElementById('salesFormStatus');
          const name = document.getElementById('salesName').value.trim();
          const email = document.getElementById('salesEmail').value.trim();
          const company = (document.getElementById('salesCompany').value || '').trim();
          const message = document.getElementById('salesMessageField').value.trim();
          if (submit) { submit.classList.add('is-loading'); submit.setAttribute('aria-busy', 'true'); }
          if (status) { status.className = 'feedback-form-status'; status.textContent = 'Sending your request…'; }
          try {
            await api.submitSales({ name, email, company: company || undefined, message, plan: 'enterprise', page: 'landing' });
            if (status) {
              status.className = 'feedback-form-status success';
              status.textContent = 'Thanks — our sales team will be in touch shortly.';
            }
            form.reset();
          } catch (error) {
            if (status) {
              status.className = 'feedback-form-status error';
              status.textContent = error.message || 'We could not send your request right now. Please try again.';
            }
            console.error('[Landing] Sales inquiry failed:', error);
          } finally {
            if (submit) { submit.classList.remove('is-loading'); submit.removeAttribute('aria-busy'); }
          }
        });
      }
      initSalesModal();

      // =========================================================
      // CONTACT MODAL
      // =========================================================
      function initContactModal() {
        const overlay = document.getElementById('contact-modal');
        const form = document.getElementById('contact-form');
        const openers = [
          document.getElementById('openContactModal'),
          document.querySelector('a[href="#contact"]')
        ].filter(Boolean);
        if (!overlay || !form || !openers.length) return;

        let open = false;
        let lastFocus = null;

        function clearErrors() {
          ['contactNameError', 'contactEmailError', 'contactMessageError'].forEach(function(id) {
            const node = document.getElementById(id);
            if (node) { node.textContent = ''; node.classList.remove('is-visible'); }
          });
          const status = document.getElementById('contactFormStatus');
          if (status) { status.textContent = ''; status.className = 'feedback-form-status'; }
        }
        function openModal(event) {
          if (event) event.preventDefault();
          lastFocus = document.activeElement;
          open = true;
          overlay.classList.add('is-open');
          overlay.setAttribute('aria-hidden', 'false');
          document.body.style.overflow = 'hidden';
          window.requestAnimationFrame(function() {
            const name = document.getElementById('contact-name');
            if (name) name.focus();
          });
        }
        function closeModal() {
          open = false;
          overlay.classList.remove('is-open');
          overlay.setAttribute('aria-hidden', 'true');
          document.body.style.overflow = '';
          clearErrors();
          if (lastFocus && lastFocus.focus) lastFocus.focus();
          lastFocus = null;
        }
        function validate() {
          clearErrors();
          let valid = true;
          const name = (document.getElementById('contact-name').value || '').trim();
          const email = (document.getElementById('contact-email').value || '').trim();
          const message = (document.getElementById('contact-message').value || '').trim();
          if (name.length < 2) {
            const error = document.getElementById('contactNameError');
            if (error) { error.textContent = 'Please enter your name.'; error.classList.add('is-visible'); }
            valid = false;
          }
          if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            const error = document.getElementById('contactEmailError');
            if (error) { error.textContent = 'Please enter a valid email.'; error.classList.add('is-visible'); }
            valid = false;
          }
          if (message.length < 10) {
            const error = document.getElementById('contactMessageError');
            if (error) { error.textContent = 'Please add a little more detail.'; error.classList.add('is-visible'); }
            valid = false;
          }
          return valid;
        }

        openers.forEach(function(btn) { btn.addEventListener('click', openModal); });
        overlay.querySelectorAll('[data-contact-close]').forEach(function(el) {
          el.addEventListener('click', closeModal);
        });
        overlay.addEventListener('click', function(event) {
          if (event.target === overlay) closeModal();
        });
        document.addEventListener('keydown', function(event) {
          if (event.key === 'Escape' && open) closeModal();
        });

        form.addEventListener('submit', async function(event) {
          event.preventDefault();
          if (!validate()) return;
          const submit = document.getElementById('contactSubmit');
          const status = document.getElementById('contactFormStatus');
          const name = document.getElementById('contact-name').value.trim();
          const email = document.getElementById('contact-email').value.trim();
          const message = document.getElementById('contact-message').value.trim();
          if (submit) { submit.classList.add('is-loading'); submit.setAttribute('aria-busy', 'true'); }
          if (status) status.textContent = 'Sending your message…';
          try {
            await api.submitFeedback({ type: 'contact', name, email, message, page: 'landing' });
            if (status) {
              status.className = 'feedback-form-status success';
              status.textContent = 'Thanks — we received your message.';
            }
            form.reset();
            showToast('Message sent. We will reply by email.', 'success');
          } catch (error) {
            if (status) {
              status.className = 'feedback-form-status error';
              status.textContent = error.message || 'We could not send your message right now.';
            }
            console.error('[Landing] Contact form failed:', error);
          } finally {
            if (submit) { submit.classList.remove('is-loading'); submit.removeAttribute('aria-busy'); }
          }
        });
      }
      initContactModal();

      // =========================================================
      // CATEGORY INTEREST MODAL (reusable)
      //   Exposed via `openInterestModal(options)` at IIFE scope so
      //   platform pop-ups can open it with preset copy.
      // =========================================================
      let openInterestModal = null;

      function initCategoryInterestModal() {
        const overlay = document.getElementById('category-interest-modal');
        const form = document.getElementById('category-interest-form');
        const titleEl = document.getElementById('category-interest-title');
        const subtitleEl = overlay ? overlay.querySelector('.sales-header p') : null;
        const categoryField = document.getElementById('category-interest-category');
        const categoryWrapper = categoryField ? categoryField.closest('.feedback-field') : null;
        const submitBtn = document.getElementById('categoryInterestSubmit');
        const submitLabelEl = submitBtn ? submitBtn.querySelector('.feedback-submit-label') : null;

        if (!overlay || !form) return;

        const DEFAULT_CONFIG = {
          type: 'category_interest',
          title: "Can't find your business category?",
          subtitle: "Tell us what you run. We'll notify you when automation for that category is ready.",
          submitLabel: 'Notify me',
          hideCategory: false,
        };

        let currentConfig = Object.assign({}, DEFAULT_CONFIG);
        let open = false;
        let lastFocus = null;

        function applyConfig(config) {
          currentConfig = Object.assign({}, DEFAULT_CONFIG, config || {});
          if (titleEl) titleEl.textContent = currentConfig.title;
          if (subtitleEl) subtitleEl.textContent = currentConfig.subtitle;
          if (submitLabelEl) submitLabelEl.textContent = currentConfig.submitLabel;
          if (categoryWrapper) categoryWrapper.style.display = currentConfig.hideCategory ? 'none' : '';
          if (categoryField) categoryField.required = !currentConfig.hideCategory;
        }

        function clearErrors() {
          ['categoryInterestCategoryError', 'categoryInterestNameError', 'categoryInterestEmailError'].forEach(function(id) {
            const node = document.getElementById(id);
            if (node) { node.textContent = ''; node.classList.remove('is-visible'); }
          });
          const status = document.getElementById('categoryInterestFormStatus');
          if (status) { status.textContent = ''; status.className = 'feedback-form-status'; }
        }

        function openModal(event, options) {
          if (event) event.preventDefault();
          applyConfig(options);
          lastFocus = document.activeElement;
          open = true;
          overlay.classList.add('is-open');
          overlay.setAttribute('aria-hidden', 'false');
          document.body.style.overflow = 'hidden';
          window.requestAnimationFrame(function() {
            const focusTarget = currentConfig.hideCategory
              ? document.getElementById('category-interest-name')
              : categoryField;
            if (focusTarget) focusTarget.focus();
          });
        }

        function closeModal() {
          open = false;
          overlay.classList.remove('is-open');
          overlay.setAttribute('aria-hidden', 'true');
          document.body.style.overflow = '';
          clearErrors();
          if (lastFocus && lastFocus.focus) lastFocus.focus();
          lastFocus = null;
        }

        function validate() {
          clearErrors();
          let valid = true;
          const category = categoryField ? (categoryField.value || '').trim() : '';
          const name = (document.getElementById('category-interest-name').value || '').trim();
          const email = (document.getElementById('category-interest-email').value || '').trim();

          if (!currentConfig.hideCategory && category.length < 2) {
            const error = document.getElementById('categoryInterestCategoryError');
            if (error) { error.textContent = 'Please enter your business category.'; error.classList.add('is-visible'); }
            valid = false;
          }
          if (name.length < 2) {
            const error = document.getElementById('categoryInterestNameError');
            if (error) { error.textContent = 'Please enter your name.'; error.classList.add('is-visible'); }
            valid = false;
          }
          if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            const error = document.getElementById('categoryInterestEmailError');
            if (error) { error.textContent = 'Please enter a valid email.'; error.classList.add('is-visible'); }
            valid = false;
          }
          return valid;
        }

        // Default opener — "Can't find your business category?"
        const defaultOpeners = [
          document.getElementById('openCategoryInterestModal'),
          document.querySelector('a[href="#category-interest"]')
        ].filter(Boolean);
        const uniqueDefaultOpeners = Array.from(new Set(defaultOpeners));
        uniqueDefaultOpeners.forEach(function(btn) {
          btn.addEventListener('click', function(e) { openModal(e, DEFAULT_CONFIG); });
        });

        overlay.querySelectorAll('[data-category-close]').forEach(function(el) {
          el.addEventListener('click', closeModal);
        });
        overlay.addEventListener('click', function(event) {
          if (event.target === overlay) closeModal();
        });
        document.addEventListener('keydown', function(event) {
          if (event.key === 'Escape' && open) closeModal();
        });

        form.addEventListener('submit', async function(event) {
          event.preventDefault();
          if (!validate()) return;
          const submit = document.getElementById('categoryInterestSubmit');
          const status = document.getElementById('categoryInterestFormStatus');
          const category = categoryField ? categoryField.value.trim() : '';
          const name = document.getElementById('category-interest-name').value.trim();
          const email = document.getElementById('category-interest-email').value.trim();
          const message = (document.getElementById('category-interest-message').value || '').trim();
          if (submit) { submit.classList.add('is-loading'); submit.setAttribute('aria-busy', 'true'); }
          if (status) status.textContent = 'Sending your request…';
          try {
            const payload = {
              type: currentConfig.type || 'category_interest',
              name: name,
              email: email,
              message: message || undefined,
              page: 'landing'
            };
            if (!currentConfig.hideCategory && category) payload.category = category;
            await api.submitFeedback(payload);
 if (status) {
  status.className = 'feedback-form-status success';
  status.textContent =
    currentConfig.type === 'whatsapp_beta'
      ? "Thanks — you're on the WhatsApp beta waitlist. We'll reach out soon."
      : currentConfig.type === 'region_interest'
        ? "Thanks — we'll email you the moment billing opens in your region."
        : 'Thanks — we will notify you when that category is available.';
}
form.reset();
showToast(
  currentConfig.type === 'whatsapp_beta'
    ? 'Added to the WhatsApp beta waitlist.'
    : currentConfig.type === 'region_interest'
      ? "You're on the list — we'll email you when we launch in your region."
      : 'Request saved. We will email you when it is ready.',
  'success'
);    
          } catch (error) {
            if (status) {
              status.className = 'feedback-form-status error';
              status.textContent = error.message || 'We could not send your request right now.';
            }
            console.error('[Landing] Category interest form failed:', error);
          } finally {
            if (submit) { submit.classList.remove('is-loading'); submit.removeAttribute('aria-busy'); }
          }
        });

  // Expose to outer scope
  openInterestModal = openModal;
}
initCategoryInterestModal();

// =========================================================
// REGION INTEREST — shared config + wiring
// =========================================================
const REGION_INTEREST_CONFIG = {
  type: 'region_interest',
  title: "Billing isn't available in your region yet",
  subtitle: "We're finalising payment coverage country by country. Leave your email and we'll let you know the moment we reach yours.",
  submitLabel: 'Notify me',
  hideCategory: true
};

// Any element carrying data-action="region-interest" opens the modal.
// Delegated so it survives the pricing grid being re-rendered.
document.addEventListener('click', function (e) {
  const trigger = e.target.closest('[data-action="region-interest"]');
  if (!trigger) return;
  e.preventDefault();
  if (typeof openInterestModal === 'function') {
    openInterestModal(null, REGION_INTEREST_CONFIG);
  }
});

// Reveal the region note under the pricing section head only when the
// API says billing isn't available here.
function syncRegionNote() {
  const note = document.getElementById('regionNote');
  if (!note) return;
  const locked = pricingPlansData && pricingPlansData.paymentsEnabled === false;
  note.hidden = !locked;
}

      // =========================================================
      // YEAR / PROGRESS BAR / BACK TO TOP / STICKY CTA
      // =========================================================
      const yearEl = document.getElementById('currentYear');
      if (yearEl) yearEl.textContent = new Date().getFullYear();

      const progressBar = document.getElementById('progressBar');
      if (progressBar) {
        window.addEventListener('scroll', function() {
          const scrollTop = window.scrollY;
          const docHeight = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
          const progress = docHeight > 0 ? Math.min(100, Math.max(0, (scrollTop / docHeight) * 100)) : 0;
          progressBar.style.width = progress + '%';
        });
      }

      const backToTopBtn = document.getElementById('backToTopBtn');
      if (backToTopBtn) {
        window.addEventListener('scroll', function() {
          if (window.scrollY > 400) backToTopBtn.classList.add('visible');
          else backToTopBtn.classList.remove('visible');
        });
        backToTopBtn.addEventListener('click', function() {
          window.scrollTo({ top: 0, behavior: 'smooth' });
        });
      }

      const stickyCta = document.getElementById('stickyCta');
      const stickyCtaFooter = document.querySelector('footer');
      let trialContentSuppressed = false;
      if (stickyCta) {
        window.addEventListener('scroll', function() {
          if (trialContentSuppressed) return;
          const heroEl = document.querySelector('.hero');
          const heroHeight = heroEl ? heroEl.offsetHeight : 0;
          const pastHero = window.scrollY > heroHeight - 100;
          const nearFooter = stickyCtaFooter
            ? stickyCtaFooter.getBoundingClientRect().top <= window.innerHeight
            : false;
          if (pastHero && !nearFooter) stickyCta.classList.add('visible');
          else stickyCta.classList.remove('visible');
        });
      }
      function setTrialContentVisible(visible) {
        trialContentSuppressed = !visible;
        const trialBanner = document.getElementById('trialBanner');
        if (stickyCta) {
          stickyCta.classList.toggle('trial-suppressed', !visible);
          if (!visible) stickyCta.classList.remove('visible');
        }
        if (trialBanner) trialBanner.hidden = !visible;
      }

      // =========================================================
      // CHAT DEMO VIDEO
      // =========================================================
      function initChatDemoVideo() {
        const video = document.getElementById('chatDemoVideo');
        if (!video) return;
        video.muted = true;
        function tryPlay() {
          const playPromise = video.play();
          if (playPromise && typeof playPromise.catch === 'function') {
            playPromise.catch(() => {
              const retry = () => { video.play().catch(() => {}); };
              ['click', 'touchstart', 'scroll'].forEach((evt) =>
                document.addEventListener(evt, retry, { once: true, passive: true })
              );
            });
          }
        }
        video.addEventListener('ended', tryPlay);
        video.addEventListener('pause', tryPlay);
        if ('IntersectionObserver' in window) {
          const observer = new IntersectionObserver((entries) => {
            entries.forEach((entry) => { if (entry.isIntersecting) tryPlay(); });
          }, { threshold: 0.25 });
          observer.observe(video);
        }
        document.addEventListener('visibilitychange', () => {
          if (!document.hidden) tryPlay();
        });
        tryPlay();
      }

      // =========================================================
      // PLATFORM POP-UPS (one-at-a-time sequence, A+C re-fire)
      // =========================================================
      // ...

      // End of Part 1 — Part 2 continues here
      
            // =========================================================
      // PLATFORM POP-UPS — one-at-a-time sequence
      //   • Re-fires on section re-entry with a 2-minute cooldown
      //   • Stops mid-sequence if user scrolls away
      //   • Hover (desktop) / tap body (mobile) to pause
      //   • Progress bar + ⏸ icon show pause affordance
      //   • CTA + arrow link are state-aware
      // =========================================================
      function initPlatformPopups() {
        const strip = document.querySelector('.platforms-strip');
        if (!strip) return;

    const DISPLAY_MS = 3500;   // how long each pop-up stays up
    const EXIT_MS = 320;  // exit animation
    const GAP_MS = 140;  // gap between pop-ups in a pass
    const CYCLE_GAP_MS = 900;  // pause before the loop restarts
        const PLATFORM_ORDER = ['telegram', 'bubble', 'whatsapp', 'facebook', 'messenger', 'instagram'];
        const isTouchDevice = window.matchMedia('(hover: none)').matches;

        const CONTENT = {
          telegram: {
            sub: 'Live now',
            headline: 'Ready when you are',
            message: 'Connect in seconds — no waiting, no setup.',
            pill: 'Live', icon: '✓'
          },
          bubble: {
            sub: 'Our own platform',
            headline: 'Try BubbleChat',
            message: 'Our own web chat app — built for growing businesses. Free to try, and it works right in your browser. Join the conversation today.',
            pill: 'Live', icon: '💬'
          },
          whatsapp: {
            sub: 'Beta access',
            headline: 'Sorry for the wait',
            message: "We're rolling out slowly so we get it right. Thanks for your patience — we promise it's worth it.",
            pill: 'Beta', icon: '🧪'
          },
          facebook: {
            sub: 'Coming soon',
            headline: "We're sorry",
            message: "Facebook isn't live yet. Due to our careful rollout, we want to get it right first. We promise to update you soon.",
            pill: 'Roadmap', icon: '⏳'
          },
          messenger: {
            sub: 'Coming soon',
            headline: "We're sorry",
            message: "Messenger isn't live yet. We're building it carefully so it works well from day one. Promise to update you soon.",
            pill: 'Roadmap', icon: '⏳'
          },
          instagram: {
            sub: 'Coming soon',
            headline: "We're sorry",
            message: "Instagram isn't live yet. We're working on it — you'll be the first to know when it launches.",
            pill: 'Roadmap', icon: '⏳'
          },
          _byStatus: {
            supported: { sub: 'Live now', headline: 'Ready', message: 'Available to connect right now.', pill: 'Live', icon: '✓' },
            beta: { sub: 'Beta access', headline: "We're sorry", message: "This is in limited beta — we're getting it right.", pill: 'Beta', icon: '🧪' },
            coming: { sub: 'Coming soon', headline: "We're sorry", message: "This isn't ready yet — we promise to let you know.", pill: 'Roadmap', icon: '⏳' }
          }
        };

        // ---- State-aware CTA resolver ----
        function resolveCta(platform, state, session) {
          const trialAvailable = isTrialAvailable(session, state);

          if (platform === 'whatsapp') {
            return {
              label: state === 'active' ? 'Request beta access' : 'Join the beta',
              href: '#',
              action: 'openWhatsappBeta'
            };
          }
          if (platform === 'facebook' || platform === 'messenger' || platform === 'instagram') {
            return { label: 'Notify me', href: '#', action: 'openInterest', interestPlatform: platform };
          }
          if (platform === 'telegram') {
            if (state === 'guest') return { label: 'Connect Telegram', href: LOGIN_HREF };
            if (state === 'signed_in') return { label: 'Connect Telegram', href: REGISTER_HREF };
            if (state === 'choose_plan') return { label: 'Connect Telegram', href: trialAvailable ? DASHBOARD_HREF : CHECKOUT_HREF };
            if (state === 'active') return { label: 'Open Telegram', href: DASHBOARD_HREF };
            if (state === 'renew') return { label: 'Renew to connect', href: checkoutHref(getSessionPlanId(session)) };
          }
          if (platform === 'bubble') {
            if (state === 'guest') return { label: 'Try it free', href: LOGIN_HREF };
            if (state === 'signed_in') return { label: 'Try it free', href: REGISTER_HREF };
            if (state === 'choose_plan') return { label: 'Start free trial', href: trialAvailable ? DASHBOARD_HREF : CHECKOUT_HREF };
            if (state === 'active') return { label: 'Open BubbleChat', href: DASHBOARD_HREF };
            if (state === 'renew') return { label: 'Renew to continue', href: checkoutHref(getSessionPlanId(session)) };
          }
          return { label: 'Learn more', href: '#platforms' };
        }

        function resolveArrow(platform, state) {
          if (platform === 'telegram') return { label: 'See how it works', href: '#how-it-works' };
          if (platform === 'bubble') {
            return {
              label: state === 'guest' ? 'Create your account' : 'Go to dashboard',
              href: state === 'guest' ? SIGNUP_HREF : DASHBOARD_HREF
            };
          }
          if (platform === 'whatsapp') {
            return { label: 'Get on the waitlist', href: '#', action: 'openWhatsappBeta' };
          }
          if (platform === 'facebook' || platform === 'messenger' || platform === 'instagram') {
            return { label: 'Register interest', href: '#', action: 'openInterest', interestPlatform: platform };
          }
          return { label: 'See all platforms', href: '#platforms' };
        }

        function buildPopup(platform, name, status, content) {
          const popup = document.createElement('div');
          popup.className = 'platform-popup';
          popup.setAttribute('data-status', status);
          popup.setAttribute('data-platform', platform);
          popup.setAttribute('role', 'dialog');
          popup.setAttribute('aria-label', name + ' details');

          const cta = resolveCta(platform, currentAuthState, currentSession);
          const arrow = resolveArrow(platform, currentAuthState);

          const interestAttr = cta.interestPlatform ? ` data-interest-platform="${cta.interestPlatform}"` : '';
          const arrowInterestAttr = arrow.interestPlatform ? ` data-interest-platform="${arrow.interestPlatform}"` : '';

          popup.innerHTML = `
            <button type="button" class="pp-pause-btn" aria-label="Pause" title="Pause">
              <svg class="pp-pause-icon" width="10" height="10" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <rect x="6" y="4" width="4" height="16"/>
                <rect x="14" y="4" width="4" height="16"/>
              </svg>
            </button>
            <div class="pp-top">
              <div class="pp-icon" aria-hidden="true">${content.icon}</div>
              <div>
                <div class="pp-name">${name}<span class="pp-badge">${content.pill}</span></div>
                <div class="pp-sub">${content.sub}</div>
              </div>
            </div>
            <div class="pp-headline">${content.headline}</div>
            <div class="pp-message">${content.message}</div>
            <div class="pp-actions">
              <a class="pp-cta" href="${cta.href}" ${cta.action ? `data-action="${cta.action}"` : ''}${interestAttr}>${cta.label}</a>
              <a class="pp-arrow-link" href="${arrow.href}" ${arrow.action ? `data-action="${arrow.action}"` : ''}${arrowInterestAttr}>${arrow.label} <span aria-hidden="true">→</span></a>
            </div>
            <div class="pp-hint">${isTouchDevice ? 'Tap to pause' : 'Hover to pause'}</div>
            <div class="pp-progress"><div class="pp-progress-fill"></div></div>
          `;
          return popup;
        }

        function positionPopup(popup, card, stripEl) {
          const stripRect = stripEl.getBoundingClientRect();
          const cardRect = card.getBoundingClientRect();
          const cardCx = cardRect.left - stripRect.left + cardRect.width / 2;
          const cardCy = cardRect.top  - stripRect.top  + cardRect.height / 2;
          const popupWidth = window.innerWidth <= 700 ? 240 : 260;
          const topOffset = window.innerWidth <= 700 ? 150 : 200;
          popup.style.left = (cardCx - popupWidth / 2) + 'px';
          popup.style.top  = (cardCy - topOffset) + 'px';
        }

        // ---- Progress controller ----
        function createProgressController(el, duration, onComplete) {
          let elapsed = 0;
          let lastTick = null;
          let paused = false;
          let finished = false;
          let rafId = null;

          function tick(now) {
            if (finished) return;
            if (lastTick === null) lastTick = now;
            const delta = now - lastTick;
            lastTick = now;
            if (!paused) elapsed += delta;
            const progress = Math.min(elapsed / duration, 1);
            el.style.transform = 'scaleX(' + progress + ')';
            if (progress >= 1) {
              finished = true;
              onComplete();
              return;
            }
            rafId = requestAnimationFrame(tick);
          }
          rafId = requestAnimationFrame(tick);

          return {
            pause() { paused = true; },
            resume() { paused = false; },
            stop() { finished = true; if (rafId) cancelAnimationFrame(rafId); },
            isPaused() { return paused; }
          };
        }

        // ---- Sequence state ----
        // ---- Sequence state ----
let sequenceRunning = false;
let sectionVisible = false;   // ← moved up (spawnNext reads it)
let currentIndex = 0;
let currentPopup = null;
let currentLayer = null;
let currentProgress = null;
let paused = false;
let hintShown = false;        // ← hint only on first ever pass

        function ensureLayer() {
          if (!currentLayer) {
            currentLayer = document.createElement('div');
            currentLayer.className = 'platform-popup-layer';
            strip.appendChild(currentLayer);
          }
          return currentLayer;
        }

function spawnNext() {
  if (!sequenceRunning) return;

  if (currentIndex >= PLATFORM_ORDER.length) {
    // Finished a full pass — restart from the top while the section is still in view.
    currentIndex = 0;
    window.setTimeout(function () {
      if (sequenceRunning && sectionVisible) spawnNext();
    }, CYCLE_GAP_MS);
    return;
  }

  const platform = PLATFORM_ORDER[currentIndex];
  // …rest unchanged
          const card = strip.querySelector('.platform-strip-item[data-platform="' + platform + '"]');
          if (!card) { currentIndex++; spawnNext(); return; }

          const status = card.getAttribute('data-status') || 'supported';
          const name = (card.querySelector('.platform-strip-name')?.textContent || '').trim();
          const content = CONTENT[platform] || CONTENT._byStatus[status];

          const popup = buildPopup(platform, name, status, content);
          positionPopup(popup, card, strip);

          const layer = ensureLayer();
          layer.innerHTML = '';
          layer.appendChild(popup);
          currentPopup = popup;
          paused = false;

          // ---- Pause interactions ----
          if (!isTouchDevice) {
            popup.addEventListener('mouseenter', pauseSequence);
            popup.addEventListener('mouseleave', resumeSequence);
          }
          // Tap on body (not on links/buttons) toggles pause
          popup.addEventListener('click', function(e) {
            if (e.target.closest('a, button')) return;
            togglePause();
          });

          const pauseBtn = popup.querySelector('.pp-pause-btn');
          if (pauseBtn) {
            pauseBtn.addEventListener('click', function(e) {
              e.stopPropagation();
              togglePause();
            });
          }

          // ---- CTA handler ----
          const ctaEl = popup.querySelector('.pp-cta');
          if (ctaEl) {
            ctaEl.addEventListener('click', function(e) {
              Analytics.platformPopup(platform, 'cta_click');
              const action = ctaEl.getAttribute('data-action');
              if (action === 'openWhatsappBeta') {
                e.preventDefault();
                pauseSequence();
                openInterestModal(null, {
                  type: 'whatsapp_beta',
                  title: 'Join the WhatsApp beta waitlist',
                  subtitle: "We're rolling out access slowly so we get it right. Add your details and we'll reach out when a spot opens.",
                  submitLabel: 'Join waitlist',
                  hideCategory: true
                });
                window.setTimeout(function() { resumeSequence(); }, 300);
                return;
              }
              if (action === 'openInterest') {
                e.preventDefault();
                const interestPlatform = ctaEl.getAttribute('data-interest-platform') || platform;
                const prettyName = interestPlatform.charAt(0).toUpperCase() + interestPlatform.slice(1);
                pauseSequence();
                openInterestModal(null, {
                  type: 'platform_interest',
                  title: 'Notify me about ' + prettyName,
                  subtitle: "We'll email you the moment " + prettyName + " becomes available.",
                  submitLabel: 'Notify me',
                  hideCategory: true
                });
                window.setTimeout(function() { resumeSequence(); }, 300);
                return;
              }
              // Otherwise allow normal navigation
            });
          }

          // ---- Arrow handler ----
          const arrowEl = popup.querySelector('.pp-arrow-link');
          if (arrowEl) {
            arrowEl.addEventListener('click', function(e) {
              Analytics.platformPopup(platform, 'arrow_click');
              const action = arrowEl.getAttribute('data-action');
              if (action === 'openWhatsappBeta') {
                e.preventDefault();
                pauseSequence();
                openInterestModal(null, {
                  type: 'whatsapp_beta',
                  title: 'Join the WhatsApp beta waitlist',
                  subtitle: "We're rolling out access slowly so we get it right. Add your details and we'll reach out when a spot opens.",
                  submitLabel: 'Join waitlist',
                  hideCategory: true
                });
                window.setTimeout(function() { resumeSequence(); }, 300);
                return;
              }
              if (action === 'openInterest') {
                e.preventDefault();
                const interestPlatform = arrowEl.getAttribute('data-interest-platform') || platform;
                const prettyName = interestPlatform.charAt(0).toUpperCase() + interestPlatform.slice(1);
                pauseSequence();
                openInterestModal(null, {
                  type: 'platform_interest',
                  title: 'Notify me about ' + prettyName,
                  subtitle: "We'll email you the moment " + prettyName + " becomes available.",
                  submitLabel: 'Notify me',
                  hideCategory: true
                });
                window.setTimeout(function() { resumeSequence(); }, 300);
                return;
              }
            });
          }

          // ---- Progress bar ----
          const fill = popup.querySelector('.pp-progress-fill');
          if (fill) {
            currentProgress = createProgressController(fill, DISPLAY_MS, function() {
              advanceSequence();
            });
          } else {
            // No progress bar — fall back to plain timer
            currentProgress = null;
            window.setTimeout(advanceSequence, DISPLAY_MS);
          }

          // ---- First-time hint ----
if (!hintShown) {
  hintShown = true;
  popup.classList.add('show-hint');
  window.setTimeout(function() { popup.classList.remove('show-hint'); }, 2400);
}

          Analytics.platformPopup(platform, 'shown');
        }

        function advanceSequence() {
          if (!sequenceRunning) return;
          if (!currentPopup) { currentIndex++; spawnNext(); return; }
          const leaving = currentPopup;
          leaving.classList.add('is-leaving');
          if (currentProgress) currentProgress.stop();
          window.setTimeout(function() {
            if (leaving.parentNode) leaving.remove();
            currentPopup = null;
            currentProgress = null;
            if (!sequenceRunning) return;
            currentIndex++;
            window.setTimeout(spawnNext, GAP_MS);
          }, EXIT_MS);
        }

        function pauseSequence() {
          if (paused) return;
          paused = true;
          if (currentPopup) {
            currentPopup.classList.add('is-paused');
            const icon = currentPopup.querySelector('.pp-pause-icon');
            if (icon) {
              icon.innerHTML = '<polygon points="5,3 19,12 5,21"/>';
            }
            const btn = currentPopup.querySelector('.pp-pause-btn');
            if (btn) { btn.setAttribute('aria-label', 'Resume'); btn.title = 'Resume'; }
          }
          if (currentProgress) currentProgress.pause();
        }

        function resumeSequence() {
          if (!paused) return;
          paused = false;
          if (currentPopup) {
            currentPopup.classList.remove('is-paused');
            const icon = currentPopup.querySelector('.pp-pause-icon');
            if (icon) {
              icon.innerHTML = '<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>';
            }
            const btn = currentPopup.querySelector('.pp-pause-btn');
            if (btn) { btn.setAttribute('aria-label', 'Pause'); btn.title = 'Pause'; }
          }
          if (currentProgress) currentProgress.resume();
        }

        function togglePause() {
          if (paused) resumeSequence();
          else pauseSequence();
        }

    function startSequence() {
  if (sequenceRunning) return;
  sequenceRunning = true;
  paused = false;
  currentIndex = 0;
  spawnNext();
}

        function stopSequence() {
          if (!sequenceRunning && !currentPopup) return;
          sequenceRunning = false;
          paused = false;
          if (currentProgress) currentProgress.stop();
          if (currentPopup && currentPopup.parentNode) currentPopup.remove();
          if (currentLayer && currentLayer.parentNode) currentLayer.remove();
          currentPopup = null;
          currentLayer = null;
          currentProgress = null;
        }

        // ---- Scroll observer (A+C re-fire) ----
// ---- Scroll observer (re-fires on every re-entry; stops on exit) ----
if ('IntersectionObserver' in window) {
  const obs = new IntersectionObserver(function (entries) {
    entries.forEach(function (entry) {
      if (entry.isIntersecting) {
        if (!sectionVisible) {
          sectionVisible = true;
          startSequence();
        }
      } else if (sectionVisible) {
        sectionVisible = false;
        stopSequence();
      }
    });
  }, { threshold: 0.15, rootMargin: '0px 0px -10% 0px' });
  obs.observe(strip);
}

// Don't burn CPU in a background tab.
document.addEventListener('visibilitychange', function () {
  if (document.hidden) {
    stopSequence();
  } else if (sectionVisible) {
    startSequence();
  }
});

// Re-render CTA labels when auth state changes
// (rebuilds the current pop-up's CTA + arrow link)

        // Re-render CTA labels when auth state changes
        // (rebuilds the current pop-up's CTA + arrow link)
        let lastKnownAuthState = currentAuthState;
        setInterval(function() {
          if (currentAuthState !== lastKnownAuthState) {
            lastKnownAuthState = currentAuthState;
            if (currentPopup) {
              const platform = currentPopup.getAttribute('data-platform');
              const status = currentPopup.getAttribute('data-status');
              const name = (currentPopup.querySelector('.pp-name')?.textContent || '').split('\u00A0')[0];
              const content = CONTENT[platform] || CONTENT._byStatus[status];
              if (content) {
                const fresh = buildPopup(platform, name, status, content);
                // swap just the actions
                const oldActions = currentPopup.querySelector('.pp-actions');
                const newActions = fresh.querySelector('.pp-actions');
                if (oldActions && newActions) {
                  oldActions.replaceWith(newActions);
                  // rebind handlers on the new nodes
                  const newCta = currentPopup.querySelector('.pp-cta');
                  const newArrow = currentPopup.querySelector('.pp-arrow-link');
                  if (newCta) {
                    newCta.addEventListener('click', function(e) {
                      Analytics.platformPopup(platform, 'cta_click');
                      const action = newCta.getAttribute('data-action');
                      if (action === 'openWhatsappBeta') {
                        e.preventDefault(); pauseSequence();
                        openInterestModal(null, { type: 'whatsapp_beta', title: 'Join the WhatsApp beta waitlist', subtitle: "We're rolling out access slowly so we get it right. Add your details and we'll reach out when a spot opens.", submitLabel: 'Join waitlist', hideCategory: true });
                        window.setTimeout(resumeSequence, 300);
                      } else if (action === 'openInterest') {
                        e.preventDefault();
                        const ip = newCta.getAttribute('data-interest-platform') || platform;
                        const pn = ip.charAt(0).toUpperCase() + ip.slice(1);
                        pauseSequence();
                        openInterestModal(null, { type: 'platform_interest', title: 'Notify me about ' + pn, subtitle: "We'll email you the moment " + pn + " becomes available.", submitLabel: 'Notify me', hideCategory: true });
                        window.setTimeout(resumeSequence, 300);
                      }
                    });
                  }
                  if (newArrow) {
                    newArrow.addEventListener('click', function(e) {
                      Analytics.platformPopup(platform, 'arrow_click');
                      const action = newArrow.getAttribute('data-action');
                      if (action === 'openWhatsappBeta') {
                        e.preventDefault(); pauseSequence();
                        openInterestModal(null, { type: 'whatsapp_beta', title: 'Join the WhatsApp beta waitlist', subtitle: "We're rolling out access slowly so we get it right. Add your details and we'll reach out when a spot opens.", submitLabel: 'Join waitlist', hideCategory: true });
                        window.setTimeout(resumeSequence, 300);
                      } else if (action === 'openInterest') {
                        e.preventDefault();
                        const ip = newArrow.getAttribute('data-interest-platform') || platform;
                        const pn = ip.charAt(0).toUpperCase() + ip.slice(1);
                        pauseSequence();
                        openInterestModal(null, { type: 'platform_interest', title: 'Notify me about ' + pn, subtitle: "We'll email you the moment " + pn + " becomes available.", submitLabel: 'Notify me', hideCategory: true });
                        window.setTimeout(resumeSequence, 300);
                      }
                    });
                  }
                }
              }
            }
          }
        }, 1500);
      }

      // =========================================================
      // PRICING
      // =========================================================
      function formatAmount(amount) {
        const n = Number(amount);
        if (!Number.isFinite(n)) return '$—';
        if (n >= 1000) return '$' + Math.round(n).toLocaleString();
        if (n >= 1) return '$' + n.toFixed(2).replace(/\.00$/, '');
        return '$' + n.toFixed(3);
      }

      const planCatalog = [
        { id: 'lite', name: 'Lite', desc: 'Just getting started', features: ['150 sessions/month', '15 offerings', '5 FAQs', '1 platform (WhatsApp)', 'Owner only', 'Standard support', 'CBS branding shown'] },
        { id: 'starter', name: 'Starter', desc: 'Testing the waters', features: ['350 sessions/month', '25 offerings', '15 FAQs', '1 platform (WhatsApp)', 'Owner only', 'Standard support', 'CBS branding shown'] },
        { id: 'starterPlus', name: 'Starter Plus', desc: 'A little more room', features: ['550 sessions/month', '35 offerings', '22 FAQs', '2 platforms', 'Owner + 1 staff', 'Standard support', 'CBS branding shown'] },
        { id: 'growth', name: 'Growth', desc: 'Growing teams', features: ['900 sessions/month', '50 offerings', '30 FAQs', '2 platforms', 'Owner + 1 staff', 'Standard support', 'CBS branding shown'] },
        { id: 'pro', name: 'Pro', desc: 'Scaling up', features: ['1,500 sessions/month', '80 offerings', '45 FAQs', '3 platforms', 'Owner + 2 staff', 'Priority support', 'Removable branding'], featured: true },
        { id: 'proPlus', name: 'Pro Plus', desc: 'High-volume teams', features: ['2,500 sessions/month', '130 offerings', '70 FAQs', '3 platforms', 'Owner + 2 staff', 'Priority support', 'Removable branding'] },
        { id: 'business', name: 'Business', desc: 'Full-scale operations', features: ['5,000 sessions/month', 'Unlimited offerings', 'Unlimited FAQs', 'All platforms', 'Owner + Manager + Staff (role-based)', 'Priority support + dedicated onboarding', 'Branding removed'] },
        { id: 'businessPlus', name: 'Business Plus', desc: 'Multi-location scale', features: ['10,000 sessions/month', 'Unlimited offerings', 'Unlimited FAQs', 'All platforms', 'Owner + Manager + Unlimited staff', 'Priority support + dedicated onboarding', 'Branding removed'] }
      ];

      function sanitizePlanFeatures(features) {
        if (!Array.isArray(features)) return [];
        return features.filter(function(f) { return !/analytics/i.test(String(f || '')); });
      }

      const TIER_COLORS_LIGHT = ['#2E64F0', '#1E88C7', '#0E9E8C', '#3AA65B', '#C08A1E', '#D9622B', '#B5473F', '#7C4DFF'];
      const TIER_COLORS_DARK = ['#5B8DFF', '#4DAAE0', '#2FC2AC', '#5FCB80', '#E0B24A', '#F0824C', '#E06B62', '#9E7CFF'];
      function tierAccent(index) {
        const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
        const palette = isDark ? TIER_COLORS_DARK : TIER_COLORS_LIGHT;
        return palette[index % palette.length];
      }

      let pricingPlansData = null;
      let selectedBillingPeriod = 'monthly';

      const FALLBACK_PRICING = {
  region: 'us', currency: 'USD',
  paymentsEnabled: true,          // ← default; only false when server says so
  paymentMethod: null,
  supportedCountries: [],
  plans: {
    lite: { monthly: 9 }, starter: { monthly: 19 }, starterPlus: { monthly: 25 },
    growth: { monthly: 35 }, pro: { monthly: 49 }, proPlus: { monthly: 79 },
    business: { monthly: 139 }, businessPlus: { monthly: 279 }
  },
  payg: { perSession: 0.20 }
};

      function pickNumber() {
        for (let i = 0; i < arguments.length; i++) {
          const v = Number(arguments[i]);
          if (Number.isFinite(v)) return v;
        }
        return NaN;
      }

      function normalizePlansResponse(response) {
        if (!response || typeof response !== 'object') return null;
        const rawPlans = response.plans || response.data || response.items;
        const plans = {};

        function ingest(id, raw) {
          if (!id || !raw || typeof raw !== 'object') return;
          const monthly = pickNumber(raw.monthly, raw.monthlyPrice, raw.priceMonthly, raw.price, raw.amount);
          const yearly = pickNumber(raw.yearly, raw.yearlyPrice, raw.priceYearly);
          const yearlyTotal = pickNumber(raw.yearlyTotal, raw.annual, raw.annualTotal, raw.yearlyAmount);
          plans[String(id)] = {
            monthly: Number.isFinite(monthly) ? monthly : undefined,
            yearly: Number.isFinite(yearly) ? yearly : undefined,
            yearlyTotal: Number.isFinite(yearlyTotal) ? yearlyTotal : undefined,
            name: raw.name || raw.label || undefined,
            desc: raw.desc || raw.description || undefined,
            features: Array.isArray(raw.features) ? raw.features.filter(f => !/analytics/i.test(String(f || ''))) : undefined,
            featured: Boolean(raw.featured || raw.popular || raw.isFeatured)
          };
        }

        if (Array.isArray(rawPlans)) {
          rawPlans.forEach(item => ingest(item && (item.id || item.planId || item.key || item.slug), item));
        } else if (rawPlans && typeof rawPlans === 'object') {
          Object.keys(rawPlans).forEach(id => ingest(id, rawPlans[id]));
        }

        const paygRaw = response.payg || response.payAsYouGo || response.pay_as_you_go || {};
        const perSession = pickNumber(paygRaw.perSession, paygRaw.pricePerSession, paygRaw.rate, paygRaw.amount, paygRaw.price);

        if (!Object.keys(plans).length && !Number.isFinite(perSession)) return null;

        // Region gate — server sends `paymentsEnabled: false` for countries
// that cannot be charged yet. Anything else (missing field, older
// server) defaults to true so existing behaviour is preserved.
const paymentsEnabled = response.paymentsEnabled === false ? false : true;
const paymentMethod = typeof response.paymentMethod === 'string'
  ? response.paymentMethod : null;
const supportedCountries = Array.isArray(response.supportedCountries)
  ? response.supportedCountries.filter(function (c) { return typeof c === 'string'; })
  : [];

return {
  region: response.region || response.country || FALLBACK_PRICING.region,
  currency: response.currency || paygRaw.currency || 'USD',
  paymentsEnabled: paymentsEnabled,
  paymentMethod: paymentMethod,
  supportedCountries: supportedCountries,
  plans,
  payg: { perSession: Number.isFinite(perSession) && perSession > 0 ? perSession : FALLBACK_PRICING.payg.perSession }
};
      }

      async function fetchPricingPlans() {
  try {
    const response = await api.getPlans();
    const normalized = normalizePlansResponse(response);
    if (normalized) {
      return {
        region: normalized.region,
        currency: normalized.currency,
        paymentsEnabled: normalized.paymentsEnabled,
        paymentMethod: normalized.paymentMethod,
        supportedCountries: normalized.supportedCountries,
        plans: Object.assign({}, FALLBACK_PRICING.plans, normalized.plans),
        payg: {
          perSession: normalized.payg && Number.isFinite(normalized.payg.perSession)
            ? normalized.payg.perSession
            : FALLBACK_PRICING.payg.perSession
        }
      };
    }
  } catch (error) {
    console.warn('Pricing API unavailable; falling back to US pricing.', error);
  }
  return {
    region: FALLBACK_PRICING.region,
    currency: FALLBACK_PRICING.currency,
    paymentsEnabled: FALLBACK_PRICING.paymentsEnabled,
    paymentMethod: FALLBACK_PRICING.paymentMethod,
    supportedCountries: FALLBACK_PRICING.supportedCountries,
    plans: Object.assign({}, FALLBACK_PRICING.plans),
    payg: { perSession: FALLBACK_PRICING.payg.perSession }
  };
}

      function buildFeatureListHtml(features) {
        const visible = features.slice(0, 4);
        const rest = features.slice(4);
        let out = visible.map(f => `<li><span class="check">✓</span>${f}</li>`).join('');
        out += rest.map(f => `<li class="hidden-feature"><span class="check">✓</span>${f}</li>`).join('');
        return out;
      }

      function buildPlanCardHtml(plan, index) {
        const priceInfo = pricingPlansData.plans[plan.id] || {};
        const planName = priceInfo.name || plan.name;
        const planDesc = priceInfo.desc || plan.desc;
        const planFeatures = sanitizePlanFeatures((priceInfo.features && priceInfo.features.length) ? priceInfo.features : plan.features);
        const isFeatured = plan.featured || priceInfo.featured;
        const monthly = Number(priceInfo.monthly);
        const yearlyRaw = Number(priceInfo.yearlyTotal != null ? priceInfo.yearlyTotal : priceInfo.yearly);
        let yearlyTotal = NaN;
        if (Number.isFinite(yearlyRaw)) yearlyTotal = (Number.isFinite(monthly) && yearlyRaw <= monthly * 2) ? yearlyRaw * 12 : yearlyRaw;
        else if (Number.isFinite(monthly)) yearlyTotal = monthly * 12 * 0.8;
        const showYearly = selectedBillingPeriod === 'yearly';
        const displayPrice = showYearly ? yearlyTotal : monthly;
        const accent = tierAccent(index);
        const featuredClass = isFeatured ? ' featured' : '';
        const listId = 'planList-' + plan.id;
        const regionLocked = pricingPlansData && pricingPlansData.paymentsEnabled === false;
        
        return `
    <div class="price-card compact${featuredClass}" style="--tier-accent:${accent}" data-plan-id="${plan.id}">
      ${isFeatured ? '<div class="popular-badge">Most popular</div>' : ''}
      <div class="tier"><span class="tier-dot" aria-hidden="true"></span>${planName}</div>
      <div class="tier-desc">${planDesc}</div>
${regionLocked ? `
  <div class="amount amount-masked" aria-live="polite" aria-atomic="true">
    <span class="amount-masked-figure">Pricing not shown in your region</span>
    <span class="region-badge">⏳ Not yet available where you are</span>
  </div>
` : `
  <div class="amount" aria-live="polite" aria-atomic="true">
    <span class="amount-figure">${formatAmount(displayPrice)}</span>
    <span class="amount-suffix">${showYearly ? '/year' : '/mo'}</span>
  </div>
  <div class="amount-note">${showYearly ? 'Billed once a year · Save 20%' : '&nbsp;'}</div>
`}  
      <ul id="${listId}">${buildFeatureListHtml(planFeatures)}</ul>
      <button class="show-all-btn" data-target="${listId}">See all features <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg></button>
      <a href="../Login page/login.html" class="btn ${isFeatured ? 'btn-primary' : 'btn-ghost'}" data-plan="${planName}" data-plan-id="${plan.id}">Choose ${planName}</a>
      <div class="card-feedback" data-plan-feedback="${plan.id}">
        <div class="card-feedback-top">
          <span class="card-feedback-label">What do you think of this price?</span>
          <div class="card-feedback-votes" role="group" aria-label="Rate ${planName} pricing">
            <button type="button" class="card-feedback-vote" data-value="up" aria-pressed="false" aria-label="Thumbs up"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 10v11"/><path d="M15 5.88 14 10h6.31a2 2 0 0 1 1.92 2.56l-2.13 7.34A2 2 0 0 1 18.19 21H5a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.6a2 2 0 0 0 1.6-.8L14 3a1.5 1.5 0 0 1 1.5 1.5c0 .49-.15.98-.5 1.38Z"/></svg></button>
            <button type="button" class="card-feedback-vote" data-value="down" aria-pressed="false" aria-label="Thumbs down"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 14V3"/><path d="M9 18.12 10 14H3.69a2 2 0 0 1-1.92-2.56l2.13-7.34A2 2 0 0 1 5.81 3H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.6a2 2 0 0 0-1.6.8L10 21a1.5 1.5 0 0 1-1.5-1.5c0-.49.15-.98.5-1.38Z"/></svg></button>
          </div>
        </div>
        <div class="card-feedback-reasons"
             data-reasons-up='["Fair price","Good value for features","Cheaper than alternatives","Sessions/limits feel generous","Would recommend to others","Other"]'
             data-reasons-down='["Too expensive","Not enough features for the price","Confusing tiers","Session limit feels low","Missing a feature I need","Better deal elsewhere","Other"]'></div>
        <textarea class="card-feedback-note" placeholder="Add more detail (optional)"></textarea>
        <button type="button" class="card-feedback-note-send">Send</button>
        <div class="card-feedback-thanks"></div>
      </div>
    </div>`;
      }

      function bindFeatureToggles(root) {
        root.querySelectorAll('.show-all-btn').forEach(function(btn) {
          const targetId = btn.getAttribute('data-target');
          const list = document.getElementById(targetId);
          if (!list) return;
          let isExpanded = false;
          btn.addEventListener('click', function() {
            isExpanded = !isExpanded;
            list.querySelectorAll('.hidden-feature').forEach(function(item) {
              item.classList.toggle('show', isExpanded);
            });
            btn.classList.toggle('is-expanded', isExpanded);
            btn.innerHTML = isExpanded
              ? 'Show less <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>'
              : 'See all features <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>';
          });
        });
      }

      function bindCardFeedback(root) {
        root.querySelectorAll('.card-feedback').forEach(function(widget) {
          const planId = widget.getAttribute('data-plan-feedback');
          const votes = Array.from(widget.querySelectorAll('.card-feedback-vote'));
          const reasonsEl = widget.querySelector('.card-feedback-reasons');
          const noteEl = widget.querySelector('.card-feedback-note');
          const sendEl = widget.querySelector('.card-feedback-note-send');
          const thanksEl = widget.querySelector('.card-feedback-thanks');
          let voted = false;
          let selectedReason = null;

          async function sendFeedback(payload) {
            try {
              await api.submitFeedback(Object.assign({ type: 'pricing_rating', planId, page: window.location.pathname }, payload));
            } catch (error) {
              console.warn('Pricing feedback failed to submit:', error);
            }
          }
          function finish() {
            reasonsEl.classList.remove('is-open');
            noteEl.classList.remove('is-open');
            sendEl.classList.remove('is-open');
            thanksEl.innerHTML = '<span class="confetti-emoji">🎉</span> Thanks for the feedback! <span class="confetti-emoji">❤️</span>';
            widget.classList.add('is-submitted');
          }
          votes.forEach(function(vote) {
            vote.addEventListener('click', function() {
              if (voted) return;
              voted = true;
              const value = vote.getAttribute('data-value');
              votes.forEach(function(v) {
                const isChosen = v === vote;
                v.classList.toggle('is-selected', isChosen);
                v.classList.toggle('is-collapsed', !isChosen);
                v.setAttribute('aria-pressed', String(isChosen));
              });
              sendFeedback({ rating: value });
              const reasons = JSON.parse(reasonsEl.getAttribute('data-reasons-' + value));
              reasonsEl.innerHTML = reasons.map(r => '<button type="button" class="card-feedback-chip">' + r + '</button>').join('');
              reasonsEl.classList.add('is-open');
              noteEl.classList.add('is-open');
              sendEl.classList.add('is-open');
              reasonsEl.querySelectorAll('.card-feedback-chip').forEach(function(chip) {
                chip.addEventListener('click', function() {
                  reasonsEl.querySelectorAll('.card-feedback-chip').forEach(c => c.classList.remove('is-selected'));
                  chip.classList.add('is-selected');
                  selectedReason = chip.textContent;
                });
              });
              sendEl.addEventListener('click', function() {
                const note = noteEl.value.trim();
                if (selectedReason || note) sendFeedback({ rating: value, reason: selectedReason || undefined, note: note || undefined });
                finish();
              });
            });
          });
        });
      }

      function updatePaygDisplay() {
        const perSession = pricingPlansData && pricingPlansData.payg ? Number(pricingPlansData.payg.perSession) : NaN;
        const safeRate = Number.isFinite(perSession) && perSession > 0 ? perSession : 0.20;
        const paygEl = document.getElementById('paygPrice');
        if (paygEl) paygEl.textContent = formatAmount(safeRate) + ' per session';
        document.querySelectorAll('.payg-expand-content .rate').forEach(el => { el.textContent = formatAmount(safeRate) + ' per session'; });
        document.querySelectorAll('.payg-expand-content .examples').forEach(el => { el.textContent = '100 sessions = ' + formatAmount(safeRate * 100) + '  ·  1,000 sessions = ' + formatAmount(safeRate * 1000); });
      }

function renderPricingGrid() {
  const grid = document.getElementById('pricingGrid');
  if (!grid || !pricingPlansData) return;
  grid.innerHTML = planCatalog.map((plan, i) => buildPlanCardHtml(plan, i)).join('');
  grid.setAttribute('aria-busy', 'false');
  bindFeatureToggles(grid);
  bindCardFeedback(grid);
  renderAuthUI(currentAuthState, currentShowTrial, currentSession);
  updatePaygDisplay();
  syncRegionNote();   // ← new
}  

      async function initPricing() {
        pricingPlansData = await fetchPricingPlans();
        renderPricingGrid();
      }

      // =========================================================
      // AUTH HELPERS
      // =========================================================
      const LOGIN_HREF = '../Login page/login.html';
      const SIGNUP_HREF = '../Signup page/Signup.html';
      const REGISTER_HREF = '../Business registration page/Business-registration.html';
      const CHECKOUT_HREF = '../Checkout page/Checkout.html';
      const DASHBOARD_HREF = '../Dashboard page/cbs-dashboard/dashboard.html';

      let currentAuthState = 'guest';
      let currentSession = null;
      let currentShowTrial = true;
      const USER_STATES = ['guest', 'signed_in', 'choose_plan', 'active', 'renew'];
      const PLAN_ORDER = planCatalog.map(p => p.id);

      function normalizePlanId(value) {
        if (value == null) return '';
        if (typeof value === 'object') value = value.id || value.planId || value.slug || value.key || value.name || '';
        const compact = String(value).trim().toLowerCase().replace(/[\s_-]+/g, '');
        const map = { lite: 'lite', starter: 'starter', starterplus: 'starterPlus', growth: 'growth', pro: 'pro', proplus: 'proPlus', business: 'business', businessplus: 'businessPlus', payg: 'payg', payasyougo: 'payg' };
        return map[compact] || '';
      }
      function planDisplayName(planId) {
        const id = normalizePlanId(planId);
        const found = planCatalog.find(p => p.id === id);
        return found ? found.name : (id || '');
      }
      function planRank(planId) {
        const id = normalizePlanId(planId);
        return PLAN_ORDER.indexOf(id);
      }
      function checkoutHref(planId) {
        const id = normalizePlanId(planId);
        return id ? (CHECKOUT_HREF + '?plan=' + encodeURIComponent(id)) : CHECKOUT_HREF;
      }
      function getSessionPlanId(session) {
        if (!session || typeof session !== 'object') return '';
        const sub = session.subscription || session.plan || {};
        return normalizePlanId(
          session.planId || session.currentPlanId || session.activePlanId ||
          session.expiredPlanId || session.previousPlanId || session.lastPlanId ||
          session.currentPlan || session.activePlan || session.expiredPlan ||
          session.previousPlan || session.lastPlan || session.planSlug ||
          (typeof session.plan === 'string' ? session.plan : null) ||
          sub.planId || sub.plan || sub.tier || sub.name ||
          (session.user && (session.user.planId || session.user.plan || session.user.tier))
        );
      }
      function isTrialAvailable(session, state) {
        if (state === 'active' || state === 'renew') return false;
        if (!session || typeof session !== 'object') return state === 'guest';
        if (session.trialUsed === true || session.trialUsedUp === true || session.hasUsedTrial === true ||
            session.trialConsumed === true || session.trialExpired === true || session.freeTrialUsed === true ||
            session.trialAvailable === false || session.canStartTrial === false) return false;
        if (session.trialAvailable === true || session.canStartTrial === true ||
            session.trialEligible === true || session.onTrial === true ||
            session.trialActive === true) return true;
        if (session.showTrial === false) return false;
        if (session.showTrial === true) return true;
        return state === 'guest' || state === 'signed_in' || state === 'choose_plan';
      }
      function normalizeUserState(session) {
        if (!session || typeof session !== 'object') return 'guest';
        const raw = String(
          session.state || session.userState || session.accountState ||
          (session.user && (session.user.state || session.user.status)) || ''
        ).trim().toLowerCase().replace(/[\s-]+/g, '_');

        const aliases = {
          guest: 'guest', anonymous: 'guest', unauthenticated: 'guest',
          signed_in: 'signed_in', signedin: 'signed_in', authenticated: 'signed_in',
          onboard: 'signed_in', onboarding: 'signed_in', no_business: 'signed_in',
          get_started: 'signed_in', registered: 'signed_in',
          choose_plan: 'choose_plan', chooseaplan: 'choose_plan', business: 'choose_plan',
          business_registered: 'choose_plan', has_business: 'choose_plan',
          plan_required: 'choose_plan', trial_used: 'choose_plan', trial_used_up: 'choose_plan',
          active: 'active', trial: 'active', free_trial: 'active', subscribed: 'active',
          paid: 'active', dashboard: 'active',
          renew: 'renew', renew_plan: 'renew', expired: 'renew', plan_expired: 'renew',
          subscription_expired: 'renew', active_plan_expired: 'renew',
          past_due: 'renew', pastdue: 'renew'
        };
        if (aliases[raw]) return aliases[raw];

        const authenticated = Boolean(session.authenticated || session.isAuthenticated || (session.user && session.user.id));
        const hasBusiness = Boolean(session.hasBusiness || session.businessRegistered || (session.business && (session.business.id || session.business.registered)));
        const subStatus = String((session.subscription && session.subscription.status) || session.subscriptionStatus || session.planStatus || '').toLowerCase();
        const expiredStatus = ['expired', 'canceled', 'cancelled', 'past_due', 'unpaid', 'inactive'].includes(subStatus);
        const hasActivePlan = Boolean(session.hasActivePlan || session.subscriptionActive || session.onTrial || session.trialActive || (session.subscription && ['active', 'trialing', 'trial'].includes(subStatus)));

        if (!authenticated) return 'guest';
        if (expiredStatus && hasBusiness) return 'renew';
        if (hasActivePlan) return 'active';
        if (hasBusiness) return 'choose_plan';
        return 'signed_in';
      }

      function applyCta(el, label, href) {
        if (!el) return;
        if (label != null) el.textContent = label;
        if (href != null && (el.tagName === 'A' || el.hasAttribute('href'))) el.setAttribute('href', href);
      }

    function applyPaygCta(state, session) {
  const paygCta = document.getElementById('paygCta');
  if (!paygCta) return;

  // Region gate — no checkout possible, offer waitlist instead.
  if (pricingPlansData && pricingPlansData.paymentsEnabled === false) {
    applyCta(paygCta, 'Notify me when available →', '#');
    paygCta.setAttribute('data-action', 'region-interest');
    return;
  }
  paygCta.removeAttribute('data-action');

  if (state === 'guest') applyCta(paygCta, 'Get started with PAYG →', LOGIN_HREF);
  else if (state === 'signed_in') applyCta(paygCta, 'Get started with PAYG →', REGISTER_HREF);
  else if (state === 'choose_plan' || state === 'renew') applyCta(paygCta, 'Get started with PAYG →', checkoutHref('payg'));
  else if (state === 'active') applyCta(paygCta, 'Go to dashboard →', DASHBOARD_HREF);
  else applyCta(paygCta, 'Get started with PAYG →', LOGIN_HREF);
}  

   function applyPricingPlanButtons(state, session) {
  const regionLocked = pricingPlansData && pricingPlansData.paymentsEnabled === false;
  const currentPlanId = getSessionPlanId(session);
  const currentRank = planRank(currentPlanId);

  document.querySelectorAll('a[data-plan]').forEach(function(btn) {
    if (regionLocked) {
      // No checkout available — every plan CTA becomes a waitlist action.
      applyCta(btn, 'Notify me when available', '#');
      btn.setAttribute('data-action', 'region-interest');
      btn.classList.remove('btn-primary');
      btn.classList.add('btn-ghost');
      return;
    }
    btn.removeAttribute('data-action');

    const planName = btn.getAttribute('data-plan') || planDisplayName(btn.getAttribute('data-plan-id')) || 'plan';
    const planId = normalizePlanId(btn.getAttribute('data-plan-id') || planName);
    if (state === 'guest') applyCta(btn, 'Choose ' + planName, LOGIN_HREF);
    else if (state === 'signed_in') applyCta(btn, 'Get started', REGISTER_HREF);
    else if (state === 'choose_plan') applyCta(btn, 'Choose ' + planName, checkoutHref(planId || planName));
    else if (state === 'active' || state === 'renew') {
      const thisRank = planRank(planId);
      if (currentRank >= 0 && thisRank === currentRank) applyCta(btn, 'Renew ' + planName, checkoutHref(planId));
      else if (currentRank >= 0 && thisRank > currentRank) applyCta(btn, 'Upgrade to ' + planName, checkoutHref(planId));
      else applyCta(btn, 'Choose ' + planName, checkoutHref(planId));
    }
  });
}  

      function applyHowItWorksCtas(state, session, trialAvailable) {
        document.querySelectorAll('.how-cta, .how-all-cta').forEach(function(btn) {
          const kind = btn.getAttribute('data-cta-kind') || '';
          if (kind === 'platforms' || kind === 'demo' || kind === 'pricing') return;
          if (state === 'guest') {
            if (kind === 'signup') applyCta(btn, 'Sign up', SIGNUP_HREF);
            else applyCta(btn, btn.getAttribute('data-default-label') || btn.textContent, LOGIN_HREF);
          } else if (state === 'signed_in') {
            applyCta(btn, kind === 'signup' ? 'Get started' : (btn.getAttribute('data-default-label') || btn.textContent), REGISTER_HREF);
          } else if (state === 'choose_plan') {
            if (kind === 'trial' && trialAvailable) applyCta(btn, 'Start free trial', DASHBOARD_HREF);
            else if (kind === 'trial') applyCta(btn, 'Choose a Plan to Continue', CHECKOUT_HREF);
            else if (kind === 'dashboard') applyCta(btn, 'Go to dashboard', DASHBOARD_HREF);
            else applyCta(btn, btn.getAttribute('data-default-label') || btn.textContent, CHECKOUT_HREF);
          } else if (state === 'active') {
            applyCta(btn, kind === 'dashboard' ? 'Go to dashboard' : 'Dashboard', DASHBOARD_HREF);
          } else if (state === 'renew') {
            if (kind === 'dashboard') applyCta(btn, 'Go to dashboard', DASHBOARD_HREF);
            else applyCta(btn, kind === 'trial' ? 'Choose a Plan to Continue' : (btn.getAttribute('data-default-label') || btn.textContent), checkoutHref(getSessionPlanId(session)));
          }
        });
      }

      function applyPrimaryTrialCtas(state, session, trialAvailable) {
        const heroCta = document.getElementById('heroCta');
        const finalCta = document.getElementById('finalCta');
        const stickyCtaBtn = stickyCta ? stickyCta.querySelector('.btn') : null;
        const trialBannerBtn = document.querySelector('#trialBanner .trial-banner-btn');
        const stickyText = document.querySelector('#stickyCta .sticky-text');
        const trialBannerText = document.querySelector('#trialBanner .trial-banner-text');
        const expiredPlan = getSessionPlanId(session);

        if (state === 'guest') {
          applyCta(heroCta, 'Start your 3-day free trial', LOGIN_HREF);
          applyCta(finalCta, 'Start free trial', LOGIN_HREF);
          applyCta(stickyCtaBtn, 'Start free trial', LOGIN_HREF);
          applyCta(trialBannerBtn, 'Start free trial →', LOGIN_HREF);
          if (stickyText) stickyText.textContent = '🚀 Start your free trial today';
          if (trialBannerText) trialBannerText.innerHTML = '<strong>Start free:</strong> 3-day trial with full Growth features. No credit card required.';
        } else if (state === 'signed_in') {
          applyCta(heroCta, 'Get started', REGISTER_HREF);
          applyCta(finalCta, 'Get started', REGISTER_HREF);
          applyCta(stickyCtaBtn, 'Get started', REGISTER_HREF);
          applyCta(trialBannerBtn, 'Get started →', REGISTER_HREF);
          if (stickyText) stickyText.textContent = '🚀 Register your business to continue';
          if (trialBannerText) trialBannerText.innerHTML = '<strong>Next step:</strong> Register your business to start automating conversations.';
        } else if (state === 'choose_plan' && trialAvailable) {
          applyCta(heroCta, 'Start your 3-day free trial', DASHBOARD_HREF);
          applyCta(finalCta, 'Start free trial', DASHBOARD_HREF);
          applyCta(stickyCtaBtn, 'Start free trial', DASHBOARD_HREF);
          applyCta(trialBannerBtn, 'Start free trial →', DASHBOARD_HREF);
          if (stickyText) stickyText.textContent = '🚀 Start your free trial today';
        } else if (state === 'choose_plan') {
          applyCta(heroCta, 'Choose a Plan to Continue', CHECKOUT_HREF);
          applyCta(finalCta, 'Choose a Plan to Continue', CHECKOUT_HREF);
          applyCta(stickyCtaBtn, 'Choose a Plan to Continue', CHECKOUT_HREF);
          applyCta(trialBannerBtn, 'Choose a Plan to Continue →', CHECKOUT_HREF);
          if (stickyText) stickyText.textContent = 'Choose a plan to continue';
          if (trialBannerText) trialBannerText.innerHTML = '<strong>Trial ended:</strong> Choose a plan to keep using CloudBotServices.';
        } else if (state === 'active') {
          applyCta(heroCta, 'Dashboard', DASHBOARD_HREF);
          applyCta(finalCta, 'Dashboard', DASHBOARD_HREF);
          applyCta(stickyCtaBtn, 'Dashboard', DASHBOARD_HREF);
          applyCta(trialBannerBtn, 'Dashboard →', DASHBOARD_HREF);
          if (stickyText) stickyText.textContent = 'Go to your dashboard';
        } else if (state === 'renew') {
          const renewHref = checkoutHref(expiredPlan);
          applyCta(heroCta, 'Renew plan', renewHref);
          applyCta(finalCta, 'Renew plan', renewHref);
          applyCta(stickyCtaBtn, 'Renew plan', renewHref);
          applyCta(trialBannerBtn, 'Renew plan →', renewHref);
          if (stickyText) stickyText.textContent = 'Your plan has expired — renew to continue';
          if (trialBannerText) trialBannerText.innerHTML = '<strong>Plan expired:</strong> Renew your plan to keep automation running.';
        }

        const roadmapLink = document.querySelector('.roadmap-card-link');
        if (roadmapLink) {
          if (state === 'guest') applyCta(roadmapLink, 'Register now for early access →', LOGIN_HREF);
          else if (state === 'signed_in') applyCta(roadmapLink, 'Register now for early access →', REGISTER_HREF);
          else if (state === 'choose_plan') applyCta(roadmapLink, trialAvailable ? 'Go to dashboard →' : 'Choose a plan →', trialAvailable ? DASHBOARD_HREF : CHECKOUT_HREF);
          else if (state === 'active') applyCta(roadmapLink, 'Go to dashboard →', DASHBOARD_HREF);
          else if (state === 'renew') applyCta(roadmapLink, 'Renew plan →', checkoutHref(expiredPlan));
        }
      }

      function bindUserMenu() {
        const userChip = document.getElementById('userChip');
        const userDropdown = document.getElementById('userDropdown');
        if (!userChip || !userDropdown) return;

        function trapFocus(e) {
          if (e.key !== 'Tab' || userDropdown.hidden) return;
          const focusable = userDropdown.querySelectorAll('button, a, [tabindex]:not([tabindex="-1"])');
          if (focusable.length === 0) return;
          const first = focusable[0];
          const last = focusable[focusable.length - 1];
          if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
          else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
        }

        userChip.addEventListener('click', function(e) {
          e.stopPropagation();
          const expanded = userChip.getAttribute('aria-expanded') === 'true';
          userChip.setAttribute('aria-expanded', !expanded);
          userDropdown.hidden = expanded;
          userDropdown.classList.toggle('show', !expanded);
          if (!expanded) {
            setTimeout(function() {
              const focusable = userDropdown.querySelectorAll('button, a, [tabindex]:not([tabindex="-1"])');
              if (focusable.length) focusable[0].focus();
              document.addEventListener('keydown', trapFocus);
            }, 10);
          } else {
            document.removeEventListener('keydown', trapFocus);
          }
        });

        document.addEventListener('click', function(e) {
          if (!userChip.contains(e.target) && !userDropdown.contains(e.target)) {
            userChip.setAttribute('aria-expanded', 'false');
            userDropdown.hidden = true;
            userDropdown.classList.remove('show');
            document.removeEventListener('keydown', trapFocus);
          }
        });

        const logoutBtn = document.getElementById('logoutBtn');
        if (logoutBtn) {
          logoutBtn.addEventListener('click', async function() {
            const button = this;
            button.disabled = true;
            try {
              await api.logout();
              showToast('Logged out successfully', 'success');
            } catch (error) {
              console.error('Logout failed:', error);
              showToast('Logout failed. Please try again.', 'error');
            } finally {
              button.disabled = false;
              await refreshAuthUI();
            }
          });
        }
      }

      function renderAuthUI(state, showTrial, session) {
        if (session === undefined) session = currentSession;
        if (showTrial === undefined) showTrial = currentShowTrial;
        currentSession = session || null;
        currentAuthState = USER_STATES.includes(state) ? state : 'guest';
        const trialAvailable = isTrialAvailable(currentSession, currentAuthState);
        currentShowTrial = showTrial !== undefined ? Boolean(showTrial) : trialAvailable;
        document.documentElement.setAttribute('data-user-state', currentAuthState);

        if (currentAuthState === 'active') setTrialContentVisible(false);
        else if (currentAuthState === 'renew' || (currentAuthState === 'choose_plan' && !trialAvailable)) setTrialContentVisible(true);
        else setTrialContentVisible(currentShowTrial);

        applyPaygCta(currentAuthState, currentSession);
        applyPricingPlanButtons(currentAuthState, currentSession);
        applyPrimaryTrialCtas(currentAuthState, currentSession, trialAvailable);
        applyHowItWorksCtas(currentAuthState, currentSession, trialAvailable);

        const authActions = document.getElementById('authActions');
        const heroCta = document.getElementById('heroCta');
        const finalCta = document.getElementById('finalCta');
        if (!authActions || !heroCta || !finalCta) return;

        const initials = String((currentSession && (currentSession.initials || (currentSession.user && currentSession.user.initials))) || 'CB').slice(0, 2).toUpperCase();
        const expiredPlan = getSessionPlanId(currentSession);

        if (currentAuthState === 'guest') {
          authActions.innerHTML = '<div class="auth-buttons"><a href="' + LOGIN_HREF + '" class="btn btn-ghost">Log in</a><a href="' + SIGNUP_HREF + '" class="btn btn-primary">Sign up</a></div>';
        } else if (currentAuthState === 'signed_in') {
          authActions.innerHTML = '<a href="' + REGISTER_HREF + '" class="btn btn-primary">Get started</a>';
        } else if (currentAuthState === 'choose_plan') {
          const navLabel = trialAvailable ? 'Start free trial' : 'Choose a plan';
          const navHref = trialAvailable ? DASHBOARD_HREF : CHECKOUT_HREF;
          authActions.innerHTML = '<a href="' + navHref + '" class="btn btn-primary">' + navLabel + '</a>';
        } else if (currentAuthState === 'renew') {
          authActions.innerHTML = '<a href="' + checkoutHref(expiredPlan) + '" class="btn btn-primary">Renew plan</a>';
        } else if (currentAuthState === 'active') {
          authActions.innerHTML = '<div class="user-menu"><button class="user-chip" id="userChip" aria-expanded="false" aria-haspopup="true"><span class="avatar">' + initials + '</span>Dashboard<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg></button><div id="userDropdown" class="user-dropdown" hidden><a href="' + DASHBOARD_HREF + '#account" class="user-dropdown-link">Account settings</a><a href="' + DASHBOARD_HREF + '#billing" class="user-dropdown-link">Billing &amp; plan</a><div class="user-dropdown-divider"></div><button id="logoutBtn" class="user-dropdown-btn">Log out</button></div></div>';
          setTimeout(bindUserMenu, 0);
        }
      }

      async function refreshAuthUI(retries = 2) {
        for (let attempt = 0; attempt <= retries; attempt++) {
          try {
            const session = await api.getSession();
            const userState = normalizeUserState(session);
            const showTrial = session && session.showTrial !== undefined ? session.showTrial : (userState !== 'active' && userState !== 'renew');
            renderAuthUI(userState, showTrial, session);
            return;
          } catch (error) {
            if (attempt === retries) {
              console.warn('Session API unavailable; using guest state.', error);
              renderAuthUI('guest', true, null);
            } else {
              await new Promise(r => setTimeout(r, 600 * (attempt + 1)));
            }
          }
        }
      }

      // =========================================================
      // BILLING TOGGLE
      // =========================================================
      const billMonthly = document.getElementById('billMonthly');
      const billYearly = document.getElementById('billYearly');

      function setBilling(period) {
        selectedBillingPeriod = period === 'yearly' ? 'yearly' : 'monthly';
        if (!billMonthly || !billYearly) return;
        const isYearly = selectedBillingPeriod === 'yearly';
        billMonthly.classList.toggle('is-active', !isYearly);
        billYearly.classList.toggle('is-active', isYearly);
        billMonthly.setAttribute('aria-selected', String(!isYearly));
        billYearly.setAttribute('aria-selected', String(isYearly));
        Analytics.pricingInteraction('all', selectedBillingPeriod, 'toggle');
        renderPricingGrid();
      }
      if (billMonthly) billMonthly.addEventListener('click', () => setBilling('monthly'));
      if (billYearly) billYearly.addEventListener('click', () => setBilling('yearly'));

      // =========================================================
      // BENEFITS CAROUSEL
      // =========================================================
      const testimonialsData = [
        { title: 'Respond faster', icon: '⚡', desc: 'Automate routine customer questions and replies so your business can respond quickly without manually handling every conversation.' },
        { title: 'Automate repetitive conversations', icon: '🤖', desc: 'Use configurable rules and AI-assisted automation for FAQs, customer requests, order flows, and other repetitive interactions.' },
        { title: 'Keep customers moving', icon: '🛒', desc: 'Guide customers through conversations, orders, payment links, and other supported workflows without unnecessary back-and-forth.' },
        { title: 'Stay in control', icon: '🎛️', desc: 'Monitor your automation, review activity, and hand conversations to a real person whenever human assistance is needed.' }
      ];

      const tTrack = document.getElementById('testimonialTrack');
      const tDots = document.getElementById('testimonialDots');
      const prevBtn = document.getElementById('prevBtn');
      const nextBtn = document.getElementById('nextBtn');
      const tPlayToggle = document.getElementById('testimonialPlayToggle');
      const tPlaySvg = document.getElementById('testimonialPlaySvg');
      const tProgressFill = document.getElementById('testimonialProgressFill');
      const tProgressLabel = document.getElementById('testimonialProgressLabel');
      const tViewAllBtn = document.getElementById('testimonialViewAllBtn');
      const tViewAllIcon = document.getElementById('testimonialViewAllIcon');
      const tAllGrid = document.getElementById('testimonialAllGrid');

      let tCurrent = 0;
      const totalSlides = testimonialsData.length;
      let autoSlideInterval = null;
      let isPaused = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

      function buildTestimonialSlide(t, i) {
        const slide = document.createElement('div');
        slide.className = 'testimonial-slide benefit-slide';
        slide.setAttribute('role', 'group');
        slide.setAttribute('aria-label', 'Benefit ' + (i + 1) + ' of ' + totalSlides);
        slide.setAttribute('aria-current', i === tCurrent ? 'step' : 'false');
        slide.innerHTML = `<div class="benefit-icon" aria-hidden="true">${t.icon}</div><h3 class="benefit-title">${t.title}</h3><p class="benefit-description">${t.desc}</p>`;
        return slide;
      }
      function buildTestimonialAllCard(t) {
        const card = document.createElement('div');
        card.className = 'testimonial-all-card benefit-all-card';
        card.innerHTML = `<div class="benefit-icon" aria-hidden="true">${t.icon}</div><div class="all-quote"><strong>${t.title}</strong></div><div class="all-attribution">${t.desc}</div>`;
        return card;
      }
      function renderTestimonials() {
        if (!tTrack || !tDots || !tAllGrid) return;
        tTrack.innerHTML = '';
        testimonialsData.forEach((t, i) => tTrack.appendChild(buildTestimonialSlide(t, i)));
        tDots.innerHTML = '';
        testimonialsData.forEach((_, i) => {
          const dot = document.createElement('button');
          dot.setAttribute('aria-label', 'Go to benefit ' + (i + 1));
          dot.setAttribute('aria-current', i === tCurrent ? 'step' : 'false');
          dot.addEventListener('click', () => goToSlide(i));
          tDots.appendChild(dot);
        });
        tAllGrid.innerHTML = '';
        testimonialsData.forEach(t => tAllGrid.appendChild(buildTestimonialAllCard(t)));
        updateTestimonialUI();
      }
      function updateTestimonialUI() {
        if (!tTrack || !tDots || !tProgressFill || !tProgressLabel || !tPlaySvg || !tPlayToggle) return;
        tTrack.querySelectorAll('.testimonial-slide').forEach((s, i) => {
          const on = i === tCurrent;
          s.classList.toggle('is-active', on);
          s.setAttribute('aria-current', on ? 'step' : 'false');
          s.setAttribute('aria-hidden', on ? 'false' : 'true');
        });
        tTrack.style.transform = 'none';
        tDots.querySelectorAll('button').forEach((d, i) => {
          d.classList.toggle('is-active', i === tCurrent);
          d.setAttribute('aria-current', i === tCurrent ? 'step' : 'false');
        });
        tProgressFill.style.width = ((tCurrent + 1) / totalSlides) * 100 + '%';
        tProgressLabel.textContent = 'Benefit ' + (tCurrent + 1) + ' of ' + totalSlides;
        tPlaySvg.innerHTML = isPaused ? '<polygon points="5,3 19,12 5,21"/>' : '<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>';
        tPlayToggle.setAttribute('aria-label', isPaused ? 'Resume auto-play' : 'Pause auto-play');
        tPlayToggle.title = isPaused ? 'Resume auto-advance' : 'Pause auto-advance';
      }
      function goToSlide(i) { tCurrent = i; updateTestimonialUI(); resetBenefitAuto(); Analytics.carouselInteract('benefits', i, 'slide_to'); }
      function nextSlide() { goToSlide((tCurrent + 1) % totalSlides); }
      function prevSlide() { goToSlide((tCurrent - 1 + totalSlides) % totalSlides); }
      function startBenefitAuto() { if (autoSlideInterval) clearInterval(autoSlideInterval); if (!isPaused) autoSlideInterval = setInterval(nextSlide, 5000); }
      function resetBenefitAuto() { if (autoSlideInterval) { clearInterval(autoSlideInterval); startBenefitAuto(); } }
      function toggleBenefitPlay() { isPaused = !isPaused; if (isPaused) clearInterval(autoSlideInterval); else startBenefitAuto(); updateTestimonialUI(); Analytics.track('carousel_play_toggle', { carousel: 'benefits', paused: isPaused }); }

      if (prevBtn) prevBtn.addEventListener('click', prevSlide);
      if (nextBtn) nextBtn.addEventListener('click', nextSlide);
      if (tPlayToggle) tPlayToggle.addEventListener('click', toggleBenefitPlay);

      const tCarousel = document.getElementById('testimonialCarousel');
      if (tCarousel) {
        document.addEventListener('keydown', function(e) {
          if (document.activeElement && tCarousel.contains(document.activeElement)) {
            if (e.key === 'ArrowLeft') { e.preventDefault(); prevSlide(); }
            else if (e.key === 'ArrowRight') { e.preventDefault(); nextSlide(); }
            else if (e.key === ' ' || e.key === 'Spacebar') { e.preventDefault(); toggleBenefitPlay(); }
          }
        });
        tCarousel.addEventListener('mouseenter', () => { if (!isPaused) clearInterval(autoSlideInterval); });
        tCarousel.addEventListener('mouseleave', () => { if (!isPaused) startBenefitAuto(); });
        tCarousel.addEventListener('focusin', () => { if (!isPaused) clearInterval(autoSlideInterval); });
        tCarousel.addEventListener('focusout', (e) => {
          if (!tCarousel.contains(e.relatedTarget) && !isPaused) startBenefitAuto();
        });

        let touchStartX = 0, touchEndX = 0;
        tCarousel.addEventListener('touchstart', (e) => { touchStartX = e.changedTouches[0].screenX; }, { passive: true });
        tCarousel.addEventListener('touchend', (e) => {
          touchEndX = e.changedTouches[0].screenX;
          const diff = touchStartX - touchEndX;
          if (Math.abs(diff) > 50) { if (diff > 0) nextSlide(); else prevSlide(); }
        }, { passive: true });
      }

      document.addEventListener('visibilitychange', function() {
        if (document.hidden) { if (autoSlideInterval) clearInterval(autoSlideInterval); }
        else if (!isPaused) startBenefitAuto();
      });

      renderTestimonials();
      startBenefitAuto();

      if (tViewAllBtn && tAllGrid && tViewAllIcon) {
        tViewAllBtn.addEventListener('click', function() {
          const expanded = this.getAttribute('aria-expanded') === 'true';
          this.setAttribute('aria-expanded', !expanded);
          tAllGrid.hidden = expanded;
          tViewAllIcon.textContent = expanded ? '▼' : '▲';
          if (!expanded) tAllGrid.scrollIntoView({ behavior: 'smooth', block: 'center' });
        });
      }

      // =========================================================
      // HOW IT WORKS CAROUSEL
      // =========================================================
      const howSteps = [
        { icon: '✍️', title: 'Sign up', desc: 'Create your CloudBotServices account with your email and password. No credit card is required to get started.', takeaway: '✅ Your account is ready', time: '~1 minute', ctaLabel: 'Sign up', ctaHref: '../Signup page/Signup.html', ctaKind: 'signup' },
        { icon: '🎁', title: 'Start your free trial', desc: 'Choose the 3-day free trial during signup and get access to the core toolkit before committing to a paid plan.', takeaway: '✅ 3 days to test the full experience', time: '~1 minute', ctaLabel: 'Start free trial', ctaHref: '../Login page/login.html', ctaKind: 'trial' },
        { icon: '🏢', title: 'Register your business', desc: "Complete your business profile so your bot has the information it needs to answer customers accurately. Even if your industry isn't live yet, you can register now and we'll notify you when automation for your category is ready.", takeaway: '✅ Give your bot the right business context', time: '~3 minutes', ctaLabel: 'Business registration', ctaHref: '../Login page/login.html', ctaKind: 'register' },
        { icon: '📊', title: 'Open your dashboard', desc: 'Use the dashboard as your control center for your bot, conversations, orders, settings, billing, and available analytics.', takeaway: '✅ Everything in one place', time: 'Instant', ctaLabel: 'Go to dashboard', ctaHref: '../Login page/login.html', ctaKind: 'dashboard' },
        { icon: '🔗', title: 'Connect your customer platforms', desc: 'Connect the channels your customers already use. Telegram and BubbleChat (our own web chat platform) are live today, WhatsApp is in beta access, and more channels are on the way.', takeaway: '✅ Meet customers where they already are', time: '~2 minutes', ctaLabel: 'See supported platforms', ctaHref: '#platforms', ctaKind: 'platforms' },
        { icon: '▶️', title: 'Watch your bot in action', desc: 'Test the bot, review conversations, confirm your automated replies, and make adjustments before sending real customers through the experience.', takeaway: '✅ Test before you go live', time: '~2 minutes', ctaLabel: 'See the product demo', ctaHref: '#product-demo', ctaKind: 'demo' },
        { icon: '💳', title: 'Choose a plan after your trial', desc: 'When the 3-day trial ends, choose the plan that fits your usage. Nothing should be charged automatically just because the trial ended; the account can pause until a paid plan is selected.', takeaway: '✅ Upgrade when you are ready', time: 'After trial', ctaLabel: 'View pricing', ctaHref: '#pricing', ctaKind: 'pricing' }
      ];

      const howCarousel = document.getElementById('howCarousel');
      const howTrack = document.getElementById('howTrack');
      const howDots = document.getElementById('howDots');
      const howPrev = document.getElementById('howPrev');
      const howNext = document.getElementById('howNext');
      const howPlayToggle = document.getElementById('howPlayToggle');
      const howPlaySvg = document.getElementById('howPlaySvg');
      const howProgressFill = document.getElementById('howProgressFill');
      const howProgressLabel = document.getElementById('howProgressLabel');
      const howViewAllBtn = document.getElementById('howViewAllBtn');
      const howViewAllIcon = document.getElementById('howViewAllIcon');
      const howAllSteps = document.getElementById('howAllSteps');
      const howAllGrid = document.getElementById('howAllGrid');

      let howCurrent = 0;
      const howTotal = howSteps.length;
      let howAutoInterval = null;
      let howPaused = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

      function buildHowSlide(step, i) {
        const slide = document.createElement('div');
        slide.className = 'how-slide';
        slide.setAttribute('role', 'group');
        slide.setAttribute('aria-label', 'Step ' + (i + 1) + ' of ' + howTotal);
        slide.setAttribute('aria-current', i === howCurrent ? 'step' : 'false');
        slide.innerHTML = `
          <div class="step-badge">${i + 1}</div>
          <span class="step-icon" aria-hidden="true">${step.icon}</span>
          <div class="step-number">Step ${i + 1}</div>
          <h3>${step.title}</h3>
          <p>${step.desc}</p>
          ${step.takeaway ? `<div class="how-takeaway">${step.takeaway}</div>` : ''}
          <div class="how-time">⏱️ ${step.time}</div>
          ${step.ctaLabel && step.ctaHref ? `<a class="btn btn-ghost how-cta" data-cta-kind="${step.ctaKind || ''}" data-default-label="${step.ctaLabel}" href="${step.ctaHref}">${step.ctaLabel}</a>` : ''}
        `;
        return slide;
      }
      function buildHowAllCard(step, i) {
        const card = document.createElement('div');
        card.className = 'how-all-card';
        card.innerHTML = `
          <div class="how-all-number">Step ${i + 1}</div>
          <div class="how-all-icon" aria-hidden="true">${step.icon}</div>
          <h4>${step.title}</h4>
          <p>${step.desc}</p>
          ${step.takeaway ? `<div class="how-all-takeaway">${step.takeaway}</div>` : ''}
          <div class="how-all-time">⏱️ ${step.time}</div>
          ${step.ctaLabel && step.ctaHref ? `<a class="btn btn-ghost how-all-cta" data-cta-kind="${step.ctaKind || ''}" data-default-label="${step.ctaLabel}" href="${step.ctaHref}">${step.ctaLabel}</a>` : ''}
        `;
        return card;
      }
      function renderHow() {
        if (!howTrack || !howDots || !howAllGrid) return;
        howTrack.innerHTML = '';
        howSteps.forEach((step, i) => howTrack.appendChild(buildHowSlide(step, i)));
        howDots.innerHTML = '';
        howSteps.forEach((_, i) => {
          const dot = document.createElement('button');
          dot.setAttribute('aria-label', 'Go to step ' + (i + 1));
          dot.setAttribute('aria-current', i === howCurrent ? 'step' : 'false');
          dot.addEventListener('click', () => goToHowSlide(i));
          howDots.appendChild(dot);
        });
        howAllGrid.innerHTML = '';
        howSteps.forEach((step, i) => howAllGrid.appendChild(buildHowAllCard(step, i)));
        updateHowUI();
      }
      function updateHowUI() {
        if (!howTrack || !howDots || !howProgressFill || !howProgressLabel || !howPlaySvg || !howPlayToggle) return;
        howTrack.querySelectorAll('.how-slide').forEach((s, i) => s.setAttribute('aria-current', i === howCurrent ? 'step' : 'false'));
        howDots.querySelectorAll('button').forEach((d, i) => {
          d.classList.toggle('is-active', i === howCurrent);
          d.setAttribute('aria-current', i === howCurrent ? 'step' : 'false');
        });
        howProgressFill.style.width = ((howCurrent + 1) / howTotal) * 100 + '%';
        howProgressLabel.textContent = 'Step ' + (howCurrent + 1) + ' of ' + howTotal;
        howPlaySvg.innerHTML = howPaused ? '<polygon points="5,3 19,12 5,21"/>' : '<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>';
        howPlayToggle.setAttribute('aria-label', howPaused ? 'Resume auto-play' : 'Pause auto-play');
        howPlayToggle.title = howPaused ? 'Resume auto-advance' : 'Pause auto-advance';
      }
      function goToHowSlide(i) {
        howCurrent = i;
        if (howTrack) howTrack.style.transform = 'translateX(-' + (howCurrent * 100) + '%)';
        updateHowUI();
        resetHowAuto();
        Analytics.carouselInteract('how-it-works', i, 'slide_to');
      }
      function nextHowSlide() { goToHowSlide((howCurrent + 1) % howTotal); }
      function prevHowSlide() { goToHowSlide((howCurrent - 1 + howTotal) % howTotal); }
      function startHowAuto() { if (howAutoInterval) clearInterval(howAutoInterval); if (!howPaused) howAutoInterval = setInterval(nextHowSlide, 6000); }
      function resetHowAuto() { if (howAutoInterval) { clearInterval(howAutoInterval); startHowAuto(); } }
      function toggleHowPlay() { howPaused = !howPaused; if (howPaused) clearInterval(howAutoInterval); else startHowAuto(); updateHowUI(); Analytics.track('carousel_play_toggle', { carousel: 'how-it-works', paused: howPaused }); }

      if (howPrev) howPrev.addEventListener('click', prevHowSlide);
      if (howNext) howNext.addEventListener('click', nextHowSlide);
      if (howPlayToggle) howPlayToggle.addEventListener('click', toggleHowPlay);

      if (howCarousel) {
        document.addEventListener('keydown', function(e) {
          if (document.activeElement && howCarousel.contains(document.activeElement)) {
            if (e.key === 'ArrowLeft') { e.preventDefault(); prevHowSlide(); }
            else if (e.key === 'ArrowRight') { e.preventDefault(); nextHowSlide(); }
            else if (e.key === ' ' || e.key === 'Spacebar') { e.preventDefault(); toggleHowPlay(); }
          }
        });
        howCarousel.addEventListener('mouseenter', () => { if (!howPaused) clearInterval(howAutoInterval); });
        howCarousel.addEventListener('mouseleave', () => { if (!howPaused) startHowAuto(); });
        howCarousel.addEventListener('focusin', () => { if (!howPaused) clearInterval(howAutoInterval); });
        howCarousel.addEventListener('focusout', (e) => {
          if (!howCarousel.contains(e.relatedTarget) && !howPaused) startHowAuto();
        });

        let howTouchStartX = 0, howTouchEndX = 0;
        howCarousel.addEventListener('touchstart', (e) => { howTouchStartX = e.changedTouches[0].screenX; }, { passive: true });
        howCarousel.addEventListener('touchend', (e) => {
          howTouchEndX = e.changedTouches[0].screenX;
          const diff = howTouchStartX - howTouchEndX;
          if (Math.abs(diff) > 50) { if (diff > 0) nextHowSlide(); else prevHowSlide(); }
        }, { passive: true });
      }

      renderHow();
      goToHowSlide(0);
      startHowAuto();
      applyHowItWorksCtas(currentAuthState, currentSession, isTrialAvailable(currentSession, currentAuthState));

      if (howViewAllBtn && howAllSteps && howViewAllIcon) {
        howViewAllBtn.addEventListener('click', function() {
          const expanded = this.getAttribute('aria-expanded') === 'true';
          this.setAttribute('aria-expanded', !expanded);
          howAllSteps.hidden = expanded;
          howViewAllIcon.textContent = expanded ? '▼' : '▲';
          if (!expanded) howAllSteps.scrollIntoView({ behavior: 'smooth', block: 'center' });
        });
      }

      // =========================================================
      // FADE SECTIONS
      // =========================================================
      const fadeSections = document.querySelectorAll('.fade-section');
      function makeAllVisible() { fadeSections.forEach(el => el.classList.add('is-visible')); }
      if ('IntersectionObserver' in window) {
        const fadeObserver = new IntersectionObserver(function(entries) {
          entries.forEach(function(entry) {
            if (entry.isIntersecting) {
              entry.target.classList.add('is-visible');
              fadeObserver.unobserve(entry.target);
            }
          });
        }, { threshold: 0.1 });
        fadeSections.forEach(function(el) {
          const rect = el.getBoundingClientRect();
          if (rect.top < window.innerHeight && rect.bottom > 0) el.classList.add('is-visible');
          else fadeObserver.observe(el);
        });
        setTimeout(function() {
          fadeSections.forEach(el => { if (!el.classList.contains('is-visible')) el.classList.add('is-visible'); });
        }, 2000);
      } else makeAllVisible();

      // =========================================================
      // LINKS ACCORDION
      // =========================================================
      const accordionMedia = window.matchMedia('(max-width: 520px)');
      const accordionColumns = Array.from(document.querySelectorAll('[data-accordion]'));

      function syncLinkAccordions() {
        accordionColumns.forEach(function(col) {
          const btn = col.querySelector('.links-accordion-btn');
          const wrapper = col.querySelector('.links-wrapper');
          if (!btn || !wrapper) return;
          if (!accordionMedia.matches) {
            btn.setAttribute('aria-expanded', 'false');
            wrapper.classList.remove('is-open');
            wrapper.style.maxHeight = '';
          } else {
            wrapper.style.maxHeight = wrapper.classList.contains('is-open') ? wrapper.scrollHeight + 'px' : '0px';
          }
        });
      }

      accordionColumns.forEach(function(col) {
        const btn = col.querySelector('.links-accordion-btn');
        const wrapper = col.querySelector('.links-wrapper');
        if (!btn || !wrapper) return;
        function setHeight() {
          if (accordionMedia.matches) wrapper.style.maxHeight = wrapper.classList.contains('is-open') ? wrapper.scrollHeight + 'px' : '0px';
          else wrapper.style.maxHeight = '';
        }
        btn.addEventListener('click', function() {
          if (!accordionMedia.matches) return;
          const isOpen = btn.getAttribute('aria-expanded') === 'true';
          document.querySelectorAll('[data-accordion]').forEach(function(other) {
            if (other !== col) {
              const otherBtn = other.querySelector('.links-accordion-btn');
              const otherWrapper = other.querySelector('.links-wrapper');
              if (otherBtn && otherWrapper) {
                otherBtn.setAttribute('aria-expanded', 'false');
                otherWrapper.classList.remove('is-open');
                otherWrapper.style.maxHeight = '0px';
              }
            }
          });
          btn.setAttribute('aria-expanded', String(!isOpen));
          wrapper.classList.toggle('is-open', !isOpen);
          setHeight();
        });
        window.addEventListener('resize', setHeight);
      });
      accordionMedia.addEventListener('change', syncLinkAccordions);
      syncLinkAccordions();

      // =========================================================
      // PAYG EXPAND
      // =========================================================
      (function() {
        const toggleBtn = document.getElementById('paygToggleBtn');
        const expandWrap = document.getElementById('paygExpandWrap');
        const toggleLabel = document.getElementById('paygToggleLabel');
        const arrowIcon = document.getElementById('paygArrowIcon');
        const paygCard = document.getElementById('paygCard');
        if (!toggleBtn || !expandWrap || !toggleLabel || !arrowIcon || !paygCard) return;
        let expanded = false;
        function updatePaygHeight() { expandWrap.style.maxHeight = expanded ? expandWrap.scrollHeight + 'px' : '0px'; }
        function updatePaygUI(expand) {
          expanded = expand;
          expandWrap.classList.toggle('open', expanded);
          paygCard.classList.toggle('payg-expanded', expanded);
          toggleBtn.setAttribute('aria-expanded', String(expanded));
          toggleLabel.textContent = expanded ? 'Hide details' : 'See pay‑as‑you‑go pricing';
          arrowIcon.classList.toggle('open', expanded);
          arrowIcon.textContent = expanded ? '↑' : '→';
          requestAnimationFrame(updatePaygHeight);
        }
        toggleBtn.addEventListener('click', function(e) { e.preventDefault(); updatePaygUI(!expanded); });
        toggleBtn.addEventListener('keydown', function(e) {
          if (e.key === 'Escape' && expanded) { updatePaygUI(false); toggleBtn.focus(); }
        });
        window.addEventListener('resize', updatePaygHeight);
        updatePaygUI(false);
      })();

      // =========================================================
      // INITIALISE
      // =========================================================
      initChatDemoVideo();
      initPlatformPopups();
      Activity.init();          // ← add this

      const heroCtaEl = document.getElementById('heroCta');
      const finalCtaEl = document.getElementById('finalCta');
      const stickyCtaBtnEl = stickyCta ? stickyCta.querySelector('.btn') : null;
      if (heroCtaEl) heroCtaEl.addEventListener('click', () => Analytics.ctaClick('hero', 'trial'));
      if (finalCtaEl) finalCtaEl.addEventListener('click', () => Analytics.ctaClick('final', 'trial'));
      if (stickyCtaBtnEl) stickyCtaBtnEl.addEventListener('click', () => Analytics.ctaClick('sticky', 'trial'));

      refreshAuthUI(0).catch(function(error) {
        console.warn('Background session initialization failed:', error);
      });
      initPricing().catch(function(error) {
        console.warn('Background pricing initialization failed:', error);
      });

      Analytics.pageView();

    })(); // end inner async IIFE
  };

  // Startup
  Promise.resolve()
    .then(() => initialize())
    .catch((error) => {
      console.error('CloudBotServices initialization failed:', error);
    })
    .finally(async () => {
      const loader = document.getElementById('pageLoader');
      let finished = false;
      let fallbackTimer = null;
      const finishLoading = () => {
        if (finished) return;
        finished = true;
        if (fallbackTimer) window.clearTimeout(fallbackTimer);
        document.body.classList.remove('page-loading');
        if (loader) {
          loader.classList.add('is-hidden');
          window.setTimeout(() => loader.remove(), 450);
        }
      };
      fallbackTimer = window.setTimeout(finishLoading, 2500);
      try {
        if (document.fonts && document.fonts.ready) {
          await Promise.race([
            document.fonts.ready,
            new Promise(resolve => window.setTimeout(resolve, 1200))
          ]);
        }
      } finally {
        finishLoading();
      }
    });

  window.addEventListener('beforeunload', function() {
    if (autoSlideInterval) clearInterval(autoSlideInterval);
    if (howAutoInterval) clearInterval(howAutoInterval);
  });

})(); // end initializeCloudBotServices