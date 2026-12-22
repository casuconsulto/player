// assets/list-pager.js — the shared list pager (oz dec 22, 2026:
// "lists of lists and lists like huge lists of things … at least
// for the mobile interface"). pure logic only: index-player.js owns
// the dom, the controls, and view-state persistence. load before
// index-player.js. also require()-able from node tests.
//
// a list pages only when it outgrows one page; at or under the page
// size there is no pager chrome at all. mobile gets a short page,
// desktop (multi-column lists) a longer one.
(function (root) {
  'use strict';
  if (root.ListPager) return;

  var MOBILE_PAGE_SIZE = 40;
  var DESKTOP_PAGE_SIZE = 100;
  // matches the desktop-columns breakpoint in the stylesheet.
  var DESKTOP_MIN_WIDTH = 1024;

  function pageSizeForWidth(width) {
    return width >= DESKTOP_MIN_WIDTH
      ? DESKTOP_PAGE_SIZE : MOBILE_PAGE_SIZE;
  }

  function pageCount(total, pageSize) {
    if (!(total > 0) || !(pageSize > 0)) return 0;
    return Math.ceil(total / pageSize);
  }

  // does this list page at all? only past one full page.
  function shouldPage(total, pageSize) {
    return pageCount(total, pageSize) > 1;
  }

  function clampPage(page, total, pageSize) {
    var pages = pageCount(total, pageSize);
    if (!pages) return 0;
    page = Math.floor(Number(page)) || 0;
    if (page < 0) return 0;
    if (page > pages - 1) return pages - 1;
    return page;
  }

  // the page containing row `index` (0-based) — search lands here.
  function pageForIndex(index, pageSize) {
    if (!(index > 0) || !(pageSize > 0)) return 0;
    return Math.floor(index / pageSize);
  }

  // {page, pages, start, end} for rendering: rows [start, end) show,
  // page is clamped into range. total 0 -> all zeroes.
  function windowFor(page, total, pageSize) {
    var pages = pageCount(total, pageSize);
    var p = clampPage(page, total, pageSize);
    var start = pages ? p * pageSize : 0;
    var end = pages ? Math.min(start + pageSize, total) : 0;
    return { page: p, pages: pages, start: start, end: end };
  }

  var api = {
    MOBILE_PAGE_SIZE: MOBILE_PAGE_SIZE,
    DESKTOP_PAGE_SIZE: DESKTOP_PAGE_SIZE,
    DESKTOP_MIN_WIDTH: DESKTOP_MIN_WIDTH,
    pageSizeForWidth: pageSizeForWidth,
    pageCount: pageCount,
    shouldPage: shouldPage,
    clampPage: clampPage,
    pageForIndex: pageForIndex,
    windowFor: windowFor,
  };
  root.ListPager = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
