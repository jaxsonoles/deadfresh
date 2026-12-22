(function () {
  var MODE = document.body.dataset.mode || 'fragile';
  var PAGE = document.body.dataset.page || 'shop';
  var CART_KEY = 'greenfork_cart';
  var ATTEMPT_KEY = 'greenfork_checkout_attempt';

  var UNKNOWN_MSG =
    'We did not get an answer from our payments company, so your payment status is unknown. Your cart is saved, and trying again will not charge you twice.';

  var SLOT_LABELS = {
    'today-16': 'Today, 4:00 PM - 5:30 PM',
    'today-17': 'Today, 5:30 PM - 7:00 PM',
    'tomorrow-10': 'Tomorrow, 10:00 AM - 12:00 PM',
  };

  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatMoney(cents) {
    return '$' + (cents / 100).toFixed(2);
  }

  function produceSvg(id, size) {
    var w = size || 84;
    var h = size || 84;
    var svgs = {
      carrots:
        '<svg viewBox="0 0 80 80" width="' + w + '" height="' + h + '" aria-hidden="true">' +
        '<path d="M48 16 C52 9 60 8 64 13 C58 17 53 19 48 20 Z" fill="#3b7a4a"/>' +
        '<path d="M44 19 C43 10 49 6 54 9 C51 15 48 19 45 22 Z" fill="#2b6138"/>' +
        '<path d="M51 22 C59 17 67 20 67 26 C60 27 55 26 50 24 Z" fill="#4f945e"/>' +
        '<path d="M47 22 C54 27 52 36 42 47 L22 66 C18 69 14 66 17 61 L35 34 C40 25 44 20 47 22 Z" fill="#e06d2b"/>' +
        '<path d="M35 38 L42 43 M29 47 L35 51 M23 55 L28 58" stroke="#b94e16" stroke-width="2" stroke-linecap="round"/>' +
        '</svg>',
      sourdough:
        '<svg viewBox="0 0 80 80" width="' + w + '" height="' + h + '" aria-hidden="true">' +
        '<ellipse cx="40" cy="50" rx="28" ry="18" fill="#c98842"/>' +
        '<path d="M13 48 C15 26 65 26 67 48 C65 60 15 60 13 48 Z" fill="#d99b52"/>' +
        '<path d="M24 38 C32 33 48 33 56 38" stroke="#f5e6c8" stroke-width="3" stroke-linecap="round" fill="none"/>' +
        '<path d="M29 46 C36 43 44 43 51 46" stroke="#b3712e" stroke-width="2.2" stroke-linecap="round" fill="none"/>' +
        '<circle cx="23" cy="49" r="1.5" fill="#f5e6c8"/><circle cx="57" cy="48" r="1.5" fill="#f5e6c8"/>' +
        '</svg>',
      eggs:
        '<svg viewBox="0 0 80 80" width="' + w + '" height="' + h + '" aria-hidden="true">' +
        '<ellipse cx="27" cy="47" rx="12" ry="16" fill="#e9d8be" stroke="#ccb798" stroke-width="1.5"/>' +
        '<ellipse cx="53" cy="47" rx="12" ry="16" fill="#d7b48a" stroke="#b99368" stroke-width="1.5"/>' +
        '<ellipse cx="40" cy="42" rx="13" ry="18" fill="#f6efe2" stroke="#d5c7b0" stroke-width="1.5"/>' +
        '<circle cx="37" cy="36" r="1.4" fill="#c4a682"/><circle cx="44" cy="44" r="1.2" fill="#c4a682"/>' +
        '<circle cx="55" cy="42" r="1.3" fill="#9c7349"/>' +
        '</svg>',
      greens:
        '<svg viewBox="0 0 80 80" width="' + w + '" height="' + h + '" aria-hidden="true">' +
        '<path d="M40 60 C22 56 15 39 24 24 C34 26 42 38 40 60 Z" fill="#4f945e"/>' +
        '<path d="M40 60 C58 56 65 39 56 24 C46 26 38 38 40 60 Z" fill="#3b7a4a"/>' +
        '<path d="M40 62 C30 48 31 24 40 16 C49 24 50 48 40 62 Z" fill="#68ad6f"/>' +
        '<path d="M40 22 V61" stroke="#eaf6ee" stroke-width="2" stroke-linecap="round"/>' +
        '</svg>',
      apples:
        '<svg viewBox="0 0 80 80" width="' + w + '" height="' + h + '" aria-hidden="true">' +
        '<path d="M40 24 C40 17 44 13 48 12" stroke="#6c4829" stroke-width="3" stroke-linecap="round" fill="none"/>' +
        '<path d="M43 20 C48 14 56 15 58 20 C52 23 47 23 43 20 Z" fill="#3e7b4f"/>' +
        '<path d="M40 26 C28 21 18 32 20 46 C22 58 31 66 38 64 C39 63 41 63 42 64 C49 66 58 58 60 46 C62 32 52 21 40 26 Z" fill="#c94632"/>' +
        '<path d="M29 34 C26 39 26 45 28 49" stroke="#f09a7a" stroke-width="3" stroke-linecap="round" fill="none"/>' +
        '</svg>',
      tomatoes:
        '<svg viewBox="0 0 80 80" width="' + w + '" height="' + h + '" aria-hidden="true">' +
        '<path d="M24 22 C35 16 49 17 58 24" stroke="#3b7a4a" stroke-width="3" stroke-linecap="round" fill="none"/>' +
        '<circle cx="29" cy="45" r="13" fill="#e59a24"/>' +
        '<circle cx="51" cy="47" r="13" fill="#dd7f1d"/>' +
        '<circle cx="40" cy="36" r="13" fill="#f0b429"/>' +
        '<circle cx="36" cy="32" r="3" fill="#fde39b"/>' +
        '<path d="M36 23 L40 27 L44 23" stroke="#2d663a" stroke-width="2.5" stroke-linecap="round" fill="none"/>' +
        '</svg>',
      cheddar:
        '<svg viewBox="0 0 80 80" width="' + w + '" height="' + h + '" aria-hidden="true">' +
        '<polygon points="16,52 62,36 62,58 16,60" fill="#e6a72e"/>' +
        '<polygon points="16,52 44,24 62,36" fill="#f4c454"/>' +
        '<circle cx="38" cy="49" r="3.5" fill="#cf8d1b"/>' +
        '<circle cx="51" cy="47" r="2.5" fill="#cf8d1b"/>' +
        '<circle cx="43" cy="36" r="2.5" fill="#e0a42b"/>' +
        '</svg>',
      honey:
        '<svg viewBox="0 0 80 80" width="' + w + '" height="' + h + '" aria-hidden="true">' +
        '<rect x="28" y="16" width="24" height="8" rx="3" fill="#9c6a2b"/>' +
        '<rect x="22" y="25" width="36" height="40" rx="10" fill="#df9726"/>' +
        '<rect x="26" y="34" width="28" height="16" rx="3" fill="#fffaf0"/>' +
        '<line x1="31" y1="40" x2="49" y2="40" stroke="#9c6a2b" stroke-width="2" stroke-linecap="round"/>' +
        '<line x1="34" y1="45" x2="46" y2="45" stroke="#c89a54" stroke-width="2" stroke-linecap="round"/>' +
        '</svg>',
    };
    return (
      svgs[id] ||
      '<svg viewBox="0 0 80 80" width="' + w + '" height="' + h + '" aria-hidden="true">' +
      '<circle cx="40" cy="40" r="22" fill="#3e7b4f" opacity="0.22"/>' +
      '<path d="M40 56 C28 48 28 30 40 22 C52 30 52 48 40 56 Z" fill="#3e7b4f"/>' +
      '</svg>'
    );
  }

  function loadCart() {
    try {
      var raw = localStorage.getItem(CART_KEY);
      if (!raw) return [];
      var parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_err) {
      return [];
    }
  }

  function saveCart(items) {
    try {
      localStorage.setItem(CART_KEY, JSON.stringify(items));
    } catch (_err) {
      // Ignore storage quota issues.
    }
    updateCartBadge(items);
  }

  function clearCart() {
    try {
      localStorage.removeItem(CART_KEY);
    } catch (_err) {
      // Ignore storage issues.
    }
    updateCartBadge([]);
  }

  function cartCount(items) {
    return items.reduce(function (sum, item) {
      return sum + (Number(item.qty) || 0);
    }, 0);
  }

  function cartTotalCents(items) {
    return items.reduce(function (sum, item) {
      return sum + (Number(item.priceCents) || 0) * (Number(item.qty) || 0);
    }, 0);
  }

  function updateCartBadge(items) {
    var countEl = document.querySelector('[data-testid="cart-count"]');
    if (countEl) {
      countEl.textContent = String(cartCount(items || loadCart()));
    }
  }

  function addItemToCart(product) {
    var items = loadCart();
    var existing = items.find(function (entry) {
      return entry.id === product.id;
    });
    if (existing) {
      existing.qty += 1;
    } else {
      items.push({
        id: product.id,
        name: product.name,
        farm: product.farm,
        unit: product.unit,
        priceCents: product.priceCents,
        qty: 1,
      });
    }
    saveCart(items);
    try {
      if (window.StatPixel && typeof window.StatPixel.track === 'function') {
        window.StatPixel.track('add_to_cart', { productId: product.id });
      }
    } catch (_err) {
      // Analytics is best-effort.
    }
    return items;
  }

  function cartSignature(items) {
    return items
      .map(function (i) {
        return i.id + ':' + i.qty + ':' + i.priceCents;
      })
      .sort()
      .join('|');
  }

  function generateKey() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return 'gf_' + window.crypto.randomUUID();
    }
    return 'gf_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
  }

  function loadCheckoutAttempt(items) {
    var sig = cartSignature(items);
    try {
      var raw = localStorage.getItem(ATTEMPT_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && parsed.cartSignature === sig && parsed.idempotencyKey) {
          return parsed;
        }
      }
    } catch (_err) {
      // Start a fresh attempt record.
    }
    var fresh = {
      idempotencyKey: generateKey(),
      cartSignature: sig,
      status: 'idle',
      message: '',
      customerName: '',
      email: '',
      pickupSlot: 'today-16',
    };
    saveCheckoutAttempt(fresh);
    return fresh;
  }

  function saveCheckoutAttempt(attempt) {
    try {
      localStorage.setItem(ATTEMPT_KEY, JSON.stringify(attempt));
    } catch (_err) {
      // Ignore storage issues.
    }
  }

  function clearCheckoutAttempt() {
    try {
      localStorage.removeItem(ATTEMPT_KEY);
    } catch (_err) {
      // Ignore storage issues.
    }
  }

  function showBanner(el, kind, title, message) {
    if (!el) return;
    el.className = 'banner banner-' + kind;
    el.hidden = false;
    el.innerHTML =
      '<div>' +
      (title ? '<span class="banner-title">' + escapeHtml(title) + '</span>' : '') +
      '<span>' + escapeHtml(message) + '</span>' +
      '</div>';
  }

  function hideBanner(el) {
    if (!el) return;
    el.hidden = true;
    el.innerHTML = '';
  }

  function injectDeferredScripts() {
    if (MODE !== 'hardened') return;
    window.addEventListener('load', function () {
      var pixel = document.createElement('script');
      pixel.src = 'https://cdn.statpixel.test/pixel.js';
      pixel.async = true;
      document.head.appendChild(pixel);

      if (PAGE === 'checkout') {
        var mapScript = document.createElement('script');
        mapScript.src = 'https://tiles.mapnest.test/embed.js';
        mapScript.async = true;
        document.head.appendChild(mapScript);
      }
    });
  }

  function initShop() {
    var loadingEl = document.getElementById('shop-loading');
    var gridEl = document.getElementById('product-grid');
    var bannerEl = document.getElementById('shop-banner');

    function renderProducts(products) {
      var cart = loadCart();
      var qtyById = {};
      cart.forEach(function (item) {
        qtyById[item.id] = item.qty;
      });

      gridEl.innerHTML = products
        .map(function (p) {
          var inCart = qtyById[p.id] || 0;
          var btnLabel = inCart > 0 ? 'Add another (' + inCart + ')' : 'Add to cart';
          var btnClass = inCart > 0 ? 'btn btn-primary btn-add in-cart' : 'btn btn-primary btn-add';
          return (
            '<article class="product-card" data-product-id="' + escapeHtml(p.id) + '">' +
            '  <div class="product-art">' +
            (p.tag ? '<span class="product-tag">' + escapeHtml(p.tag) + '</span>' : '') +
            '    <span class="product-stock">' + escapeHtml(p.stock) + ' left</span>' +
            produceSvg(p.id, 84) +
            '  </div>' +
            '  <div class="product-body">' +
            '    <h2 class="product-name">' + escapeHtml(p.name) + '</h2>' +
            '    <div class="product-farm">' + escapeHtml(p.farm) + '</div>' +
            '    <div class="product-footer">' +
            '      <div class="product-price">' +
            formatMoney(p.priceCents) +
            '        <span class="product-unit">' + escapeHtml(p.unit) + '</span>' +
            '      </div>' +
            '      <button type="button" class="' + btnClass + '" data-testid="add-' + escapeHtml(p.id) + '" data-add-id="' + escapeHtml(p.id) + '">' +
            escapeHtml(btnLabel) +
            '      </button>' +
            '    </div>' +
            '  </div>' +
            '</article>'
          );
        })
        .join('');

      gridEl.querySelectorAll('[data-add-id]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var id = btn.getAttribute('data-add-id');
          var item = products.find(function (p) {
            return p.id === id;
          });
          if (!item) return;
          addItemToCart(item);
          renderProducts(products);
        });
      });
    }

    async function loadProducts() {
      loadingEl.hidden = false;
      loadingEl.setAttribute('aria-busy', 'true');
      hideBanner(bannerEl);

      if (MODE === 'hardened') {
        try {
          var res = await fetch('/api/products', {
            signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(4000) : undefined,
          });
          var data = await res.json();
          if (!res.ok || !data || !Array.isArray(data.products)) {
            throw new Error('catalog_unavailable');
          }
          if (data.stale) {
            showBanner(
              bannerEl,
              'warn',
              'Showing saved co-op prices',
              'Live supplier updates are temporarily unavailable. Showing prices from ' + (data.cachedTime || 'earlier today') + '.'
            );
          }
          renderProducts(data.products);
        } catch (_err) {
          showBanner(
            bannerEl,
            'error',
            'Unable to load this week\'s harvest',
            'We could not reach our supplier right now. Please refresh the page in a moment.'
          );
        } finally {
          loadingEl.hidden = true;
          loadingEl.setAttribute('aria-busy', 'false');
        }
        return;
      }

      try {
        var res = await fetch('/api/products');
        var data = await res.json();
        if (!res.ok) {
          throw new Error(data.error || 'Failed to load products');
        }
        renderProducts(data.products);
      } catch (err) {
        showBanner(bannerEl, 'error', 'Could not load products', err.message || String(err));
      } finally {
        loadingEl.hidden = true;
        loadingEl.setAttribute('aria-busy', 'false');
      }
    }

    loadProducts();
  }

  function initCart() {
    var listEl = document.getElementById('cart-items');
    var summaryEl = document.getElementById('cart-summary');
    var emptyEl = document.getElementById('cart-empty');
    var contentEl = document.getElementById('cart-content');

    function render() {
      var items = loadCart();
      updateCartBadge(items);

      if (items.length === 0) {
        emptyEl.hidden = false;
        contentEl.hidden = true;
        return;
      }

      emptyEl.hidden = true;
      contentEl.hidden = false;

      listEl.innerHTML = items
        .map(function (item) {
          return (
            '<div class="cart-row" data-cart-id="' + escapeHtml(item.id) + '">' +
            '  <div class="cart-thumb">' + produceSvg(item.id, 44) + '</div>' +
            '  <div>' +
            '    <div class="cart-item-name">' + escapeHtml(item.name) + '</div>' +
            '    <div class="cart-item-meta">' + escapeHtml(item.farm) + ' | ' + formatMoney(item.priceCents) + ' / ' + escapeHtml(item.unit) + '</div>' +
            '  </div>' +
            '  <div class="qty-control">' +
            '    <button type="button" class="qty-btn" data-qty-delta="-1" data-id="' + escapeHtml(item.id) + '" aria-label="Decrease quantity">-</button>' +
            '    <span class="qty-val">' + escapeHtml(item.qty) + '</span>' +
            '    <button type="button" class="qty-btn" data-qty-delta="1" data-id="' + escapeHtml(item.id) + '" aria-label="Increase quantity">+</button>' +
            '  </div>' +
            '  <div class="line-price">' + formatMoney(item.priceCents * item.qty) + '</div>' +
            '</div>'
          );
        })
        .join('');

      var total = cartTotalCents(items);
      summaryEl.innerHTML =
        '<div class="summary-row"><span>Items (' + cartCount(items) + ')</span><span>' + formatMoney(total) + '</span></div>' +
        '<div class="summary-row"><span>Co-op pickup</span><span>Free</span></div>' +
        '<div class="summary-row total"><span>Total</span><span>' + formatMoney(total) + '</span></div>';

      listEl.querySelectorAll('[data-qty-delta]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var id = btn.getAttribute('data-id');
          var delta = Number(btn.getAttribute('data-qty-delta'));
          var next = loadCart()
            .map(function (entry) {
              if (entry.id !== id) return entry;
              return Object.assign({}, entry, { qty: entry.qty + delta });
            })
            .filter(function (entry) {
              return entry.qty > 0;
            });
          saveCart(next);
          render();
        });
      });
    }

    render();
  }

  function initCheckout() {
    var checkoutItems = loadCart();
    var emptyEl = document.getElementById('checkout-empty');
    var layoutEl = document.getElementById('checkout-layout');
    var summaryItemsEl = document.getElementById('checkout-summary-items');
    var totalEl = document.getElementById('checkout-total');
    var formEl = document.getElementById('checkout-form');
    var nameInput = document.getElementById('customer-name');
    var emailInput = document.getElementById('customer-email');
    var slotSelect = document.getElementById('pickup-slot');
    var payBtn = document.getElementById('pay-button');
    var bannerEl = document.getElementById('checkout-banner');

    if (checkoutItems.length === 0) {
      emptyEl.hidden = false;
      layoutEl.hidden = true;
      return;
    }

    emptyEl.hidden = true;
    layoutEl.hidden = false;

    var totalCents = cartTotalCents(checkoutItems);
    summaryItemsEl.innerHTML = checkoutItems
      .map(function (item) {
        return (
          '<li><span>' +
          escapeHtml(item.qty) + ' x ' + escapeHtml(item.name) +
          '</span><span>' + formatMoney(item.priceCents * item.qty) + '</span></li>'
        );
      })
      .join('');
    totalEl.textContent = formatMoney(totalCents);

    var payLabel = 'Pay ' + formatMoney(totalCents);
    payBtn.textContent = payLabel;

    var attempt = null;
    var startStatusWatch = function () {};
    if (MODE === 'hardened') {
      attempt = loadCheckoutAttempt(checkoutItems);
      if (attempt.customerName) nameInput.value = attempt.customerName;
      if (attempt.email) emailInput.value = attempt.email;
      if (attempt.pickupSlot) slotSelect.value = attempt.pickupSlot;

      if (attempt.status === 'unknown' && attempt.message) {
        showBanner(bannerEl, 'warn', 'Payment status unknown', attempt.message);
      } else if (attempt.status === 'error' && attempt.message) {
        showBanner(bannerEl, 'error', 'Payment did not go through', attempt.message);
      }

      var persistDraft = function () {
        attempt.customerName = nameInput.value;
        attempt.email = emailInput.value;
        attempt.pickupSlot = slotSelect.value;
        saveCheckoutAttempt(attempt);
      };
      nameInput.addEventListener('input', persistDraft);
      emailInput.addEventListener('input', persistDraft);
      slotSelect.addEventListener('change', persistDraft);

      // Paylane tells the server about a charge even when its reply to us got lost,
      // so while the status is unknown keep asking the server how it ended.
      var pollTimer = null;
      var pollUntil = 0;
      var checkStatus = function () {
        return fetch('/api/checkout/status?key=' + encodeURIComponent(attempt.idempotencyKey))
          .then(function (r) {
            return r.ok ? r.json() : null;
          })
          .then(function (info) {
            if (info && info.status === 'confirmed' && info.orderNumber) {
              if (pollTimer) clearInterval(pollTimer);
              clearCart();
              clearCheckoutAttempt();
              window.location.href = '/confirmation?order=' + encodeURIComponent(info.orderNumber);
            }
          })
          .catch(function () {});
      };
      startStatusWatch = function () {
        pollUntil = Date.now() + 60000;
        if (pollTimer) return;
        pollTimer = setInterval(function () {
          if (Date.now() > pollUntil) {
            clearInterval(pollTimer);
            pollTimer = null;
            return;
          }
          checkStatus();
        }, 1500);
      };

      checkStatus();
      if (attempt.status === 'unknown') startStatusWatch();
    }

    function setBusy(busy) {
      payBtn.disabled = busy;
      payBtn.setAttribute('aria-busy', busy ? 'true' : 'false');
      if (busy) {
        payBtn.innerHTML =
          '<span class="spinner" role="progressbar" aria-label="Processing payment"></span>' +
          '<span>Processing payment...</span>';
      } else {
        payBtn.textContent = payLabel;
      }
    }

    formEl.addEventListener('submit', async function (event) {
      event.preventDefault();
      hideBanner(bannerEl);

      var customerName = nameInput.value.trim();
      var email = emailInput.value.trim();
      var pickupSlot = slotSelect.value;

      if (!customerName || !email) {
        showBanner(bannerEl, 'error', 'Missing details', 'Please enter your name and email address for your pickup receipt.');
        return;
      }

      setBusy(true);

      if (MODE === 'hardened') {
        attempt.customerName = customerName;
        attempt.email = email;
        attempt.pickupSlot = pickupSlot;
        saveCheckoutAttempt(attempt);

        try {
          var res = await fetch('/api/checkout', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              customerName: customerName,
              email: email,
              pickupSlot: pickupSlot,
              items: checkoutItems,
              idempotencyKey: attempt.idempotencyKey,
            }),
            signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(4500) : undefined,
          });
          var data = await res.json().catch(function () {
            return null;
          });

          if (res.ok && data && data.ok && data.order) {
            clearCart();
            clearCheckoutAttempt();
            window.location.href = '/confirmation?order=' + encodeURIComponent(data.order.orderNumber);
            return;
          }

          if (!data || data.paymentStatus === 'unknown') {
            var unknownMsg = (data && data.message) || UNKNOWN_MSG;
            attempt.status = 'unknown';
            attempt.message = unknownMsg;
            saveCheckoutAttempt(attempt);
            showBanner(bannerEl, 'warn', 'Payment status unknown', unknownMsg);
            startStatusWatch();
          } else {
            var declinedMsg =
              (data && data.message) ||
              'Our payments company is temporarily unavailable. Your card was not charged and your cart is saved. Please try again in a moment.';
            attempt.status = 'error';
            attempt.message = declinedMsg;
            saveCheckoutAttempt(attempt);
            showBanner(bannerEl, 'error', 'Payment did not go through', declinedMsg);
          }
        } catch (_err) {
          attempt.status = 'unknown';
          attempt.message = UNKNOWN_MSG;
          saveCheckoutAttempt(attempt);
          showBanner(bannerEl, 'warn', 'Payment status unknown', UNKNOWN_MSG);
          startStatusWatch();
        } finally {
          setBusy(false);
        }
        return;
      }

      clearCart();
      try {
        var res = await fetch('/api/checkout', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            customerName: customerName,
            email: email,
            pickupSlot: pickupSlot,
            items: checkoutItems,
          }),
        });
        var data = await res.json();
        if (!res.ok || !data.order) {
          throw new Error(data.error || 'Checkout failed');
        }
        window.location.href = '/confirmation?order=' + encodeURIComponent(data.order.orderNumber);
      } catch (_err) {
        setBusy(false);
        showBanner(
          bannerEl,
          'error',
          'Payment error',
          'Something went wrong while completing your order. Please try again.'
        );
      }
    });
  }

  function initConfirmation() {
    var params = new URLSearchParams(window.location.search);
    var orderNumber = params.get('order') || '';
    var loadingEl = document.getElementById('confirm-loading');
    var cardEl = document.getElementById('confirm-card');
    var errorEl = document.getElementById('confirm-error');

    if (!orderNumber) {
      loadingEl.hidden = true;
      showBanner(errorEl, 'error', 'Order not found', 'We could not find an order number in this link.');
      return;
    }

    fetch('/api/orders/' + encodeURIComponent(orderNumber))
      .then(function (res) {
        return res.json().then(function (body) {
          return { ok: res.ok, body: body };
        });
      })
      .then(function (result) {
        loadingEl.hidden = true;
        if (!result.ok || !result.body || !result.body.order) {
          showBanner(errorEl, 'error', 'Order not found', 'We could not find that order.');
          return;
        }
        var order = result.body.order;
        cardEl.hidden = false;
        document.getElementById('confirm-order-number').textContent = 'Order #' + order.orderNumber;
        document.getElementById('confirm-name').textContent = order.customerName;
        document.getElementById('confirm-slot').textContent = SLOT_LABELS[order.pickupSlot] || order.pickupSlot;
        document.getElementById('confirm-total').textContent = formatMoney(order.totalCents);
        document.getElementById('confirm-items').innerHTML = order.items
          .map(function (item) {
            return (
              '<li><span>' +
              escapeHtml(item.qty) + ' x ' + escapeHtml(item.name) +
              '</span><span>' + formatMoney(item.priceCents * item.qty) + '</span></li>'
            );
          })
          .join('');

        var emailBanner = document.getElementById('confirm-email-banner');
        if (order.emailStatus === 'sending') {
          showBanner(emailBanner, 'ok', 'Receipt on its way', 'Your receipt is on its way to ' + order.email + '.');
        } else if (order.emailStatus === 'queued') {
          showBanner(
            emailBanner,
            'warn',
            'Your receipt may arrive late',
            'Our email service is currently delayed, so we queued your receipt for ' +
              order.email +
              '. Your order is confirmed; please keep your order number for pickup.'
          );
        } else {
          showBanner(
            emailBanner,
            'ok',
            'Receipt sent',
            'A copy of your receipt has been sent to ' + order.email + '.'
          );
        }
      })
      .catch(function () {
        loadingEl.hidden = true;
        showBanner(errorEl, 'error', 'Could not load order', 'Please refresh the page to view your confirmation.');
      });
  }

  updateCartBadge();
  injectDeferredScripts();

  if (PAGE === 'shop') initShop();
  if (PAGE === 'cart') initCart();
  if (PAGE === 'checkout') initCheckout();
  if (PAGE === 'confirmation') initConfirmation();
})();
