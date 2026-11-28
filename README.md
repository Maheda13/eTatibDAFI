# Asisten Tata Tertib Sekolah

Aplikasi web statis (*client-side*) berbasis obrolan untuk mencari pasal, sanksi, dan poin tata tertib sekolah secara instan dari ponsel maupun desktop, tanpa server backend dan tanpa biaya operasional.

## Struktur Berkas

```text
├── index.html            # Halaman utama & antarmuka chat
├── style.css             # Gaya visual responsif (mobile-first)
├── app.js                # Logika chat, pembersihan kueri, & konfigurasi Fuse.js
├── lib/
│   └── fuse.min.js       # Mesin pencari fuzzy lokal (tahan offline)
├── data/
│   └── tata-tertib.json  # Sumber tunggal data pasal & metadata versi
├── assets/
│   └── tata-tertib.pdf   # (Opsional) Dokumen PDF resmi sekolah
└── README.md             # Panduan ini
```

---

## Panduan Admin: Memperbarui Aturan Sekolah

Seluruh data aturan tersimpan di satu berkas: [`data/tata-tertib.json`](data/tata-tertib.json).

### 1. Mengubah Identitas & Versi Dokumen (`metadata`)

Edit bagian atas `data/tata-tertib.json`:

```json
"metadata": {
  "nama_sekolah": "SMP Contoh Nusantara",
  "judul_dokumen": "Tata Tertib Peserta Didik",
  "versi": "2026/2027 - Rev 1",
  "terakhir_diperbarui": "2026-07-15",
  "tautan_pdf": "./assets/tata-tertib.pdf",
  "quick_chips": ["Terlambat", "Seragam", "Rambut", "HP", "Izin Sakit"]
}
```

- **`quick_chips`**: 4–6 kata kunci paling sering dicari oleh guru piket, wali kelas, atau siswa.
- **`tautan_pdf`**: Jika tidak menyediakan berkas PDF, isi dengan `""` atau `null` agar tombol PDF di header disembunyikan. Jika menyediakan PDF, unggah berkas ke `assets/tata-tertib.pdf`.

### 2. Menambah atau Mengedit Pasal (`aturan`)

Setiap objek di dalam array `"aturan"` memiliki format berikut:

```json
{
  "id": "TATIB-019",
  "pasal": "Bab III Pasal 8 Ayat 1",
  "kategori": "Seragam & Kerapian",
  "judul": "Judul Singkat Aturan (Maksimal 8 Kata)",
  "isi": "Bunyi lengkap pasal sesuai dokumen resmi sekolah.",
  "sanksi": "Konsekuensi atau tindak lanjut; isi null jika berupa hak/prosedur.",
  "poin": 10,
  "tipe": "pelanggaran",
  "kata_kunci": [
    "sinonim 1",
    "istilah sehari-hari",
    "kata pendek"
  ]
}
```

| Field | Wajib | Keterangan |
| --- | --- | --- |
| `id` | Ya | Kode unik permanen tiap pasal (contoh: `TATIB-019`). |
| `pasal` | Ya | Posisi Bab, Pasal, dan Ayat pada dokumen resmi. |
| `kategori` | Ya | Nama kelompok aturan (digunakan juga untuk tombol jelajah kategori). |
| `judul` | Ya | Ringkasan singkat pasal. |
| `isi` | Ya | Teks resmi lengkap tanpa diubah/disimpulkan. |
| `sanksi` | Tidak | Teks sanksi atau `null`. |
| `poin` | Tidak | Angka poin pelanggaran atau `null` / `0`. |
| `tipe` | Tidak | Pilih salah satu: `"pelanggaran"`, `"kewajiban"`, `"hak"`, atau `"prosedur"`. |
| `kata_kunci` | Ya | Daftar 3–10 sinonim, bahasa lisan (misal `"telat"`, `"gondrong"`), dan singkatan (`"hp"`, `"bk"`). |

### 3. Tips Validasi JSON Sebelum Menyimpan

- Pastikan tidak ada **koma menggantung (*trailing comma*)** setelah item terakhir dalam `{ ... }` atau `[ ... ]`.
- Jika isi teks mengandung tanda kutip ganda `"`, tulis dengan backslash menjadi `\"` (atau gunakan tanda kutip tunggal `'`).
- Setelah commit di GitHub, buka aplikasi dan pastikan tidak muncul kotak peringatan merah saat halaman dimuat.

---

## Menjalankan Secara Lokal

Karena aplikasi menggunakan `fetch()` untuk membaca `data/tata-tertib.json`, jalankan lewat server HTTP lokal (bukan `file://`):

```bash
# Menggunakan Python
python -m http.server 8080

# Atau menggunakan Node.js
npx serve .
```

Lalu buka `http://localhost:8080` di browser (atau gunakan DevTools mode ponsel untuk memeriksa tampilan mobile).

---

## Publikasi ke GitHub Pages (Gratis)

1. Push seluruh berkas ke repositori GitHub Anda (misalnya cabang `main`).
2. Buka **Settings → Pages** pada repositori GitHub.
3. Pada **Build and deployment**, pilih **Source: Deploy from a branch**, lalu pilih branch `main` dan folder `/ (root)`, kemudian klik **Save**.
4. Tunggu 1–2 menit hingga tautan GitHub Pages aktif dan siap dibagikan ke guru piket, wali kelas, dan siswa.
