(function () {
  const mount = document.getElementById('siteHeaderMount');
  if (!mount) return;

  const header = document.createElement('header');
  header.className = 'site-header';
  header.innerHTML = `
    <nav class="site-navbar" aria-label="Huvudmeny">
      <div class="site-header__inner">
        <a href="index.html" class="site-header__brand" aria-label="Prima Bilvård, startsida">
          <img src="bilder/logo-116.webp" alt="Prima Bilvård" width="58" height="58" decoding="async">
          <span>Prima Bilvård</span>
        </a>
        <button class="site-header__toggle" id="hamburger" type="button" aria-label="Öppna meny" aria-expanded="false" aria-controls="navMenu">
          <span></span><span></span><span></span>
        </button>
        <ul class="site-header__menu" id="navMenu">
          <li><a class="nav-link" href="index.html?priceCategory=wash#prices">Bilvård</a></li>
          <li><a class="nav-link" href="index.html?priceCategory=service#prices">Bilservice</a></li>
          <li><a class="nav-link" href="booking.html">Boka</a></li>
          <li><a class="nav-link" href="index.html#membership">Medlemskap</a></li>
          <li><a class="nav-link" href="shop.html">Produkter</a></li>
          <li><a class="nav-link" href="foretag.html">För företag</a></li>
          <li><a class="nav-link" href="index.html#contact">Kontakt</a></li>
          <li class="site-header__mobile-link" data-auth="out"><a class="nav-link" href="account.html?auth=login">Logga in</a></li>
          <li class="site-header__mobile-link" data-auth="out"><a class="nav-link" href="account.html?auth=register">Skapa konto</a></li>
          <li class="site-header__mobile-link" data-auth="in" hidden><a class="nav-link" href="account.html">Mitt konto</a></li>
          <li class="site-header__mobile-link" data-admin hidden><a class="nav-link" href="owner.html">Adminpanel</a></li>
        </ul>
        <div class="site-header__actions">
          <a class="site-header__account" id="headerAccountLink" href="account.html">Konto</a>
          <a class="site-header__admin" id="ownerAdminLink" href="owner.html" hidden>Admin</a>
          <button class="site-header__cart" type="button" data-cart-toggle aria-label="Öppna varukorg">
            <span aria-hidden="true">🛒</span><b data-cart-count hidden>0</b>
          </button>
        </div>
      </div>
    </nav>
    <div class="site-header__overlay" id="navOverlay"></div>`;
  mount.replaceWith(header);

  const menuButton = header.querySelector('#hamburger');
  const menu = header.querySelector('#navMenu');
  const overlay = header.querySelector('#navOverlay');
  function closeMenu() {
    menu.classList.remove('open');
    overlay.classList.remove('active');
    menuButton.setAttribute('aria-expanded', 'false');
  }
  menuButton.dataset.menuBound = 'true';
  menuButton.addEventListener('click', () => {
    const shouldOpen = !menu.classList.contains('open');
    menu.classList.toggle('open', shouldOpen);
    overlay.classList.toggle('active', shouldOpen);
    menuButton.setAttribute('aria-expanded', String(shouldOpen));
  });
  overlay.addEventListener('click', closeMenu);
  menu.querySelectorAll('a').forEach(link => link.addEventListener('click', closeMenu));
  document.addEventListener('keydown', event => { if (event.key === 'Escape') closeMenu(); });

  // One place decides how login state is shown, on every page (also pages that do not load Firebase themselves).
  function showLoginState(user) {
    const link = header.querySelector('#headerAccountLink');
    const firstName = String(user?.displayName || '').trim().split(/\s+/)[0];
    link.textContent = user ? 'Mitt konto' : 'Logga in';
    link.href = user ? 'account.html' : 'account.html?auth=login';
    link.setAttribute('aria-label', user ? `Mitt konto${firstName ? ` (${firstName})` : ''}` : 'Logga in');
    header.querySelectorAll('[data-auth="out"]').forEach(item => { item.hidden = Boolean(user); });
    header.querySelectorAll('[data-auth="in"]').forEach(item => { item.hidden = !user; });
    const adminItems = header.querySelectorAll('#ownerAdminLink, [data-admin]');
    adminItems.forEach(item => { item.hidden = true; });
    if (user) isAdminAccount(user).then(isAdmin => { if (isAdmin && window.auth?.currentUser === user) adminItems.forEach(item => { item.hidden = false; }); });
  }

  async function isAdminAccount(user) {
    if (String(user.email || '').trim().toLowerCase() === '74imadhallaq@gmail.com') return true;
    try { return (await user.getIdTokenResult()).claims.admin === true; } catch (_) { return false; }
  }

  const firebaseBase = 'https://www.gstatic.com/firebasejs/9.22.0/';
  const loadScript = src => new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.onload = resolve;
    script.onerror = () => reject(new Error(`Could not load ${src}`));
    document.head.append(script);
  });
  async function findAuth() {
    if (window.auth) return window.auth;
    if (window.firebaseReady) { await window.firebaseReady.catch(() => {}); if (window.auth) return window.auth; }
    try {
      if (!window.firebase) await loadScript(`${firebaseBase}firebase-app-compat.js`);
      if (typeof firebase.auth !== 'function') await loadScript(`${firebaseBase}firebase-auth-compat.js`);
      if (!firebase.apps.length) {
        if (typeof firebase.firestore !== 'function') await loadScript(`${firebaseBase}firebase-firestore-compat.js`);
        await loadScript('firebase-config.js?v=20261230');
      }
      return window.auth || (window.auth = firebase.auth());
    } catch (error) {
      console.warn('Login state could not be determined:', error);
      return null;
    }
  }
  document.addEventListener('DOMContentLoaded', () => { findAuth().then(auth => auth?.onAuthStateChanged(showLoginState)); });

  const stylesheet = document.createElement('link');
  stylesheet.rel = 'stylesheet';
  stylesheet.href = 'site-header.css?v=20261217';
  document.head.append(stylesheet);
  if (!document.querySelector('link[href*="family=Manrope"]')) {
    const font = document.createElement('link');
    font.rel = 'stylesheet';
    font.href = 'https://fonts.googleapis.com/css2?family=Manrope:wght@400;500;600;700;800&display=swap';
    document.head.append(font);
  }

  document.addEventListener('DOMContentLoaded', () => {
    const footer = document.querySelector('.site-footer') || document.querySelector('footer');
    const visibleFooter = footer && getComputedStyle(footer).display !== 'none' && getComputedStyle(footer).visibility !== 'hidden';
    const legalLinks = '<a href="terms.html">Köpvillkor</a><a href="privacy.html">Integritetspolicy</a><button type="button" data-cookie-settings>Cookieinställningar</button>';
    if (visibleFooter) {
      const legal = document.createElement('nav');
      legal.className = 'site-footer__legal';
      legal.setAttribute('aria-label', 'Juridisk information och cookies');
      legal.innerHTML = legalLinks;
      footer.append(legal);
      footer.classList.add('site-footer');
    } else {
      const sharedFooter = document.createElement('footer');
      sharedFooter.className = 'site-footer site-footer--shared';
      sharedFooter.innerHTML = `<span>Prima Bilvård · Kristianstad</span><nav class="site-footer__legal" aria-label="Juridisk information och cookies">${legalLinks}</nav>`;
      document.body.append(sharedFooter);
    }
    document.querySelectorAll('[data-cookie-settings]').forEach(button => button.addEventListener('click', () => { banner.hidden = false; }));
  });

  const consentKey = 'prima-cookie-consent-v1';
  const consent = (() => { try { return localStorage.getItem(consentKey); } catch (_) { return null; } })();
  const banner = document.createElement('aside');
  banner.className = 'site-cookie-banner';
  banner.setAttribute('aria-labelledby', 'cookieTitle');
  banner.setAttribute('role', 'dialog');
  banner.hidden = Boolean(consent);
  banner.innerHTML = `<div><strong id="cookieTitle">Cookies</strong><p>Nödvändiga cookies håller sidan igång. Analys startar bara om du godkänner. <a href="privacy.html">Integritetspolicy</a>.</p></div><div class="site-cookie-banner__actions"><button type="button" data-cookie-reject>Endast nödvändiga</button><button type="button" data-cookie-accept>Godkänn analys</button></div>`;
  document.body.append(banner);

  function loadAnalytics() {
    if (window.__primaAnalyticsLoaded) return;
    window.__primaAnalyticsLoaded = true;
    window.dataLayer = window.dataLayer || [];
    window.gtag = function () { window.dataLayer.push(arguments); };
    window.gtag('js', new Date());
    window.gtag('config', 'G-DR804JMHC0');
    const script = document.createElement('script');
    script.async = true;
    script.src = 'https://www.googletagmanager.com/gtag/js?id=G-DR804JMHC0';
    document.head.append(script);
  }

  if (consent === 'analytics') loadAnalytics();
  function saveConsent(value) {
    try { localStorage.setItem(consentKey, value); } catch (_) {}
    banner.hidden = true;
    if (value === 'analytics') {
      loadAnalytics();
    } else {
      if (window.gtag) window.gtag('consent', 'update', { analytics_storage: 'denied', ad_storage: 'denied' });
      document.cookie.split(';').map(cookie => cookie.trim().split('=')[0]).filter(name => /^_ga($|_)/.test(name) || name === '_gid' || name === '_gat').forEach(name => {
        document.cookie = `${name}=; Max-Age=0; Path=/; SameSite=Lax`;
        document.cookie = `${name}=; Max-Age=0; Path=/; Domain=.primabilvard.com; SameSite=Lax`;
      });
    }
  }
  banner.querySelector('[data-cookie-accept]').addEventListener('click', () => saveConsent('analytics'));
  banner.querySelector('[data-cookie-reject]').addEventListener('click', () => saveConsent('necessary'));
})();