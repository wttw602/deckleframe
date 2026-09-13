/* 明室（ライト）と暗室（ダーク）の切り替え。
 * <head> で同期読み込みして、最初の描画より前に data-theme を決めておく。
 * そうしないと一瞬ちがう配色で描かれてからパッと切り替わる。 */
(function () {
  'use strict';

  var KEY = 'deckleframe.theme';
  var root = document.documentElement;
  var media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

  function stored() {
    try {
      var v = localStorage.getItem(KEY);
      return v === 'light' || v === 'dark' ? v : null;
    } catch (e) {
      return null;
    }
  }

  function preferred() {
    return media && media.matches ? 'dark' : 'light';
  }

  function apply(theme) {
    root.setAttribute('data-theme', theme);
    var buttons = document.querySelectorAll('[data-theme-set]');
    for (var i = 0; i < buttons.length; i++) {
      buttons[i].setAttribute('aria-pressed', String(buttons[i].getAttribute('data-theme-set') === theme));
    }
  }

  apply(stored() || preferred());

  // 自分で選んでいないあいだは OS の切り替えに追従する。
  if (media) {
    var follow = function () {
      if (!stored()) apply(preferred());
    };
    if (media.addEventListener) media.addEventListener('change', follow);
    else if (media.addListener) media.addListener(follow);
  }

  document.addEventListener('DOMContentLoaded', function () {
    apply(root.getAttribute('data-theme'));
    var buttons = document.querySelectorAll('[data-theme-set]');
    for (var i = 0; i < buttons.length; i++) {
      buttons[i].addEventListener('click', function () {
        var theme = this.getAttribute('data-theme-set');
        apply(theme);
        try {
          localStorage.setItem(KEY, theme);
        } catch (e) {
          /* 保存できなくても切り替え自体は効かせる */
        }
      });
    }
  });
})();
