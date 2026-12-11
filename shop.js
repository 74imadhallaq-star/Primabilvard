(function () {
  const checkoutEndpoint = window.PRODUCT_CHECKOUT_ENDPOINT || 'https://europe-west1-primabilvard-6c99e.cloudfunctions.net/createProductCheckout';
  let products = [];
  let membershipDiscountRate = 0;
  const pageSize = 24;
  let visibleLimit = pageSize;
  let loadFailed = false;

  const money = value => window.PRIMA_FORMAT_KR(value);
  const memberLabel = () => `−${Math.round(membershipDiscountRate * 100)} % med ${window.membershipPlanName || 'medlemskap'}`;
  const escapeHtml = value => String(value ?? '').replace(/[&<>\"]/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[character]));
  const descriptionLimit = 110;

  function normalizeSearchText(value) {
    return String(value || '').toLocaleLowerCase('sv').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  }

  function renderDescription(text) {
    const description = String(text || '');
    if (description.length <= descriptionLimit) return `<p class="product-description">${escapeHtml(description)}</p>`;
    const short = description.slice(0, descriptionLimit).trim();
    return `<p class="product-description is-collapsed" data-full="${escapeHtml(description)}" data-short="${escapeHtml(short)}">${escapeHtml(short)}…</p>
      <button type="button" class="product-readmore-button">Läs mer</button>`;
  }

  function displayCategory(product) {
    if (product.category && product.category !== 'Divortex') return product.category;
    const source = [product.name, product.description].filter(Boolean).join(' ').toLocaleLowerCase('sv');
    if (/pol(er|ish)|rondell|polermaskin|poleringsverktyg/.test(source)) return 'Polering';
    if (/fälg|falg|däck|dack|hjul/.test(source)) return 'Fälg & däck';
    if (/schampo|snow foam|skum|tvätt|tvatt|avfett|rengör|rengor/.test(source)) return 'Tvätt & rengöring';
    if (/vax|keram|coating|lackskydd|förseg|forseg/.test(source)) return 'Lackskydd';
    if (/läder|lader|vinyl|interiör|interior|textil|plast/.test(source)) return 'Interiör';
    if (/mikrofiber|handduk|handske|borste|pensel|tillbehör|tillbehor/.test(source)) return 'Tillbehör';
    if (/verktyg|dammsug|tryckluft|kompressor/.test(source)) return 'Verktyg & utrustning';
    return product.category || 'Övrig bilvård';
  }

  async function loadProducts() {
    const grid = document.getElementById('productGrid');
    try {
      const snapshot = await window.db.collection('products').where('active', '==', true).get();
      products = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }))
        .sort((a, b) => {
          const fulfillmentOrder = Number(a.pickupAvailable === false) - Number(b.pickupAvailable === false);
          return fulfillmentOrder || String(a.name || '').localeCompare(String(b.name || ''), 'sv');
        });
      loadFailed = false;
      fillCategoryFilter();
      renderProducts();
    } catch (error) {
      console.error('Product load error:', error);
      products = [];
      loadFailed = true;
      renderProducts();
    }
  }

  function fillCategoryFilter() {
    const filter = document.getElementById('categoryFilter');
    const categories = [...new Set(products.map(displayCategory).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'sv'));
    filter.innerHTML = '<option value="all">Alla produkter</option>' + categories.map(category => `<option value="${escapeHtml(category)}">${escapeHtml(category)}</option>`).join('');
    filter.onchange = () => { visibleLimit = pageSize; renderProducts(); };
  }

  function renderProducts() {
    const grid = document.getElementById('productGrid');
    const category = document.getElementById('categoryFilter').value;
    const searchTerms = normalizeSearchText(document.getElementById('productSearch')?.value).split(/\s+/).filter(Boolean);
    const inStockOnly = document.getElementById('inStockOnly').checked;
    const sort = document.getElementById('productSort').value;
    const visible = products.filter(product => {
      const productCategory = displayCategory(product);
      const matchesCategory = category === 'all' || productCategory === category;
      const searchable = normalizeSearchText([product.name, product.description, productCategory].filter(Boolean).join(' '));
      const matchesSearch = searchTerms.every(term => searchable.includes(term));
      return matchesCategory && matchesSearch && (!inStockOnly || product.outOfStock !== true);
    });
    if (sort === 'name') visible.sort((first, second) => String(first.name || '').localeCompare(String(second.name || ''), 'sv'));
    if (sort === 'price-asc') visible.sort((first, second) => Number(first.price) - Number(second.price));
    if (sort === 'price-desc') visible.sort((first, second) => Number(second.price) - Number(first.price));
    const count = document.getElementById('productResults');
    const more = document.getElementById('loadMoreProducts');
    const reset = document.getElementById('resetProductFilters');
    count.textContent = loadFailed ? '' : `${visible.length} ${visible.length === 1 ? 'produkt' : 'produkter'}`;
    reset.hidden = !searchTerms.length && category === 'all' && !inStockOnly && sort === 'default';
    more.hidden = visible.length <= visibleLimit || loadFailed;
    if (!visible.length) {
      grid.innerHTML = loadFailed
        ? '<div class="shop-empty"><strong>Produkterna kunde inte laddas.</strong><p>Kontrollera anslutningen och försök igen.</p><button type="button" class="shop-more-button" id="retryProducts">Försök igen</button></div>'
        : '<div class="shop-empty"><strong>Inga produkter hittades.</strong><p>Ändra sökningen eller filtren för att se fler produkter.</p></div>';
      document.getElementById('retryProducts')?.addEventListener('click', loadProducts);
      return;
    }
    grid.innerHTML = visible.slice(0, visibleLimit).map(product => {
      const outOfStock = product.outOfStock === true;
      const pickupAvailable = product.pickupAvailable !== false;
      const image = product.imageUrl
        ? `<img class="product-image" src="${escapeHtml(product.imageUrl)}" alt="${escapeHtml(product.name)}" loading="lazy" decoding="async">`
        : '<div class="product-image product-image-placeholder">Bild saknas</div>';
      const discountedPrice = window.PRIMA_MEMBER_PRICE(product.price, membershipDiscountRate);
      const priceMarkup = membershipDiscountRate
        ? `<div class="product-price-group"><span class="product-price-old"><del>${money(product.price)}</del></span><span class="product-price">${money(discountedPrice)} <small>${memberLabel()}</small></span></div>`
        : `<div class="product-price-group"><span class="product-price">${money(product.price)}</span></div>`;
      return `<article class="product-card">
        ${image}
        <div class="product-card-body">
          <p class="product-category">${escapeHtml(displayCategory(product))}</p>
          <h3>${escapeHtml(product.name)}</h3>
          ${renderDescription(product.description)}
          ${outOfStock ? '<p class="product-stock out">Tillfälligt slut i lager</p>' : ''}
          <p class="product-fulfillment-badge ${pickupAvailable ? 'in-store' : 'shipping-only'}">${pickupAvailable ? 'Hämtning eller frakt' : 'Endast frakt'}</p>
          <div class="product-footer">${priceMarkup}<button type="button" class="shop-primary-button" data-add-product="${escapeHtml(product.id)}" ${outOfStock ? 'disabled' : ''}>${outOfStock ? 'Slut i lager' : 'Lägg i varukorg'}</button></div>
        </div>
      </article>`;
    }).join('');
    grid.querySelectorAll('[data-add-product]').forEach(button => button.addEventListener('click', () => {
      const product = products.find(item => item.id === button.dataset.addProduct);
      if (!product) return;
      window.productCart.add(product);
      document.getElementById('cartDrawer').classList.add('is-open');
      renderCart();
    }));
    grid.querySelectorAll('img.product-image').forEach(image => {
      image.addEventListener('error', () => {
        const placeholder = document.createElement('div');
        placeholder.className = 'product-image product-image-placeholder';
        placeholder.textContent = 'Bild saknas';
        image.replaceWith(placeholder);
      }, { once: true });
    });
    grid.querySelectorAll('.product-readmore-button').forEach(button => button.addEventListener('click', () => {
      const description = button.previousElementSibling;
      const expanded = description.classList.toggle('is-collapsed') === false;
      description.textContent = expanded ? description.dataset.full : `${description.dataset.short}…`;
      button.textContent = expanded ? 'Läs mindre' : 'Läs mer';
    }));
  }

  function renderCart() {
    const itemsNode = document.getElementById('cartItems');
    const cart = window.productCart.get();
    if (!cart.length) itemsNode.innerHTML = '<div class="shop-empty">Din varukorg är tom.</div>';
    else itemsNode.innerHTML = cart.map(item => { const discountedPrice = window.PRIMA_MEMBER_PRICE(item.price, membershipDiscountRate); return `<div class="cart-line">
      ${item.imageUrl ? `<img src="${escapeHtml(item.imageUrl)}" alt="">` : '<div class="product-image-placeholder">✦</div>'}
      <div><h3>${escapeHtml(item.name)}</h3><p>${membershipDiscountRate ? `<del>${money(item.price)}</del> ${money(discountedPrice)} / st · ${memberLabel()}` : `${money(item.price)} / st`}</p><div class="cart-quantity"><button type="button" data-decrease="${escapeHtml(item.id)}" aria-label="Minska antal">−</button><span>${item.quantity}</span><button type="button" data-increase="${escapeHtml(item.id)}" aria-label="Öka antal">+</button></div><button class="cart-remove" type="button" data-remove="${escapeHtml(item.id)}">Ta bort</button></div>
      <span class="cart-line-total">${money(discountedPrice * item.quantity)}</span>
    </div>`; }).join('');
    const total = Math.round(cart.reduce((sum, item) => sum + window.PRIMA_MEMBER_PRICE(item.price, membershipDiscountRate) * 100 * item.quantity, 0)) / 100;
    document.getElementById('cartTotal').textContent = money(total);
    document.getElementById('checkoutButton').disabled = cart.length === 0;
    itemsNode.querySelectorAll('[data-increase]').forEach(button => button.addEventListener('click', () => changeQuantity(button.dataset.increase, 1)));
    itemsNode.querySelectorAll('[data-decrease]').forEach(button => button.addEventListener('click', () => changeQuantity(button.dataset.decrease, -1)));
    itemsNode.querySelectorAll('[data-remove]').forEach(button => button.addEventListener('click', () => { window.productCart.remove(button.dataset.remove); renderCart(); }));
  }

  function changeQuantity(id, amount) {
    const item = window.productCart.get().find(entry => String(entry.id) === String(id));
    if (item) window.productCart.setQuantity(id, item.quantity + amount);
    renderCart();
  }

  async function startCheckout() {
    const button = document.getElementById('checkoutButton');
    const cart = window.productCart.get();
    if (!cart.length) return;
    button.disabled = true;
    button.textContent = 'Förbereder kassan...';
    try {
      const user = window.auth?.currentUser;
      const response = await fetch(checkoutEndpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(user ? { Authorization: `Bearer ${await user.getIdToken()}` } : {}) }, body: JSON.stringify({ items: cart.map(item => ({ id: item.id, quantity: item.quantity })) }) });
      const result = await response.json();
      if (!response.ok || !result.url) throw new Error(result.error || 'Checkout kunde inte startas');
      window.location.href = result.url;
    } catch (error) {
      console.error('Product checkout error:', error);
      alert('Kassan kunde inte startas just nu. Försök igen om en stund.');
      button.disabled = false;
      button.textContent = 'Gå till kassan';
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    if (!window.db || !window.productCart) return;
    document.getElementById('checkoutButton').addEventListener('click', startCheckout);
    document.getElementById('productSearch')?.addEventListener('input', () => { visibleLimit = pageSize; renderProducts(); });
    document.getElementById('productSort').addEventListener('change', () => { visibleLimit = pageSize; renderProducts(); });
    document.getElementById('inStockOnly').addEventListener('change', () => { visibleLimit = pageSize; renderProducts(); });
    document.getElementById('loadMoreProducts').addEventListener('click', () => { visibleLimit += pageSize; renderProducts(); });
    document.getElementById('resetProductFilters').addEventListener('click', () => {
      document.getElementById('productSearch').value = '';
      document.getElementById('categoryFilter').value = 'all';
      document.getElementById('productSort').value = 'default';
      document.getElementById('inStockOnly').checked = false;
      visibleLimit = pageSize;
      renderProducts();
    });
    window.addEventListener('productCartChanged', renderCart);
    window.addEventListener('membershipDiscountChanged', () => { membershipDiscountRate = Number(window.membershipDiscountRate || 0); renderProducts(); renderCart(); });
    membershipDiscountRate = Number(window.membershipDiscountRate || 0);
    renderCart();
    loadProducts();
  });
})();
