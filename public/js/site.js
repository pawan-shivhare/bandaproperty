// Banda Property: menu, fade-in and media lightbox.
(function () {
  // ── Mobile menu ──
  window.toggleMenu = function () {
    document.getElementById('mobileMenu').classList.toggle('open');
  };
  document.addEventListener('click', function (e) {
    var menu = document.getElementById('mobileMenu');
    var hb = document.getElementById('hamburger');
    if (menu && menu.classList.contains('open') && !menu.contains(e.target) && !hb.contains(e.target)) {
      menu.classList.remove('open');
    }
  });

  // ── Fade in on scroll ──
  if ('IntersectionObserver' in window) {
    var observer = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) { if (e.isIntersecting) e.target.classList.add('visible'); });
    }, { threshold: 0.08 });
    document.querySelectorAll('.fade-in').forEach(function (el) { observer.observe(el); });
  } else {
    document.querySelectorAll('.fade-in').forEach(function (el) { el.classList.add('visible'); });
  }

  // ── Lightbox: media list comes from the element's data-media attribute ──
  var items = [];
  var current = 0;

  function isVideo(src) { return /\.(mp4|mov|webm)(\?|$)/i.test(src); }

  function show() {
    var img = document.getElementById('lb-img');
    var vid = document.getElementById('lb-video');
    var src = items[current];
    if (!src) return;
    if (isVideo(src)) {
      img.style.display = 'none';
      document.getElementById('lb-video-src').src = src;
      vid.load();
      vid.style.display = 'block';
    } else {
      vid.pause();
      vid.style.display = 'none';
      img.src = src;
      img.style.display = 'block';
    }
    var multi = items.length > 1 ? 'flex' : 'none';
    document.querySelector('.lb-prev').style.display = multi;
    document.querySelector('.lb-next').style.display = multi;
  }

  window.openLightbox = function (el, index) {
    try { items = JSON.parse(el.getAttribute('data-media') || '[]'); } catch (_) { items = []; }
    if (!items.length) return;
    current = index || 0;
    show();
    document.getElementById('lightbox').classList.add('open');
    document.body.style.overflow = 'hidden';
  };

  window.lbNav = function (dir) {
    current = (current + dir + items.length) % items.length;
    show();
  };

  window.closeLightbox = function () {
    // Fix: stop the walkthrough video (and its sound) when the viewer closes.
    var vid = document.getElementById('lb-video');
    if (vid) vid.pause();
    document.getElementById('lightbox').classList.remove('open');
    document.body.style.overflow = '';
  };

  window.closeLightboxOutside = function (e) {
    if (e.target.id === 'lightbox') window.closeLightbox();
  };

  document.addEventListener('keydown', function (e) {
    var lb = document.getElementById('lightbox');
    if (!lb || !lb.classList.contains('open')) return;
    if (e.key === 'Escape') window.closeLightbox();
    if (e.key === 'ArrowLeft') window.lbNav(-1);
    if (e.key === 'ArrowRight') window.lbNav(1);
  });
})();
