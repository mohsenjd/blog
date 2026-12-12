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
      // blocks from the render hook have a header bar: the button lives there, always visible
      var figure = pre.closest('.code-block');
      var head = figure && figure.querySelector('.code-head');
      var wrapper = head;
      if (!head) {
        var block = pre.closest('.highlight') || pre;
        if (block.parentElement && block.parentElement.classList.contains('code-block-wrapper')) return;
        wrapper = document.createElement('div');
        wrapper.className = 'code-block-wrapper';
        block.parentNode.insertBefore(wrapper, block);
        wrapper.appendChild(block);
      }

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

  // ---------- checklists: tick items off, remembered in this browser ----------
  if (content) {
    content.querySelectorAll('ul').forEach(function (list, listIndex) {
      var items = Array.prototype.filter.call(list.children, function (li) {
        return li.querySelector(':scope > input[type="checkbox"]');
      });
      if (!items.length) return;

      var key = 'checklist:' + location.pathname + ':' + listIndex;
      var saved = [];
      try { saved = JSON.parse(localStorage.getItem(key) || '[]'); } catch (e) { saved = []; }

      var status = document.createElement('p');
      status.className = 'checklist-status';
      status.setAttribute('aria-live', 'polite');
      var count = document.createElement('span');
      var bar = document.createElement('span');
      bar.className = 'checklist-bar';
      bar.setAttribute('aria-hidden', 'true');
      var fill = document.createElement('span');
      bar.appendChild(fill);
      var reset = document.createElement('button');
      reset.type = 'button';
      reset.className = 'link-button checklist-reset';
      reset.textContent = 'Reset';
      status.appendChild(count);
      status.appendChild(bar);
      status.appendChild(reset);
      list.parentNode.insertBefore(status, list);
      list.classList.add('checklist');

      var boxes = items.map(function (li, i) {
        var box = li.querySelector(':scope > input[type="checkbox"]');
        box.disabled = false;
        box.removeAttribute('disabled');
        // wrap the text in a label so tapping the words ticks the box too
        var label = document.createElement('label');
        label.htmlFor = box.id = key.replace(/[^a-z0-9]+/gi, '-') + '-' + i;
        while (box.nextSibling) label.appendChild(box.nextSibling);
        li.appendChild(label);
        box.checked = saved.indexOf(i) !== -1;
        return box;
      });

      function update(save) {
        var done = [];
        boxes.forEach(function (b, i) {
          if (b.checked) done.push(i);
          b.closest('li').classList.toggle('is-done', b.checked);
        });
        count.textContent = done.length === boxes.length
          ? 'All ' + boxes.length + ' done'
          : done.length + ' of ' + boxes.length + ' done';
        fill.style.width = (done.length / boxes.length * 100) + '%';
        status.classList.toggle('is-complete', done.length === boxes.length);
        reset.hidden = done.length === 0;
        if (save) {
          try { localStorage.setItem(key, JSON.stringify(done)); } catch (e) {}
        }
      }
      boxes.forEach(function (b) { b.addEventListener('change', function () { update(true); }); });
      reset.addEventListener('click', function () {
        boxes.forEach(function (b) { b.checked = false; });
        update(true);
      });
      update(false);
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

  // ---------- back to top: only once the reader is well into a post ----------
  var toTop = document.querySelector('[data-to-top]');
  if (toTop) {
    var ticking = false;
    var update = function () {
      toTop.hidden = window.scrollY < window.innerHeight * 1.5;
      ticking = false;
    };
    window.addEventListener('scroll', function () {
      if (!ticking) { ticking = true; window.requestAnimationFrame(update); }
    }, { passive: true });
    update();
  }

  // ---------- home page: filter posts by topic ----------
  var filters = document.querySelector('[data-filters]');
  var cards = document.querySelector('[data-cards]');
  if (filters && cards) {
    filters.hidden = false;
    filters.addEventListener('click', function (event) {
      var button = event.target.closest('button[data-topic]');
      if (!button) return;
      var topic = button.getAttribute('data-topic');
      filters.querySelectorAll('button').forEach(function (b) {
        b.setAttribute('aria-pressed', b === button ? 'true' : 'false');
      });
      cards.querySelectorAll('li[data-topics]').forEach(function (li) {
        var topics = (li.getAttribute('data-topics') || '').split(' ');
        li.hidden = topic !== '' && topics.indexOf(topic) === -1;
      });
      // hide months with nothing left in them, and keep their counts right
      cards.querySelectorAll('[data-month-group]').forEach(function (group) {
        var shown = group.querySelectorAll('li[data-topics]:not([hidden])').length;
        group.hidden = shown === 0;
        var count = group.querySelector('.month-label .count');
        if (count) count.textContent = shown;
      });
    });
  }

  // ---------- "New" badge on posts from the last 7 days ----------
  // Worked out in the browser, so it stays right between site rebuilds.
  var DAY = 86400000;
  document.querySelectorAll('[data-new]').forEach(function (badge) {
    var t = Date.parse(badge.getAttribute('data-new') + 'T00:00:00Z');
    var age = Date.now() - t;
    badge.hidden = !(age >= 0 && age < 7 * DAY);
  });

  // ---------- reading progress: a thin bar, and time left next to the contents ----------
  var progress = document.querySelector('[data-progress]');
  var article = document.querySelector('.post-content');
  if (progress && article) {
    var bar = progress.firstElementChild;
    var timeLeft = document.querySelector('[data-time-left]');
    var minutes = timeLeft ? parseInt(timeLeft.getAttribute('data-minutes'), 10) || 0 : 0;
    progress.hidden = false;
    var lastText = '';
    var paint = function () {
      var rect = article.getBoundingClientRect();
      var total = rect.height - window.innerHeight * 0.6;
      var done = total > 0 ? Math.min(Math.max(-rect.top / total, 0), 1) : 1;
      bar.style.transform = 'scaleX(' + done.toFixed(4) + ')';
      if (timeLeft && minutes > 1) {
        var left = Math.ceil(minutes * (1 - done));
        var text = done <= 0.02 ? '' : left <= 0 ? 'Almost done' : '~' + left + ' min left';
        if (text !== lastText) {
          lastText = text;
          timeLeft.textContent = text;
          timeLeft.hidden = text === '';
        }
      }
      paintQueued = false;
    };
    var paintQueued = false;
    var queue = function () { if (!paintQueued) { paintQueued = true; requestAnimationFrame(paint); } };
    window.addEventListener('scroll', queue, { passive: true });
    window.addEventListener('resize', queue);
    paint();
  }

  // ---------- search ----------
  var dialog = document.getElementById('search-dialog');
  var input = document.getElementById('search-input');
  var results = document.getElementById('search-results');
  var statusEl = document.getElementById('search-status');
  var hints = document.getElementById('search-hints');
  var scriptEl = document.querySelector('script[data-search-index]');
  if (dialog && input && results && scriptEl && typeof dialog.showModal === 'function') {
    var indexUrl = scriptEl.getAttribute('data-search-index');
    var indexPromise = null;
    var posts = null;
    var selected = -1;

    var norm = function (str) {
      return (str || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[-_]/g, ' ');
    };
    var escapeHtml = function (str) {
      return str.replace(/[&<>"']/g, function (c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
      });
    };
    var escapeRe = function (str) { return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); };
    var count = function (hay, needle) {
      var n = 0, at = hay.indexOf(needle);
      while (at !== -1 && n < 20) { n++; at = hay.indexOf(needle, at + needle.length); }
      return n;
    };

    var loadIndex = function () {
      if (!indexPromise) {
        indexPromise = fetch(indexUrl)
          .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
          .then(function (data) {
            posts = data.map(function (p) {
              return {
                raw: p,
                title: norm(p.title),
                desc: norm(p.desc),
                labels: norm((p.topics || []).concat(p.tags || []).join(' ')),
                sections: (p.sections || []).map(function (s) {
                  return { raw: s, h: norm(s.h), t: norm(s.t) };
                })
              };
            });
            return posts;
          });
      }
      return indexPromise;
    };

    var snippet = function (text, terms) {
      var lower = norm(text);
      var at = -1;
      for (var k = 0; k < terms.length && at === -1; k++) at = lower.indexOf(terms[k]);
      if (at === -1) at = 0;
      var start = Math.max(0, at - 60);
      var end = Math.min(text.length, at + 140);
      if (start > 0) { var sp = text.indexOf(' ', start); if (sp !== -1 && sp < at) start = sp + 1; }
      if (end < text.length) { var ep = text.lastIndexOf(' ', end); if (ep > at) end = ep; }
      var out = escapeHtml(text.slice(start, end));
      var re = new RegExp('(' + terms.map(function (t) { return escapeRe(escapeHtml(t)); }).join('|') + ')', 'gi');
      out = out.replace(re, '<mark>$1</mark>');
      return (start > 0 ? '… ' : '') + out + (end < text.length ? ' …' : '');
    };
    var highlight = function (text, terms) {
      var re = new RegExp('(' + terms.map(function (t) { return escapeRe(escapeHtml(t)); }).join('|') + ')', 'gi');
      return escapeHtml(text).replace(re, '<mark>$1</mark>');
    };

    var search = function (query) {
      var q = norm(query).trim();
      var terms = q.split(/\s+/).filter(function (t) { return t.length >= 2; });
      if (!terms.length) return null;
      var found = [];
      posts.forEach(function (p) {
        var score = 0;
        var all = terms.every(function (term) {
          var inTitle = p.title.indexOf(term) !== -1;
          var inLabels = p.labels.indexOf(term) !== -1;
          var inDesc = p.desc.indexOf(term) !== -1;
          var inSections = p.sections.some(function (s) { return s.h.indexOf(term) !== -1 || s.t.indexOf(term) !== -1; });
          if (inTitle) score += 12;
          if (inLabels) score += 8;
          if (inDesc) score += 4;
          return inTitle || inLabels || inDesc || inSections;
        });
        if (!all) return;
        // pick the best matching section
        var best = null, bestScore = -1;
        p.sections.forEach(function (s) {
          var sc = 0, hits = 0;
          terms.forEach(function (term) {
            var h = s.h.indexOf(term) !== -1, c = count(s.t, term);
            if (h || c) hits++;
            sc += (h ? 6 : 0) + Math.min(c, 5);
          });
          if (q.indexOf(' ') !== -1 && (s.t.indexOf(q) !== -1 || s.h.indexOf(q) !== -1)) sc += 8;
          sc += hits * 4;
          if (sc > bestScore) { bestScore = sc; best = s; }
        });
        if (q.indexOf(' ') !== -1 && p.title.indexOf(q) !== -1) score += 10;
        score += Math.max(bestScore, 0);
        found.push({ post: p, section: best, score: score });
      });
      found.sort(function (a, b) { return b.score - a.score; });
      return { terms: terms, items: found.slice(0, 10) };
    };

    var select = function (i) {
      var links = results.querySelectorAll('a');
      if (!links.length) { selected = -1; return; }
      selected = (i + links.length) % links.length;
      links.forEach(function (a, k) { a.setAttribute('aria-selected', k === selected ? 'true' : 'false'); });
      links[selected].scrollIntoView({ block: 'nearest' });
    };

    var render = function () {
      var query = input.value;
      if (!posts) return;
      var res = search(query);
      results.innerHTML = '';
      selected = -1;
      if (!res) { statusEl.textContent = ''; hints.hidden = false; return; }
      hints.hidden = true;
      if (!res.items.length) {
        statusEl.textContent = 'No posts match “' + query.trim() + '”. Try a different word.';
        hints.hidden = false;
        return;
      }
      statusEl.textContent = res.items.length + (res.items.length === 1 ? ' post matches' : ' posts match');
      res.items.forEach(function (item) {
        var p = item.post.raw, s = item.section && item.section.raw;
        var href = p.url + (s && s.id ? '#' + s.id : '');
        var li = document.createElement('li');
        var html = '<a href="' + escapeHtml(href) + '" role="option" aria-selected="false">' +
          '<span class="sr-meta">' + escapeHtml((p.topics || []).join(' · ')) + '</span>' +
          '<span class="sr-title">' + highlight(p.title, res.terms) + '</span>';
        if (s && s.h) html += '<span class="sr-section">' + highlight(s.h, res.terms) + '</span>';
        var text = s && s.t ? s.t : p.desc;
        if (text) html += '<span class="sr-snippet">' + snippet(text, res.terms) + '</span>';
        html += '</a>';
        li.innerHTML = html;
        results.appendChild(li);
      });
      select(0);
    };

    var openSearch = function (prefill) {
      if (!dialog.open) dialog.showModal();
      if (typeof prefill === 'string') input.value = prefill;
      input.focus();
      input.select();
      if (!posts) statusEl.textContent = 'Loading…';
      loadIndex().then(function () {
        if (statusEl.textContent === 'Loading…') statusEl.textContent = '';
        render();
      }, function () {
        statusEl.textContent = 'Search is unavailable right now.';
      });
    };

    document.querySelectorAll('[data-search-open]').forEach(function (el) {
      el.hidden = false;
      el.addEventListener('click', function () { openSearch(); });
    });
    dialog.querySelectorAll('[data-search-close]').forEach(function (el) {
      el.addEventListener('click', function () { dialog.close(); });
    });
    dialog.querySelectorAll('[data-search-try]').forEach(function (el) {
      el.addEventListener('click', function () {
        input.value = el.getAttribute('data-search-try');
        input.focus();
        render();
      });
    });
    // click on the dimmed backdrop closes the dialog
    dialog.addEventListener('click', function (e) { if (e.target === dialog) dialog.close(); });
    results.addEventListener('click', function (e) { if (e.target.closest('a')) dialog.close(); });

    var debounce;
    input.addEventListener('input', function () {
      clearTimeout(debounce);
      debounce = setTimeout(render, 80);
    });
    input.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowDown') { e.preventDefault(); select(selected + 1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); select(selected - 1); }
      else if (e.key === 'Enter') {
        var links = results.querySelectorAll('a');
        if (links[selected]) { e.preventDefault(); dialog.close(); window.location.href = links[selected].href; }
      }
    });

    document.addEventListener('keydown', function (e) {
      var tag = (e.target.tagName || '').toLowerCase();
      var typing = tag === 'input' || tag === 'textarea' || e.target.isContentEditable;
      if ((e.key === '/' && !typing && !dialog.open) || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k')) {
        e.preventDefault();
        openSearch();
      }
    });

    // shareable searches: /?q=timezone opens search with that query
    try {
      var q = new URLSearchParams(window.location.search).get('q');
      if (q) openSearch(q);
    } catch (e) {}
  }
})();
