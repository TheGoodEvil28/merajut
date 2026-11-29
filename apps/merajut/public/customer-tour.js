// First-visit tour for customers on "Pesanan Saya", built on Intro.js (served from /assets/vendor/intro).
// It starts once per customer account in each browser (remembered in localStorage) and can be replayed with "Lihat panduan".
(() => {
  const page = document.querySelector('[data-tour-key]');
  if (!page || !window.introJs) return;
  const storageKey = 'marajut:tour:' + page.dataset.tourKey;
  const seen = () => { try { return localStorage.getItem(storageKey) === 'done'; } catch { return false; } };
  const remember = () => { try { localStorage.setItem(storageKey, 'done'); } catch { /* private mode: the tour may show again */ } };
  const visible = selector => [...document.querySelectorAll(selector)].find(el => el.getClientRects().length);

  const steps = () => [
    { title: 'Selamat datang di Marajut', intro: `Halo, ${page.dataset.tourName}! Ini panduan singkat untuk memesan jahitan dan memantau pesanan Anda.` },
    { element: visible('.site-header nav a[href="/#services"]'), title: 'Cari penjahit', intro: 'Bandingkan layanan dan harga awal dari penjahit di sekitar Anda, lalu pilih yang cocok.' },
    { element: visible('[data-tour-step="new"]'), title: 'Buat permintaan', intro: 'Ceritakan kebutuhan jahitan dan kirim foto referensi. Admin akan memastikan penjahit siap mengerjakannya.' },
    { element: visible('.customer-orders .order-group, .customer-orders .queue-empty'), title: 'Pesanan Anda', intro: 'Semua permintaan muncul di sini. Bagian "Perlu tindakan Anda" berisi penawaran yang perlu disetujui atau jahitan yang siap diambil.' },
    { element: visible('.site-header nav a[href="/akun/profil"]'), title: 'Profil saya', intro: 'Lengkapi nomor WhatsApp dan alamat agar penjahit mudah menghubungi Anda dan mengantar pesanan.' },
    { element: visible('[data-tour-start]'), title: 'Butuh panduan lagi?', intro: 'Tekan tombol ini kapan saja untuk melihat panduan ini lagi.' }
  ].filter(step => !('element' in step) || step.element); // skip a step whose target is not on the page

  const start = () => {
    remember(); // count the tour as seen once it opens, so a reload does not restart it
    window.lenis?.stop?.();
    introJs.tour().setOptions({
      steps: steps(),
      nextLabel: 'Lanjut', prevLabel: 'Kembali', doneLabel: 'Selesai', skipLabel: '×',
      showBullets: false, showProgress: true, exitOnOverlayClick: false,
      scrollToElement: true, disableInteraction: true, tooltipClass: 'marajut-tour'
    }).onExit(() => window.lenis?.start?.()).start();
  };

  document.querySelector('[data-tour-start]')?.addEventListener('click', start);
  if (!seen()) setTimeout(start, 400); // let the page settle before the first step
})();
