// Shows the member price on the static service price cards for a logged-in member (all maths comes from membership-pricing.js).
(function () {
  function apply() {
    const rate = Number(window.membershipDiscountRate || 0);
    const planName = window.membershipPlanName || 'medlemskap';
    document.querySelectorAll('.price-card').forEach(card => {
      const priceNode = card.querySelector(':scope > strong');
      if (!priceNode) return;
      if (!priceNode.dataset.original) priceNode.dataset.original = priceNode.textContent.trim();
      card.querySelector('.member-price-label')?.remove();
      priceNode.replaceChildren();
      const parsed = priceNode.dataset.original.match(/^(Från\s+)?(\d[\d\s]*)\s*kr(.*)$/);
      const isCeramic = /keramiskt/i.test(card.querySelector('h3')?.textContent || '');
      const promotionRate = isCeramic ? window.PRIMA_MEMBERSHIP_PROMOTION_RATE?.(window.primaMembership) : 0;
      const cardRate = promotionRate || rate;
      if (!cardRate || !parsed) {
        priceNode.textContent = priceNode.dataset.original;
        return;
      }
      const old = document.createElement('del');
      old.textContent = priceNode.dataset.original;
      const amount = window.PRIMA_MEMBER_PRICE(Number(parsed[2].replace(/\s/g, '')), cardRate);
      priceNode.append(old, ` ${parsed[1] || ''}${window.PRIMA_FORMAT_KR(amount)}${parsed[3] || ''}`);
      const label = document.createElement('small');
      label.className = 'member-price-label';
      label.textContent = promotionRate ? '\u221250 % med 12 månaders medlemskap' : `\u2212${Math.round(cardRate * 100)} % med ${planName}`;
      priceNode.after(label);
    });
  }
  window.addEventListener('membershipDiscountChanged', apply);
  document.addEventListener('DOMContentLoaded', apply);
})();
