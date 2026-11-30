(function () {
  'use strict';
  var root = document.documentElement;

  // ---------- theme toggle ----------
  // Works from the *effective* theme, so the first click always does something,
  // even when the page is following the system setting.
  var dark = window.matchMedia('(prefers-color-scheme: dark)');
  function effectiveTheme() {
    return root.getAttribute('data-theme') || (dark.matches ? 'dark' : 'light');
  }
  var toggle = document.getElementById('theme-toggle');
  if (toggle) {
    toggle.addEventListener('click', function () {
      var next = effectiveTheme() === 'dark' ? 'light' : 'dark';
      root.setAttribute('data-theme', next);
      try { localStorage.setItem('theme', next); } catch (e) {}
    });
  }

  // ---------- header border once scrolled ----------
  var header = document.getElementById('site-header');
  if (header) {
    var onScroll = function () { header.classList.toggle('scrolled', window.scrollY > 8); };
    window.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
  }

  var content = document.querySelector('.post-content');

  // ---------- heading anchors ----------
  if (content) {
    content.querySelectorAll('h2[id], h3[id], h4[id]').forEach(function (h) {
      var a = document.createElement('a');
      a.className = 'heading-anchor';
      a.href = '#' + h.id;
      a.textContent = '#';
      a.setAttribute('aria-label', 'Link to this section');
      h.appendChild(a);
    });
  }

  // ---------- copy buttons on code blocks ----------
  if (content) {
    content.querySelectorAll('pre').forEach(function (pre) {
      var block = pre.closest('.highlight') || pre;
      if (block.parentElement && block.parentElement.classList.contains('code-block-wrapper')) return;
      var wrapper = document.createElement('div');
      wrapper.className = 'code-block-wrapper';
      block.parentNode.insertBefore(wrapper, block);
      wrapper.appendChild(block);

      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'copy-button';
      button.textContent = 'Copy';
      button.setAttribute('aria-label', 'Copy code to clipboard');
      button.addEventListener('click', function () {
        var code = pre.querySelector('code') || pre;
        var done = function (label) {
          button.textContent = label;
          setTimeout(function () { button.textContent = 'Copy'; }, 1800);
        };
        if (navigator.clipboard) {
          navigator.clipboard.writeText(code.innerText).then(
            function () { done('Copied!'); },
            function () { done('Failed'); }
          );
        } else {
          done('Failed');
        }
      });
      wrapper.appendChild(button);
    });
  }

  // ---------- table of contents: highlight the current section ----------
  var tocLinks = document.querySelectorAll('.toc nav a[href^="#"]');
  if (tocLinks.length) {
    var byId = {};
    tocLinks.forEach(function (a) {
      var id = decodeURIComponent(a.getAttribute('href').slice(1));
      (byId[id] = byId[id] || []).push(a);
    });
    var headings = Object.keys(byId)
      .map(function (id) { return document.getElementById(id); })
      .filter(Boolean);
    var currentId = null;
    var update = function () {
      // the last heading above the top quarter of the screen is the current section
      var line = window.innerHeight * 0.25;
      var id = null;
      for (var k = 0; k < headings.length; k++) {
        if (headings[k].getBoundingClientRect().top <= line) id = headings[k].id; else break;
      }
      if (id === currentId) return;
      currentId = id;
      tocLinks.forEach(function (a) { a.classList.remove('active'); });
      (byId[id] || []).forEach(function (a) { a.classList.add('active'); });
    };
    var ticking = false;
    window.addEventListener('scroll', function () {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(function () { ticking = false; update(); });
    }, { passive: true });
    update();
  }

  // ---------- home page: filter posts by topic ----------
  var filters = document.querySelector('[data-filters]');
  var cards = document.querySelector('[data-cards]');
  if (filters && cards) {
    filters.hidden = false;
    filters.addEventListener('click', function (event) {
      var button = event.target.closest('button[data-tag]');
      if (!button) return;
      var tag = button.getAttribute('data-tag');
      filters.querySelectorAll('button').forEach(function (b) {
        b.setAttribute('aria-pressed', b === button ? 'true' : 'false');
      });
      cards.querySelectorAll(':scope > li').forEach(function (li) {
        var tags = (li.getAttribute('data-tags') || '').split(' ');
        li.hidden = tag !== '' && tags.indexOf(tag) === -1;
      });
    });
  }
})();
