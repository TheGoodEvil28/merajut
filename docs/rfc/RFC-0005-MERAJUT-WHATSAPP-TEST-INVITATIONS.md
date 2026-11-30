# RFC-0005 Simulasi kontak WhatsApp dan undangan grup uji Merajut

**Status** Tautan grup WhatsApp, simulasi lokal, dan undangan pilot via web diimplementasikan · **Tanggal** 30 November 2026 UTC

## 1. Tujuan

Admin dapat menambah kontak calon mitra dan mengirim undangan grup uji dari dashboard Merajut. Penjahit dapat menerima undangan melalui browser saat mencoba demo, atau mendaftarkan nomor WhatsApp sendiri untuk mengikuti pilot. Kontak awal cukup berisi nama dan identitas tujuan. Profil usaha dan layanan dapat dilengkapi saat calon mitra siap ditinjau.

Saat ini **Mitra penjahit → Tambah mitra → Minta data lewat WhatsApp** menyiapkan formulir yang dikirim admin lewat `wa.me`. Dispatch OpenWA sudah mengirim pesan dari dashboard untuk pesanan dan memeriksa persetujuan berdasarkan mitra, tujuan, dan sesi. Antrean itu mengharuskan referensi pesanan. Undangan calon mitra perlu bisa dibuat sebelum calon mitra memiliki profil usaha atau pesanan. [Formulir saat ini](../../apps/merajut/views/partner.ejs) · [RFC-0004](RFC-0004-MERAJUT-PILOT-REPORTING.md) · [Skema dispatch](../../db/migrations/009_whatsapp_dispatch.sql)

## 2. Alur yang dipilih

| Lingkungan | Alur peserta | Pengiriman |
| --- | --- | --- |
| Preview dengan grup WhatsApp | Admin membuka profil mitra dan menyalin tautan grup **Test**. Peserta membuka tautan langsung di WhatsApp. | Gunakan tautan grup yang ditetapkan di konfigurasi privat. Pengaturan keanggotaan mengikuti grup WhatsApp. |
| Demo publik | Pengunjung memilih **Coba sebagai penjahit** dan langsung mendapat sesi dengan kontak sintetis. Admin dapat memasangkan sesi peserta dengan kontak demo lewat tautan personal sekali pakai. | Simulator menaruh undangan di kotak masuk browser peserta. Peserta memilih **Terima undangan** dan melihat grup ujinya. |
| Pilot terbatas | Penjahit yang ingin ikut memilih **Daftar pilot**, memasukkan nomor sendiri, memberi persetujuan khusus untuk undangan, dan membuktikan kepemilikan nomor. | Opsi utama ialah membuka tautan grup dari halaman pilot terverifikasi setelah admin menyetujui undangan. Jika peserta memilih WhatsApp dan pengirimannya sudah tersedia, admin mengirim tautan ke chat pribadi dari dashboard. |

Demo menyediakan kontak sintetis siap pakai agar pengunjung bisa mencoba dari satu perangkat tanpa menunggu admin. Skenario dua peserta memakai akun operator pengelola di lingkungan uji. Tautan personal hanya memberikan akses peserta untuk kontak terkait. [Panduan preview Merajut](../TEST-RUN-GUIDEBOOK.md#akses-publik-ke-preview--30-november-2026-utc)

## 3. Alur simulasi dari dashboard

1. Pada lingkungan simulasi tanpa tautan WhatsApp, admin bisa membuka **Mitra penjahit → Kelola mitra → Simulasi undangan grup uji**. Merajut menyiapkan penerima sintetis dan mengaitkan undangan dengan profil yang dipilih. Admin juga bisa membuka **Kontak uji → Tambah kontak** untuk membuat penerima sintetis terpisah. Nama yang sama mengarah ke kontak aktif tanpa profil yang sudah dimiliki admin.
2. Admin memilih kontak, membuka **Undang ke grup uji**, meninjau penerima dan isi pesan, lalu menekan **Kirim undangan simulasi**. Nama grup berasal dari konfigurasi demo. Pada skenario dua peserta, admin menyalin tautan akses peserta untuk dibagikan melalui kanal yang sudah dipakai untuk mengundang penguji.
3. Penjahit membuka **Undangan simulasi** dan memilih **Terima undangan**. Merajut mencatat penerimaan dan menampilkan keanggotaan grup sintetis di kedua layar. Satu tautan menautkan satu sesi peserta, sementara akses ke grup ditentukan oleh sesi tersebut setelah penautan.

Status simulasi meliputi **Belum diundang**, **Dalam antrean**, **Diterima simulator**, **Bergabung dalam simulasi**, **Kedaluwarsa**, dan **Dibatalkan**. Pengiriman merupakan satu perubahan transaksional di PostgreSQL. Jika worker berhenti, undangan tetap dalam antrean sampai worker melanjutkan atau masa demo habis.

## 4. Pendaftaran opsional dan pengiriman pilot

1. **Pendaftaran.** Setelah masuk melalui akun terverifikasi, penjahit mengisi nama dan nomor WhatsApp di halaman pilot. Gunakan validasi nomor yang sudah ada untuk menyamakan `08…`, `62…`, dan `+62…` bila digitnya setara. Gunakan pengiriman email yang disetujui jika verifikasi akun dibuka untuk peserta eksternal. Untuk membuktikan nomor WhatsApp, penjahit memulai chat ke nomor pilot dengan kode singkat yang terikat sesi, lalu mengonfirmasi dari sesi yang membuat kode. Tampilkan persetujuan undangan dan informasi tentang visibilitas nomor di grup sebelum peserta memilih ikut. [Validasi nomor](../../apps/merajut/validation.js) · [Pola penautan pengirim](../../README.md#demo-inbound-intake-and-handoff) · [Kebijakan WhatsApp Business](https://whatsappbusiness.com/policy/)
2. **Tinjauan.** Admin melihat pendaftaran menunggu verifikasi atau persetujuan. Admin juga bisa memasukkan kontak awal dan menautkannya ke pendaftaran setelah penjahit memverifikasi nomor yang sama. Tampilkan kecocokan untuk ditinjau admin jika satu nomor dipakai beberapa profil. Catat persetujuan per tujuan. Persetujuan undangan grup uji dan persetujuan koordinasi pesanan diberikan secara terpisah.
3. **Undangan.** Setelah admin menekan **Kirim undangan lewat web**, penjahit melihat tombol **Buka undangan grup uji** pada halaman pilot miliknya. Peserta membuka WhatsApp untuk meminta bergabung. Opsi pengiriman pesan langsung dari dashboard direncanakan setelah ada uji transport pada nomor yang telah memberi persetujuan dan berada dalam cakupan gateway. [Pembatasan kunci OpenWA](https://docs.open-wa.org/guides/authentication) · [Pengiriman pesan OpenWA](https://docs.open-wa.org/guides/sending-messages)
4. **Keanggotaan.** Gunakan grup khusus pilot yang terpisah dari grup pesanan dengan persetujuan bergabung aktif. Pemilik grup menyiapkan tautannya sekali dan menyetujui permintaan bergabung saat pilot. Di Merajut, status **Bergabung** dicatat setelah admin memverifikasi daftar peserta. Persetujuan anggota dari dashboard bisa direncanakan terpisah jika tersedia integrasi yang dapat dibatasi ke grup uji. [Undangan dan persetujuan grup OpenWA](https://docs.open-wa.org/guides/groups#membership-requests-join-approval)

Untuk pilot pertama, gunakan pengaturan grup dan tautan yang disiapkan pemilik grup. Kunci OpenWA RFC-0004 dibatasi per chat. Dokumentasi OpenWA menyatakan bahwa pencarian nomor, pengambilan kode undangan, dan perubahan anggota berada di luar cakupan kunci tersebut. Uji kontrak pada versi terpasang sebelum mengaktifkan transport pilot. Untuk jalur resmi jangka panjang, evaluasi Meta Groups API sesuai ADR-0004 setelah kelayakan Official Business Account terkonfirmasi. [Dokumentasi OpenWA](https://docs.open-wa.org/guides/authentication) · [Meta Groups API](https://developers.facebook.com/documentation/business-messaging/whatsapp/groups/) · [ADR-0004](../adr/ADR-0004-whatsapp-integration.md)

## 5. Penyimpanan dan pengiriman

- Simpan kontak uji dan riwayat undangan di luar tabel pesanan. Pendaftaran pilot bisa ditautkan ke profil mitra dengan nomor yang sudah diverifikasi. Browser admin dan peserta merujuk ke kontak demo yang sama setelah dipasangkan. Satu nomor terverifikasi hanya bisa aktif sekali per pilot. Gunakan transaksi untuk menangani permintaan yang berjalan bersamaan.
- Catat pengundang, versi kontak dan persetujuan, grup tujuan, kanal, dan status. Simpan referensi grup di pekerjaan antrean. Ambil tautan yang disiapkan pemilik grup dari konfigurasi privat. Hindari menaruh nomor lengkap, kode konfirmasi, atau tautan asli di log, riwayat publik, dan pesan demo. Untuk tautan akses peserta, simpan digest, batasi masa berlaku, dan konsumsi melalui aksi konfirmasi agar pratinjau tautan tidak menghabiskannya.
- Worker utama memproses antrean simulasi. Dua klik memakai catatan yang sama. Tautan peserta dibatasi satu jam, demo 24 jam, dan data pilot 30 hari sejak perubahan terakhir. Jika pengiriman WhatsApp langsung diaktifkan pada tahap berikutnya, periksa ulang tujuan, persetujuan dan status jeda sebelum kirim. Bedakan **Diterima gateway**, bukti pesan diterima, dan keanggotaan. [Worker Merajut](../../apps/merajut/worker.js) · [Adapter gateway](../../apps/merajut/whatsapp-gateway.js)
- Batasi aksi admin ke operator pengelola dan periksa kepemilikan sesi di setiap akses peserta. Demo hanya memakai data sintetis serta adapter lokal tanpa akses ke jaringan gateway. Terima bukti nomor melalui jalur masuk pilot yang hanya memproses kode dari pendaftaran aktif. Pertahankan cakupan callback pesanan dan izin kirim gateway; keduanya diatur terpisah dari verifikasi nomor pilot. Jika peserta mencabut persetujuan atau mengganti nomor, batalkan undangan yang belum dieksekusi dan minta verifikasi ulang untuk nomor baru. Di pilot, persetujuan admin grup tetap berlaku untuk tautan WhatsApp yang sudah disalin. Pemilik grup dapat merotasi tautan asli bila perlu. [Rotasi tautan grup](https://docs.open-wa.org/guides/groups#share-and-rotate-invite-links)

## 6. Urutan implementasi dan kriteria penerimaan

| Tahap | Kriteria penerimaan |
| --- | --- |
| 1. Kontak dan undangan simulasi | Admin dapat menyimpan kontak minimal, meninjau undangan, dan mengirim ke kotak masuk sintetis. Penjahit dapat menerima undangan dari browser lain. Kontak ganda, klik ulang, tautan kedaluwarsa, dan akses lintas sesi ditangani sesuai hak akses. |
| 2. Demo publik mandiri | Pengunjung menyelesaikan skenario peserta dari satu perangkat tanpa mengisi nomor asli. Dua sesi bersamaan memiliki kotak masuk masing-masing. Pantau waktu dari mulai demo hingga undangan diterima, jumlah yang menyelesaikan demo, dan titik peserta berhenti. |
| 3. Pilot nomor sendiri | Uji dengan satu grup khusus dan peserta yang setuju. Penjahit dapat mendaftarkan dan membuktikan nomornya. Admin dapat menyetujui undangan via halaman pilot. Jika transport WhatsApp diaktifkan, verifikasi kirim dari dashboard, bukti pengiriman, dan keanggotaan sebagai tiga hasil terpisah. |

Engineering menyiapkan simulator dan pengujian. Pengelola pilot menyiapkan grup dan meninjau pendaftaran. QA mengulang jalur pelanggan serta penjahit pada basis data sintetis terpisah. Pilot nomor sendiri menggunakan halaman Merajut sebagai kanal undangan pertama dan memerlukan penyiapan grup, nomor, dan callback tersendiri. [Cara mencoba](../../README.md#try-simulated-group-invitations) · [Panduan pengujian RFC 0005](../TEST-RUN-GUIDEBOOK.md#rfc-0005-simulasi-kontak-dan-undangan-grup-uji--30-november-2026-utc)
