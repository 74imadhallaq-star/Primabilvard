(function () {
  'use strict';

  const SERVICE_ID = 'rekond-kampanj';
  const SERVICE_LABEL = 'Rekond – kampanjpris';
  const PRICE = 995;
  const DURATION = 180;
  const SLOT_STEP = 30;
  const MAX_CONCURRENT = 2;
  const MAX_MONTHS_AHEAD = 3;
  const CHECKOUT_ENDPOINT = 'https://europe-west1-primabilvard-6c99e.cloudfunctions.net/createBookingCheckout';
  const FALLBACK_ERROR = 'Bokningssystemet svarar inte just nu. Försök igen om en stund eller ring oss på 073-754 22 20.';
  const SIZE_LABELS = { small: 'Liten', medium: 'Mellan', large: 'Stor' };
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Samma tider som i bokningsflödet (script.js); används när en bokning saknar sparad längd.
  const BASE_MINUTES = {
    'stripe-test': 30, basic: 20, 'interior-wash': 40, premium: 100, inout: 240, interior: 180, [SERVICE_ID]: 180, full: 210, ceramic: 300,
    'upholstery-2': 60, 'upholstery-5': 90, 'headlight-2': 20, 'headlight-4': 30, 'asphalt-removal': 50,
    'tire-change': 30, 'tire-storage': 15, 'tire-repair': 20, 'basic-service': 60, 'major-service': 150, 'brake-service': 90,
    'pre-inspection': 45, 'inspection-fix': 60, 'computer-diagnosis': 30, 'electrical-diagnosis': 60, 'engine-diagnosis': 90
  };

  const $ = id => document.getElementById(id);

  // ---------- Utseende: reglage för före/efter, karusell, animationer, fast knapp ----------
  function initReveal() {
    const items = [...document.querySelectorAll('.rk-reveal')];
    if (!items.length) return;
    if (reducedMotion || !('IntersectionObserver' in window)) { items.forEach(el => el.classList.add('is-visible')); return; }
    document.querySelectorAll('.rk-steps, .rk-included').forEach(group => {
      [...group.children].forEach((child, index) => child.style.setProperty('--d', `${index * 90}ms`));
    });
    const observer = new IntersectionObserver(entries => entries.forEach(entry => {
      if (entry.isIntersecting) { entry.target.classList.add('is-visible'); observer.unobserve(entry.target); }
    }), { threshold: 0.12, rootMargin: '0px 0px -6% 0px' });
    items.forEach(el => observer.observe(el));
  }

  function initCompareSliders() {
    const hint = new IntersectionObserver(entries => entries.forEach(entry => {
      if (entry.isIntersecting) { hint.unobserve(entry.target); entry.target.__intro && entry.target.__intro(); }
    }), { threshold: 0.6 });
    document.querySelectorAll('[data-ba]').forEach(figure => {
      const stage = figure.querySelector('.rk-ba__stage');
      const handle = figure.querySelector('.rk-ba__handle');
      let touched = false;
      const set = percent => {
        const value = Math.max(0, Math.min(100, percent));
        stage.style.setProperty('--pos', `${value}%`);
        handle.setAttribute('aria-valuenow', String(Math.round(value)));
      };
      const current = () => Number(handle.getAttribute('aria-valuenow'));
      const fromPointer = event => { const box = stage.getBoundingClientRect(); return ((event.clientX - box.left) / box.width) * 100; };
      handle.addEventListener('pointerdown', event => { touched = true; handle.setPointerCapture(event.pointerId); handle.classList.add('is-dragging'); event.preventDefault(); });
      handle.addEventListener('pointermove', event => { if (handle.hasPointerCapture(event.pointerId)) set(fromPointer(event)); });
      ['pointerup', 'pointercancel'].forEach(type => handle.addEventListener(type, event => {
        handle.classList.remove('is-dragging');
        if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
      }));
      handle.addEventListener('keydown', event => {
        const step = event.shiftKey ? 10 : 4;
        const moves = { ArrowLeft: current() - step, ArrowDown: current() - step, ArrowRight: current() + step, ArrowUp: current() + step, Home: 0, End: 100 };
        if (!(event.key in moves)) return;
        touched = true;
        event.preventDefault();
        set(moves[event.key]);
      });
      // Visar första gången att reglaget går att dra.
      figure.__intro = () => {
        if (reducedMotion) return;
        const start = performance.now();
        const frame = now => {
          if (touched) return;
          const t = Math.min(1, (now - start) / 1500);
          set(50 + Math.sin(t * Math.PI * 2) * 18 * (1 - t * 0.4));
          if (t < 1) requestAnimationFrame(frame); else set(50);
        };
        requestAnimationFrame(frame);
      };
      hint.observe(figure);
    });
  }

  function initCarouselDots() {
    const gallery = $('rkGallery');
    const dots = $('rkDots');
    if (!gallery || !dots) return;
    const figures = [...gallery.children];
    figures.forEach((figure, index) => {
      const dot = document.createElement('button');
      dot.type = 'button';
      dot.tabIndex = -1;
      dot.setAttribute('aria-label', `Visa bild ${index + 1}`);
      dot.addEventListener('click', () => figure.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', inline: 'center', block: 'nearest' }));
      dots.append(dot);
    });
    const update = () => {
      const center = gallery.scrollLeft + gallery.clientWidth / 2;
      let nearest = 0;
      figures.forEach((figure, index) => {
        if (Math.abs(figure.offsetLeft + figure.offsetWidth / 2 - center) < Math.abs(figures[nearest].offsetLeft + figures[nearest].offsetWidth / 2 - center)) nearest = index;
      });
      [...dots.children].forEach((dot, index) => dot.setAttribute('aria-current', String(index === nearest)));
    };
    gallery.addEventListener('scroll', () => requestAnimationFrame(update), { passive: true });
    window.addEventListener('resize', update);
    update();
  }

  initReveal();
  initCompareSliders();
  initCarouselDots();

  const form = $('rkForm');
  if (!form) return;

  // Fast knapp: "Boka nu" leder till formuläret, och blir "Gå till betalning" när formuläret syns.
  const stickyButton = $('rkStickyBtn');
  let inBookingSection = false;
  if (stickyButton && 'IntersectionObserver' in window) {
    new IntersectionObserver(([entry]) => {
      inBookingSection = entry.isIntersecting;
      stickyButton.textContent = inBookingSection ? 'Gå till betalning' : 'Boka nu';
      stickyButton.setAttribute('href', inBookingSection ? '#rkSubmit' : '#boka');
    }, { threshold: 0.12 }).observe($('boka'));
    stickyButton.addEventListener('click', event => {
      if (!inBookingSection) return;
      event.preventDefault();
      if (typeof form.requestSubmit === 'function') form.requestSubmit(); else form.dispatchEvent(new Event('submit', { cancelable: true }));
    });
  }

  // Den fasta knappen behövs inte när formulärets egen betalknapp syns.
  if ('IntersectionObserver' in window && $('rkSticky')) {
    new IntersectionObserver(([entry]) => $('rkSticky').classList.toggle('is-covered', entry.isIntersecting), { threshold: 0.6 }).observe($('rkSubmit'));
  }

  const state = {
    size: '',
    date: null,
    time: '',
    viewMonth: new Date(new Date().getFullYear(), new Date().getMonth(), 1),
    availability: [],
    blockedDates: new Set(),
    blockedTimes: new Set(),
    availabilityLoaded: false,
    member: { active: false, vehicles: [] },
    busy: false
  };

  // ---------- Datum och tider ----------
  const pad = n => String(n).padStart(2, '0');
  const dateId = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const toMinutes = t => { const [h, m] = String(t).split(':').map(Number); return h * 60 + (m || 0); };
  const timeText = minutes => `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
  const startOfDay = d => new Date(d.getFullYear(), d.getMonth(), d.getDate());

  function openingHours(date) {
    const day = date.getDay();
    if (day === 0 || state.blockedDates.has(dateId(date))) return null;
    return day === 6 ? { start: 10 * 60, end: 16 * 60 } : { start: 8 * 60, end: 18 * 60 };
  }

  function docMinutes(item) {
    const stored = Number(item.duration);
    if (Number.isFinite(stored) && stored > 0) return stored;
    const service = item.service;
    let minutes = BASE_MINUTES[service] || 100;
    if (['interior', 'full', 'ceramic'].includes(service)) {
      const seat = String(item.seatAddon || 'none');
      if (service === 'ceramic') minutes += seat === '5' ? 150 : 0;
      else minutes += { 2: 150, 3: 150, 5: 210 }[seat] || 0;
    }
    if (['basic', 'premium', 'inout'].includes(service) && item.asphaltAddon === 'yes') minutes += 30;
    return minutes;
  }

  function bookingsOn(id) {
    return state.availability
      .filter(item => item.date === id && item.time)
      .map(item => ({ start: toMinutes(item.time), end: toMinutes(item.time) + docMinutes(item) }));
  }

  function hasCapacity(existing, start, end) {
    for (let minute = start; minute < end; minute += 1) {
      let overlapping = 0;
      for (const item of existing) if (minute >= item.start && minute < item.end) overlapping += 1;
      if (overlapping >= MAX_CONCURRENT) return false;
    }
    return true;
  }

  function freeSlots(date) {
    const hours = openingHours(date);
    if (!hours || !state.availabilityLoaded) return [];
    const id = dateId(date);
    const existing = bookingsOn(id);
    const now = new Date();
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    const isToday = dateId(now) === id;
    const slots = [];
    for (let start = hours.start; start + DURATION <= hours.end; start += SLOT_STEP) {
      const text = timeText(start);
      if (state.blockedTimes.has(`${id}|${text}`)) continue;
      if (isToday && start < nowMinutes) continue;
      if (hasCapacity(existing, start, start + DURATION)) slots.push(text);
    }
    return slots;
  }

  const longDate = d => d.toLocaleDateString('sv-SE', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

  function renderCalendar() {
    const view = state.viewMonth;
    $('rkMonth').textContent = view.toLocaleDateString('sv-SE', { month: 'long', year: 'numeric' });
    const today = startOfDay(new Date());
    const lastMonth = new Date(today.getFullYear(), today.getMonth() + MAX_MONTHS_AHEAD, 1);
    $('rkPrev').disabled = view <= new Date(today.getFullYear(), today.getMonth(), 1);
    $('rkNext').disabled = view >= lastMonth;

    const days = $('rkDays');
    days.replaceChildren();
    const offset = (new Date(view.getFullYear(), view.getMonth(), 1).getDay() + 6) % 7;
    for (let i = 0; i < offset; i += 1) {
      const empty = document.createElement('span');
      empty.className = 'rk-day rk-day--empty';
      days.append(empty);
    }
    const count = new Date(view.getFullYear(), view.getMonth() + 1, 0).getDate();
    for (let day = 1; day <= count; day += 1) {
      const date = new Date(view.getFullYear(), view.getMonth(), day);
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'rk-day';
      button.textContent = String(day);
      button.setAttribute('aria-label', longDate(date));
      const selected = state.date && dateId(state.date) === dateId(date);
      button.setAttribute('aria-pressed', String(Boolean(selected)));
      button.disabled = date < today || freeSlots(date).length === 0;
      button.addEventListener('click', () => selectDate(date));
      days.append(button);
    }
  }

  function renderTimes() {
    const wrap = $('rkTimesWrap');
    const list = $('rkTimes');
    list.replaceChildren();
    if (!state.date) { wrap.hidden = true; return; }
    const slots = freeSlots(state.date);
    wrap.hidden = false;
    $('rkTimesTitle').textContent = `Lediga tider ${longDate(state.date)}`;
    if (!slots.length) {
      const none = document.createElement('p');
      none.className = 'rk-note';
      none.textContent = 'Inga lediga tider den här dagen. Välj ett annat datum.';
      list.append(none);
      return;
    }
    slots.forEach(text => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'rk-time';
      button.textContent = text;
      button.setAttribute('aria-pressed', String(state.time === text));
      button.addEventListener('click', () => { state.time = text; renderTimes(); updateSummary(); });
      list.append(button);
    });
  }

  function selectDate(date) {
    state.date = date;
    state.time = '';
    renderCalendar();
    renderTimes();
    updateSummary();
    if (window.matchMedia('(max-width: 899px)').matches) $('rkTimesWrap').scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'nearest' });
  }

  function refreshAfterAvailabilityChange() {
    if (state.date && state.time && !freeSlots(state.date).includes(state.time)) {
      state.time = '';
      setNote('rkAvailabilityNote', 'Den valda tiden hann bli upptagen. Välj en annan tid.');
    }
    renderCalendar();
    renderTimes();
    updateSummary();
  }

  function setNote(id, text) { const node = $(id); node.textContent = text; node.hidden = !text; }

  async function loadSchedule() {
    const ready = await window.firebaseReady;
    if (!ready) { setNote('rkAvailabilityNote', 'Det gick inte att hämta lediga tider. Ring oss på 073-754 22 20 för att boka.'); return; }
    const db = window.db;
    try {
      const [dates, times] = await Promise.all([db.collection('blockedDates').get(), db.collection('blockedTimes').get()]);
      state.blockedDates = new Set(dates.docs.map(doc => String(doc.id)));
      state.blockedTimes = new Set(times.docs.map(doc => {
        const data = doc.data() || {};
        const id = String(data.dateId || '').trim();
        const time = String(data.time || '').trim();
        if (id && time) return `${id}|${time}`;
        const [fallbackId, fallbackTime] = String(doc.id).split('_');
        return `${fallbackId || ''}|${String(fallbackTime || '').replace('-', ':')}`;
      }));
      let first = true;
      db.collection('availability').onSnapshot(snapshot => {
        state.availability = snapshot.docs.map(doc => doc.data());
        state.availabilityLoaded = true;
        setNote('rkAvailabilityNote', first ? 'Välj ett datum för att se lediga tider.' : $('rkAvailabilityNote').textContent);
        first = false;
        refreshAfterAvailabilityChange();
      }, error => {
        console.error('Availability error:', error);
        state.availabilityLoaded = false;
        setNote('rkAvailabilityNote', 'Det gick inte att hämta lediga tider. Ring oss på 073-754 22 20 för att boka.');
        refreshAfterAvailabilityChange();
      });
    } catch (error) {
      console.error('Schedule load error:', error);
      setNote('rkAvailabilityNote', 'Det gick inte att hämta lediga tider. Ring oss på 073-754 22 20 för att boka.');
    }
  }

  async function slotStillFree() {
    try {
      const snapshot = await window.db.collection('availability').get();
      state.availability = snapshot.docs.map(doc => doc.data());
      state.availabilityLoaded = true;
    } catch (error) {
      console.error('Availability refresh failed:', error);
      return false;
    }
    refreshAfterAvailabilityChange();
    return Boolean(state.date && state.time && freeSlots(state.date).includes(state.time));
  }

  // ---------- Formulär ----------
  const normalizePlate = value => String(value || '').toUpperCase().replace(/[\s-]/g, '');
  const currentPlate = () => normalizePlate($('rkRegSelect').hidden ? $('rkReg').value : $('rkRegSelect').value);

  function validPhone(value) {
    const digits = value.replace(/\D/g, '');
    return /^[+0-9 ()-]+$/.test(value) && digits.length >= 7 && digits.length <= 15 && (!value.includes('+') || value.indexOf('+') === 0);
  }

  function showError(message, field) {
    const node = $('rkError');
    node.textContent = message;
    node.hidden = !message;
    form.querySelectorAll('[aria-invalid]').forEach(el => el.removeAttribute('aria-invalid'));
    if (field) {
      field.setAttribute('aria-invalid', 'true');
      field.focus({ preventScroll: true });
      field.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'center' });
    } else if (message) {
      node.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'center' });
    }
  }

  function validate() {
    const plate = currentPlate();
    if (!state.size) return { message: 'Välj bilstorlek.', field: form.querySelector('input[name="size"]') };
    if (state.member.active && !state.member.vehicles.length) return { message: 'Registrera din bil under Mitt konto innan du bokar som medlem.', field: null };
    if (!/^[A-ZÅÄÖ0-9]{2,10}$/.test(plate)) return { message: 'Ange ett giltigt registreringsnummer.', field: $('rkRegSelect').hidden ? $('rkReg') : $('rkRegSelect') };
    if (!state.date || !state.time) return { message: 'Välj datum och tid.', field: $('rkDays').querySelector('button:not(:disabled)') };
    const name = $('rkName').value.trim();
    if (name.length < 2) return { message: 'Fyll i ditt namn.', field: $('rkName') };
    if (!validPhone($('rkPhone').value.trim())) return { message: 'Ange ett giltigt telefonnummer.', field: $('rkPhone') };
    if (!$('rkEmail').checkValidity() || !$('rkEmail').value.trim()) return { message: 'Ange en giltig e-postadress.', field: $('rkEmail') };
    if (!$('rkTerms').checked) return { message: 'Du behöver godkänna köpvillkoren för att boka.', field: $('rkTerms') };
    return null;
  }

  function updateSummary() {
    const plate = currentPlate();
    const model = $('rkModel').value.trim();
    $('rkSumCar').textContent = [state.size ? SIZE_LABELS[state.size] : '', plate, model].filter(Boolean).join(' · ') || '–';
    $('rkSumDate').textContent = state.date ? longDate(state.date) : '–';
    $('rkSumTime').textContent = state.time ? `${state.time}–${timeText(toMinutes(state.time) + DURATION)}` : '–';
  }

  function setBusy(busy, text) {
    state.busy = busy;
    const button = $('rkSubmit');
    button.disabled = busy;
    button.textContent = busy ? text : 'Gå vidare till betalning';
  }

  // ---------- Konto och inloggning ----------
  function authMessage(error) {
    const messages = {
      'auth/email-already-in-use': 'E-postadressen har redan ett konto. Välj "Logga in".',
      'auth/invalid-email': 'Ogiltig e-postadress.',
      'auth/user-not-found': 'Det finns inget konto med den e-postadressen.',
      'auth/wrong-password': 'Fel e-post eller lösenord.',
      'auth/invalid-credential': 'Fel e-post eller lösenord.',
      'auth/invalid-login-credentials': 'Fel e-post eller lösenord.',
      'auth/weak-password': 'Lösenordet måste vara minst 6 tecken.',
      'auth/too-many-requests': 'För många försök. Vänta lite och försök igen.',
      'auth/network-request-failed': 'Ingen kontakt med servern. Kontrollera din uppkoppling.'
    };
    return messages[error && error.code] || 'Kontot kunde inte öppnas just nu. Försök igen eller fortsätt som gäst.';
  }

  async function loadCustomer(user) {
    state.member = { active: false, vehicles: [] };
    const select = $('rkRegSelect');
    const input = $('rkReg');
    select.hidden = true;
    input.hidden = false;
    setNote('rkVehicleNote', '');
    try {
      const snapshot = await window.db.collection('customers').doc(user.uid).get();
      const customer = snapshot.exists ? snapshot.data() : {};
      const fill = (field, value) => { if (!field.value.trim() && value) field.value = String(value); };
      fill($('rkName'), customer.name || user.displayName);
      fill($('rkPhone'), customer.phone);
      fill($('rkEmail'), user.email || customer.email);
      const active = typeof window.PRIMA_MEMBERSHIP_IS_ACTIVE === 'function' && window.PRIMA_MEMBERSHIP_IS_ACTIVE(customer.membership || {});
      const vehicles = Array.isArray(customer.vehicles) ? customer.vehicles.map(String) : [];
      state.member = { active, vehicles };
      if (active && vehicles.length) {
        select.replaceChildren(...vehicles.map(plate => { const option = document.createElement('option'); option.value = plate; option.textContent = plate; return option; }));
        select.hidden = false;
        input.hidden = true;
        setNote('rkVehicleNote', 'Som medlem bokar du en av dina registrerade bilar.');
      } else if (active) {
        const note = $('rkVehicleNote');
        note.replaceChildren('Du har inget registrerat fordon. ');
        const link = document.createElement('a');
        link.href = 'account.html#vehicles';
        link.textContent = 'Registrera din bil under Mitt konto';
        note.append(link, ' för att kunna boka.');
        note.hidden = false;
      }
    } catch (error) {
      console.warn('Kundprofilen kunde inte hämtas:', error);
    }
    updateSummary();
  }

  function onAuthChanged(user) {
    const line = $('rkAccountLine');
    if (!user) { state.member = { active: false, vehicles: [] }; line.hidden = true; return; }
    line.textContent = `Du är inloggad som ${user.email || 'kund'} och går direkt till betalning.`;
    line.hidden = false;
    loadCustomer(user);
  }

  // ---------- Betalning ----------
  function buildBooking(user) {
    const [hour, minute] = state.time.split(':').map(Number);
    const email = $('rkEmail').value.trim();
    return {
      id: Date.now(),
      customerUid: user ? user.uid : null,
      customerEmail: (user && user.email) || email,
      name: $('rkName').value.trim(),
      email,
      phone: $('rkPhone').value.trim(),
      service: SERVICE_ID,
      services: [SERVICE_ID],
      serviceLabel: SERVICE_LABEL,
      size: state.size,
      registration: currentPlate(),
      carModel: $('rkModel').value.trim(),
      comment: $('rkComment').value.trim().slice(0, 500),
      date: dateId(state.date),
      time: state.time,
      seatAddon: 'none',
      asphaltAddon: 'none',
      extras: [],
      duration: DURATION,
      price: PRICE,
      paymentStatus: 'Pending',
      timestamp: new Date().toISOString(),
      pickup: false,
      pickupAddress: '',
      source: 'landing-rekond',
      sortKey: new Date(state.date.getFullYear(), state.date.getMonth(), state.date.getDate(), hour, minute || 0).getTime()
    };
  }

  async function startCheckout() {
    setBusy(true, 'Öppnar betalning…');
    showError('');
    try {
      const user = window.auth.currentUser;
      const booking = buildBooking(user);
      await window.db.collection('pendingBookings').doc(String(booking.id)).set(booking);
      const headers = { 'Content-Type': 'application/json' };
      if (user) headers.Authorization = `Bearer ${await user.getIdToken()}`;
      const response = await fetch(CHECKOUT_ENDPOINT, { method: 'POST', headers, body: JSON.stringify({ bookingId: String(booking.id) }) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.url) throw new Error(result.error || FALLBACK_ERROR);
      sessionStorage.setItem('pendingBooking', JSON.stringify(booking));
      document.cookie = `pendingBookingId=${encodeURIComponent(String(booking.id))}; Path=/; Max-Age=1800; SameSite=Lax`;
      window.location.href = result.url;
    } catch (error) {
      console.error('Booking error:', error);
      setBusy(false);
      const message = error && error.message && !/permission|insufficient/i.test(error.message) ? error.message : FALLBACK_ERROR;
      showError(message);
      if (/inte längre ledig|passerat|öppettider|Ogiltigt datum/.test(message)) {
        state.time = '';
        await slotStillFree();
        updateSummary();
      }
    }
  }

  // ---------- Val före betalning ----------
  const dialog = $('rkChoice');
  let accountMode = 'create';

  function setAccountMode(mode) {
    accountMode = mode;
    const create = mode === 'create';
    $('rkTabCreate').classList.toggle('active', create);
    $('rkTabCreate').setAttribute('aria-selected', String(create));
    $('rkTabLogin').classList.toggle('active', !create);
    $('rkTabLogin').setAttribute('aria-selected', String(!create));
    $('rkAccEmailWrap').hidden = create;
    $('rkAccConfirmWrap').hidden = !create;
    $('rkAccPassword').autocomplete = create ? 'new-password' : 'current-password';
    $('rkAccSubmit').textContent = create ? 'Skapa konto och gå till betalning' : 'Logga in och gå till betalning';
    $('rkAccountLead').textContent = create ? 'Vi använder namn, telefon och e-post från din bokning.' : 'Logga in med ditt befintliga konto.';
    $('rkChoiceTitle').textContent = create ? 'Skapa konto' : 'Logga in';
    if (!create && !$('rkAccEmail').value) $('rkAccEmail').value = $('rkEmail').value.trim();
    setNote('rkAccError', '');
  }

  function openChoice() {
    $('rkChoiceStart').hidden = false;
    $('rkAccountForm').hidden = true;
    $('rkChoiceTitle').textContent = 'Hur vill du fortsätta?';
    document.body.classList.add('rk-modal-open');
    if (typeof dialog.showModal === 'function') dialog.showModal(); else dialog.setAttribute('open', '');
  }

  function closeChoice() { if (dialog.open) dialog.close(); document.body.classList.remove('rk-modal-open'); }
  dialog.addEventListener('close', () => document.body.classList.remove('rk-modal-open'));

  async function submitAccount(event) {
    event.preventDefault();
    setNote('rkAccError', '');
    const password = $('rkAccPassword').value;
    const button = $('rkAccSubmit');
    if (password.length < 6) { setNote('rkAccError', 'Lösenordet måste vara minst 6 tecken.'); return; }
    if (accountMode === 'create' && password !== $('rkAccConfirm').value) { setNote('rkAccError', 'Lösenorden matchar inte.'); return; }
    button.disabled = true;
    try {
      const auth = window.auth;
      await auth.setPersistence(firebase.auth.Auth.Persistence.LOCAL);
      if (accountMode === 'create') {
        const name = $('rkName').value.trim();
        const credential = await auth.createUserWithEmailAndPassword($('rkEmail').value.trim(), password);
        await credential.user.updateProfile({ displayName: name });
        await window.db.collection('customers').doc(credential.user.uid).set({
          name,
          phone: $('rkPhone').value.trim(),
          email: $('rkEmail').value.trim(),
          createdAt: firebase.firestore.FieldValue.serverTimestamp(),
          marketingConsent: { email: false, sms: false, source: 'landing-rekond', version: 1, updatedAt: firebase.firestore.FieldValue.serverTimestamp() }
        }, { merge: true });
      } else {
        const email = $('rkAccEmail').value.trim();
        if (!email) { setNote('rkAccError', 'Ange din e-postadress.'); button.disabled = false; return; }
        await auth.signInWithEmailAndPassword(email, password);
        await loadCustomer(auth.currentUser);
      }
    } catch (error) {
      console.warn('Account step failed:', error);
      setNote('rkAccError', authMessage(error));
      button.disabled = false;
      return;
    }
    button.disabled = false;
    closeChoice();
    const problem = validate();
    if (problem) { showError(problem.message, problem.field); return; }
    startCheckout();
  }

  // ---------- Händelser ----------
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (state.busy) return;
    showError('');
    const problem = validate();
    if (problem) { showError(problem.message, problem.field); return; }
    setBusy(true, 'Kontrollerar tid…');
    const ready = await window.firebaseReady;
    if (!ready || !(await slotStillFree())) {
      setBusy(false);
      showError(ready ? 'Tiden är inte längre ledig. Välj en annan tid.' : FALLBACK_ERROR);
      return;
    }
    setBusy(false);
    if (window.auth.currentUser) startCheckout(); else openChoice();
  });

  form.querySelectorAll('input[name="size"]').forEach(radio => radio.addEventListener('change', () => { state.size = radio.value; updateSummary(); }));
  ['rkReg', 'rkRegSelect', 'rkModel'].forEach(id => $(id).addEventListener('input', updateSummary));
  $('rkRegSelect').addEventListener('change', updateSummary);
  $('rkPrev').addEventListener('click', () => { state.viewMonth = new Date(state.viewMonth.getFullYear(), state.viewMonth.getMonth() - 1, 1); renderCalendar(); });
  $('rkNext').addEventListener('click', () => { state.viewMonth = new Date(state.viewMonth.getFullYear(), state.viewMonth.getMonth() + 1, 1); renderCalendar(); });

  $('rkChoiceClose').addEventListener('click', closeChoice);
  $('rkChooseGuest').addEventListener('click', () => { closeChoice(); startCheckout(); });
  $('rkChooseAccount').addEventListener('click', () => {
    $('rkChoiceStart').hidden = true;
    $('rkAccountForm').hidden = false;
    setAccountMode('create');
    $('rkAccPassword').focus();
  });
  $('rkAccBack').addEventListener('click', () => { $('rkAccountForm').hidden = true; $('rkChoiceStart').hidden = false; $('rkChoiceTitle').textContent = 'Hur vill du fortsätta?'; });
  $('rkTabCreate').addEventListener('click', () => setAccountMode('create'));
  $('rkTabLogin').addEventListener('click', () => setAccountMode('login'));
  $('rkAccountForm').addEventListener('submit', submitAccount);

  // Webbläsarens bakåtknapp från betalningen ska inte lämna knappen låst.
  window.addEventListener('pageshow', event => { if (event.persisted) setBusy(false); });

  renderCalendar();
  updateSummary();
  loadSchedule();
  window.firebaseReady.then(ready => { if (ready) window.auth.onAuthStateChanged(onAuthChanged); });
})();
