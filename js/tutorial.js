/* 初回だけ出す使い方の案内。文言は index.html の #tutorial の中にある。
 * 閉じたら（スキップ・Esc・最後まで進むのどれでも）自動では二度と出さない。
 * ヘッダの「使い方」からいつでも開き直せる。 */
(function () {
  'use strict';

  var KEY = 'deckleframe.tutorialSeen';
  var dialog = document.getElementById('tutorial');
  if (!dialog || typeof dialog.showModal !== 'function') return;

  var steps = dialog.querySelectorAll('.tutorial-step');
  var prev = document.getElementById('tutorialPrev');
  var next = document.getElementById('tutorialNext');
  var count = document.getElementById('tutorialCount');
  var index = 0;

  function show(i) {
    index = i;
    for (var j = 0; j < steps.length; j++) steps[j].hidden = j !== i;
    count.textContent = i + 1 + ' / ' + steps.length;
    prev.hidden = i === 0;
    next.textContent = i === steps.length - 1 ? 'はじめる' : '次へ';
  }

  function open() {
    show(0);
    dialog.showModal();
    next.focus();
  }

  next.addEventListener('click', function () {
    if (index < steps.length - 1) show(index + 1);
    else dialog.close();
  });
  prev.addEventListener('click', function () {
    if (index > 0) show(index - 1);
  });
  document.getElementById('tutorialSkip').addEventListener('click', function () {
    dialog.close();
  });
  // 枠の外（::backdrop）をクリックしても閉じる。
  dialog.addEventListener('click', function (e) {
    if (e.target === dialog) dialog.close();
  });
  dialog.addEventListener('close', function () {
    try {
      localStorage.setItem(KEY, '1');
    } catch (e) {
      /* 保存できない環境では毎回出るが、動作には困らない */
    }
  });
  document.getElementById('openTutorial').addEventListener('click', open);

  var seen = false;
  try {
    seen = localStorage.getItem(KEY) === '1';
  } catch (e) {
    seen = false;
  }
  if (!seen) open();
})();
